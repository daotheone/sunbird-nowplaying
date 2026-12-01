//! Which of several open players to show.

use crate::model::{PlaybackStatus, Player};

/// Per-app rules, matched as lowercase substrings of a player's id or name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rules {
    pub ignore: Vec<String>,
    /// Best first; breaks ties when several players play at once.
    pub prefer: Vec<String>,
}

fn words(list: &str) -> Vec<String> {
    list.split(',').map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect()
}

fn matches(word: &str, player: &Player) -> bool {
    player.id.to_lowercase().contains(word) || player.identity.to_lowercase().contains(word)
}

impl Rules {
    /// From the comma-separated lists the plugin's settings hold.
    #[must_use]
    pub fn parse(ignore: &str, prefer: &str) -> Self {
        Self { ignore: words(ignore), prefer: words(prefer) }
    }

    #[must_use]
    pub fn allows(&self, player: &Player) -> bool {
        !self.ignore.iter().any(|word| matches(word, player))
    }

    fn rank(&self, player: &Player) -> usize {
        self.prefer.iter().position(|word| matches(word, player)).unwrap_or(self.prefer.len())
    }
}

/// What to show, given what's open.
///
/// A pinned player wins while it's open. Otherwise a playing one does, the
/// `last` one while it still plays so two players don't trade places, and
/// when nothing plays the `last` one while it's open, then the best ranked.
#[must_use]
pub fn choose<'a>(
    players: &'a [Player],
    rules: &Rules,
    pinned: Option<&str>,
    last: Option<&str>,
) -> Option<&'a Player> {
    let mut open: Vec<&Player> = players.iter().filter(|p| rules.allows(p)).collect();
    open.sort_by(|a, b| rules.rank(a).cmp(&rules.rank(b)).then_with(|| a.id.cmp(&b.id)));

    let named = |id: Option<&str>| id.and_then(|id| open.iter().copied().find(|p| p.id == id));
    if let Some(player) = named(pinned) {
        return Some(player);
    }
    let playing = |p: &&Player| p.status == PlaybackStatus::Playing;
    if let Some(player) = named(last).filter(playing) {
        return Some(player);
    }
    if let Some(player) = open.iter().copied().find(playing) {
        return Some(player);
    }
    if let Some(player) = named(last) {
        return Some(player);
    }
    open.iter().copied().find(|p| p.status == PlaybackStatus::Paused).or_else(|| open.first().copied())
}

/// The player after `current` among those the rules allow, wrapping round;
/// what a "switch player" button pins.
#[must_use]
pub fn after<'a>(players: &'a [Player], rules: &Rules, current: Option<&str>) -> Option<&'a Player> {
    let mut open: Vec<&Player> = players.iter().filter(|p| rules.allows(p)).collect();
    open.sort_by(|a, b| a.id.cmp(&b.id));
    let at = current.and_then(|id| open.iter().position(|p| p.id == id));
    open.get(at.map_or(0, |i| (i + 1) % open.len())).copied()
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn player(id: &str, status: PlaybackStatus) -> Player {
        Player {
            id: id.into(),
            identity: id.to_uppercase(),
            status,
            rate: 1.0,
            track: None,
            position_ms: 0,
            sampled_at: Instant::now(),
            shuffle: None,
            loop_mode: None,
            volume: None,
            can_next: true,
            can_previous: true,
            can_seek: true,
        }
    }

    use PlaybackStatus::{Paused, Playing, Stopped};

    fn id(p: Option<&Player>) -> Option<&str> {
        p.map(|p| p.id.as_str())
    }

    #[test]
    fn nothing_open_shows_nothing() {
        assert!(choose(&[], &Rules::default(), None, None).is_none());
    }

    #[test]
    fn the_playing_player_beats_a_paused_one() {
        let players = [player("a", Paused), player("b", Playing)];
        assert_eq!(id(choose(&players, &Rules::default(), None, None)), Some("b"));
    }

    #[test]
    fn the_last_player_sticks_while_it_still_plays() {
        let players = [player("a", Playing), player("b", Playing)];
        assert_eq!(id(choose(&players, &Rules::default(), None, Some("b"))), Some("b"));
    }

    #[test]
    fn the_last_player_stays_when_everything_is_paused() {
        let players = [player("a", Paused), player("b", Paused)];
        assert_eq!(id(choose(&players, &Rules::default(), None, Some("b"))), Some("b"));
    }

    #[test]
    fn preferred_apps_win_ties() {
        let players = [player("a", Playing), player("spotify", Playing)];
        let rules = Rules::parse("", "spotify");
        assert_eq!(id(choose(&players, &rules, None, None)), Some("spotify"));
    }

    #[test]
    fn ignored_apps_are_never_shown() {
        let players = [player("firefox.instance_1", Playing), player("mpv", Paused)];
        let rules = Rules::parse("firefox", "");
        assert_eq!(id(choose(&players, &rules, None, None)), Some("mpv"));
        assert!(choose(&players[..1], &rules, None, None).is_none());
    }

    #[test]
    fn rules_match_the_apps_own_name_too() {
        let mut p = player("org.example.x", Playing);
        p.identity = "Totally Spotify".into();
        assert!(!Rules::parse("spotify", "").allows(&p));
    }

    #[test]
    fn a_pinned_player_wins_even_when_paused() {
        let players = [player("a", Playing), player("b", Paused)];
        assert_eq!(id(choose(&players, &Rules::default(), Some("b"), None)), Some("b"));
    }

    #[test]
    fn a_pin_on_a_closed_player_is_forgotten() {
        let players = [player("a", Stopped)];
        assert_eq!(id(choose(&players, &Rules::default(), Some("gone"), None)), Some("a"));
    }

    #[test]
    fn a_pin_cannot_override_an_ignore_rule() {
        let players = [player("a", Playing), player("b", Playing)];
        let rules = Rules::parse("b", "");
        assert_eq!(id(choose(&players, &rules, Some("b"), None)), Some("a"));
    }

    #[test]
    fn switching_walks_the_players_and_wraps() {
        let players = [player("b", Paused), player("a", Playing), player("c", Paused)];
        let rules = Rules::default();
        assert_eq!(id(after(&players, &rules, Some("a"))), Some("b"));
        assert_eq!(id(after(&players, &rules, Some("c"))), Some("a"));
        assert_eq!(id(after(&players, &rules, None)), Some("a"));
        assert_eq!(id(after(&players, &rules, Some("gone"))), Some("a"));
    }

    #[test]
    fn switching_skips_ignored_players() {
        let players = [player("a", Playing), player("b", Paused), player("c", Paused)];
        let rules = Rules::parse("b", "");
        assert_eq!(id(after(&players, &rules, Some("a"))), Some("c"));
    }

    #[test]
    fn switching_with_nothing_open_gives_nothing() {
        assert!(after(&[], &Rules::default(), None).is_none());
    }
}
