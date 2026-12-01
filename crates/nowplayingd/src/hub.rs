//! What clients see: the active player out of everything open, a revision
//! number that moves when anything changes, and the pin set by "switch player".

use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use nowplaying_core::{
    Backend, Command, ControlError, PlaybackStatus, Player,
    select::{self, Rules},
};
use serde::Serialize;
use tokio::sync::watch;

pub struct Hub<B: Backend> {
    backend: B,
    rev: watch::Sender<u64>,
    pinned: Mutex<Option<String>>,
    /// The player shown last, so two that both play don't trade places.
    last: Mutex<Option<String>>,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub id: String,
    pub identity: String,
    pub status: PlaybackStatus,
    pub active: bool,
}

#[derive(Debug, Serialize)]
pub struct View {
    pub rev: u64,
    /// The player the user pinned with "switch player", if it's still open.
    pub pinned: Option<String>,
    pub active: Option<Player>,
    /// Every player the rules allow, for a player switcher.
    pub players: Vec<Summary>,
}

impl<B: Backend> Hub<B> {
    pub fn new(backend: B) -> Arc<Self> {
        let hub = Arc::new(Self {
            backend,
            // Clients start at 0, so the first revision they see is never theirs already.
            rev: watch::Sender::new(1),
            pinned: Mutex::default(),
            last: Mutex::default(),
        });
        tokio::spawn(forward_changes(Arc::downgrade(&hub), hub.backend.players()));
        hub
    }

    #[cfg(test)]
    pub fn backend_for_test(&self) -> &B {
        &self.backend
    }

    fn bump(&self) {
        self.rev.send_modify(|rev| *rev += 1);
    }

    pub fn rev(&self) -> u64 {
        *self.rev.borrow()
    }

    /// Waits until the revision is no longer `seen`, or `limit` passes.
    pub async fn changed_since(&self, seen: u64, limit: Duration) {
        let mut rx = self.rev.subscribe();
        let _ = tokio::time::timeout(limit, rx.wait_for(|rev| *rev != seen)).await;
    }

    pub fn view(&self, rules: &Rules) -> View {
        let players = self.backend.players().borrow().clone();
        let pinned = self.pinned.lock().expect("pin lock").clone();
        let mut last = self.last.lock().expect("last lock");
        let chosen =
            select::choose(&players, rules, pinned.as_deref(), last.as_deref()).map(|p| p.id.clone());
        last.clone_from(&chosen);
        drop(last);

        let now = Instant::now();
        let mut listed: Vec<Summary> = players
            .iter()
            .filter(|p| rules.allows(p))
            .map(|p| Summary {
                id: p.id.clone(),
                identity: p.identity.clone(),
                status: p.status,
                active: chosen.as_deref() == Some(p.id.as_str()),
            })
            .collect();
        listed.sort_by(|a, b| a.id.cmp(&b.id));
        View {
            rev: self.rev(),
            pinned: pinned.filter(|id| listed.iter().any(|p| &p.id == id)),
            active: players.iter().find(|p| chosen.as_deref() == Some(p.id.as_str())).map(|p| p.as_of(now)),
            players: listed,
        }
    }

    /// One open player by id, as it is now.
    pub fn player(&self, id: &str) -> Option<Player> {
        self.backend.players().borrow().iter().find(|p| p.id == id).cloned()
    }

    /// Pins a player, or with `None` goes back to choosing automatically.
    pub fn pin(&self, id: Option<String>) {
        *self.pinned.lock().expect("pin lock") = id;
        self.bump();
    }

    /// Pins the player after the one shown, and returns its id.
    pub fn pin_next(&self, rules: &Rules) -> Option<String> {
        let players = self.backend.players().borrow().clone();
        let shown = self.last.lock().expect("last lock").clone();
        let next = select::after(&players, rules, shown.as_deref())?.id.clone();
        self.pin(Some(next.clone()));
        Some(next)
    }

    /// Does `command` on `player`, or on the one shown when none is named.
    pub async fn control(
        &self,
        player: Option<&str>,
        rules: &Rules,
        command: Command,
    ) -> Result<(), ControlError> {
        let id = match player {
            Some(id) => id.to_owned(),
            None => self
                .view(rules)
                .active
                .map(|p| p.id)
                .ok_or_else(|| ControlError::NoSuchPlayer("no player is open".into()))?,
        };
        self.backend.control(&id, command).await
    }
}

async fn forward_changes<B: Backend>(hub: Weak<Hub<B>>, mut players: watch::Receiver<Vec<Player>>) {
    while players.changed().await.is_ok() {
        let Some(hub) = hub.upgrade() else { return };
        hub.bump();
    }
}

#[cfg(test)]
pub mod testing {
    use std::{collections::VecDeque, sync::Mutex};

    use nowplaying_core::{Backend, Command, ControlError, Player};
    use tokio::sync::watch;

    /// A backend that holds whatever players a test gives it and records the commands.
    pub struct Fake {
        tx: watch::Sender<Vec<Player>>,
        pub commands: Mutex<VecDeque<(String, Command)>>,
    }

    impl Fake {
        pub fn new(players: Vec<Player>) -> Self {
            Self { tx: watch::Sender::new(players), commands: Mutex::default() }
        }

        pub fn set(&self, players: Vec<Player>) {
            self.tx.send_replace(players);
        }
    }

    impl Backend for Fake {
        fn players(&self) -> watch::Receiver<Vec<Player>> {
            self.tx.subscribe()
        }

        async fn control(&self, player: &str, command: Command) -> Result<(), ControlError> {
            if !self.tx.borrow().iter().any(|p| p.id == player) {
                return Err(ControlError::NoSuchPlayer(player.into()));
            }
            self.commands.lock().unwrap().push_back((player.into(), command));
            Ok(())
        }
    }

    pub fn player(id: &str, status: nowplaying_core::PlaybackStatus) -> Player {
        Player {
            id: id.into(),
            identity: id.to_uppercase(),
            status,
            rate: 1.0,
            track: Some(nowplaying_core::Track { title: format!("{id} song"), ..Default::default() }),
            position_ms: 1000,
            sampled_at: std::time::Instant::now(),
            shuffle: None,
            loop_mode: None,
            volume: None,
            can_next: true,
            can_previous: true,
            can_seek: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use nowplaying_core::PlaybackStatus::{Paused, Playing};

    use super::{testing::*, *};

    #[tokio::test]
    async fn the_revision_moves_when_players_change() {
        let hub = Hub::new(Fake::new(vec![]));
        let start = hub.rev();
        hub.backend.set(vec![player("a", Playing)]);
        hub.changed_since(start, Duration::from_secs(2)).await;
        assert!(hub.rev() > start);
    }

    #[tokio::test]
    async fn waiting_gives_up_at_the_limit() {
        let hub = Hub::new(Fake::new(vec![]));
        let started = Instant::now();
        hub.changed_since(hub.rev(), Duration::from_millis(60)).await;
        assert!(started.elapsed() >= Duration::from_millis(55));
    }

    #[tokio::test]
    async fn an_old_revision_returns_at_once() {
        let hub = Hub::new(Fake::new(vec![]));
        let started = Instant::now();
        hub.changed_since(0, Duration::from_secs(5)).await;
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn shows_the_playing_player_and_lists_the_rest() {
        let hub = Hub::new(Fake::new(vec![player("a", Paused), player("b", Playing)]));
        let view = hub.view(&Rules::default());
        assert_eq!(view.active.unwrap().id, "b");
        assert_eq!(
            view.players.iter().map(|p| (p.id.as_str(), p.active)).collect::<Vec<_>>(),
            [("a", false), ("b", true)]
        );
    }

    #[tokio::test]
    async fn pinning_overrides_and_unpinning_goes_back() {
        let hub = Hub::new(Fake::new(vec![player("a", Paused), player("b", Playing)]));
        let rules = Rules::default();
        hub.pin(Some("a".into()));
        let view = hub.view(&rules);
        assert_eq!((view.active.unwrap().id, view.pinned.as_deref()), ("a".into(), Some("a")));
        hub.pin(None);
        assert_eq!(hub.view(&rules).active.unwrap().id, "b");
    }

    #[tokio::test]
    async fn switching_pins_the_next_player() {
        let hub = Hub::new(Fake::new(vec![player("a", Playing), player("b", Paused)]));
        let rules = Rules::default();
        assert_eq!(hub.view(&rules).active.unwrap().id, "a");
        assert_eq!(hub.pin_next(&rules).as_deref(), Some("b"));
        assert_eq!(hub.view(&rules).active.unwrap().id, "b");
        assert_eq!(hub.pin_next(&rules).as_deref(), Some("a"));
    }

    #[tokio::test]
    async fn a_pin_on_a_closed_player_is_not_reported() {
        let hub = Hub::new(Fake::new(vec![player("a", Playing), player("b", Paused)]));
        hub.pin(Some("b".into()));
        hub.backend.set(vec![player("a", Playing)]);
        let view = hub.view(&Rules::default());
        assert_eq!(view.active.unwrap().id, "a");
        assert_eq!(view.pinned, None);
    }

    #[tokio::test]
    async fn controls_go_to_the_shown_player_unless_one_is_named() {
        let hub = Hub::new(Fake::new(vec![player("a", Paused), player("b", Playing)]));
        let rules = Rules::default();
        hub.control(None, &rules, Command::Next).await.unwrap();
        hub.control(Some("a"), &rules, Command::PlayPause).await.unwrap();
        let sent: Vec<_> = hub.backend.commands.lock().unwrap().iter().map(|(p, _)| p.clone()).collect();
        assert_eq!(sent, ["b", "a"]);
    }

    #[tokio::test]
    async fn controlling_nothing_is_an_error() {
        let hub = Hub::new(Fake::new(vec![]));
        assert!(matches!(
            hub.control(None, &Rules::default(), Command::Next).await,
            Err(ControlError::NoSuchPlayer(_))
        ));
    }
}
