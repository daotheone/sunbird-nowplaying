//! The backend against a fake MPRIS player on a private session bus.
//!
//! Needs `dbus-daemon` (the `dbus` package; present on any desktop).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use nowplaying_core::{Backend, Command, ControlError, LoopMode, PlaybackStatus, Player};
use nowplaying_mpris::MprisBackend;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command as Process},
    sync::watch,
};
use zbus::{
    Connection, ObjectPath, OwnedVariant, Variant, connection::Builder, interface,
    object_server::SignalEmitter,
};

const PATH: &str = "/org/mpris/MediaPlayer2";

struct Bus {
    address: String,
    _daemon: Child,
}

async fn private_bus() -> Bus {
    let mut daemon = Process::new("dbus-daemon")
        .args(["--session", "--nofork", "--print-address=1"])
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("dbus-daemon must be installed to run these tests");
    let mut lines = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let address = lines.next_line().await.unwrap().expect("dbus-daemon printed no address");
    Bus { address, _daemon: daemon }
}

#[derive(Default)]
struct State {
    playing: bool,
    track: u32,
    position_us: i64,
    shuffle: bool,
    volume: f64,
    loop_status: &'static str,
    can_seek: bool,
    /// Changes state without announcing it, like some real players.
    silent: bool,
    calls: Vec<String>,
}

type Shared = Arc<Mutex<State>>;

struct Root;

#[interface(name = "org.mpris.MediaPlayer2")]
impl Root {
    #[zbus(property)]
    fn identity(&self) -> String {
        "Fake Player".into()
    }
}

struct PlayerInterface(Shared);

fn owned<'a>(value: impl Into<Variant<'a>>) -> OwnedVariant {
    value.into().try_to_owned().unwrap()
}

#[interface(name = "org.mpris.MediaPlayer2.Player")]
impl PlayerInterface {
    async fn play_pause(&self, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) {
        {
            let mut state = self.0.lock().unwrap();
            state.playing = !state.playing;
            state.calls.push("PlayPause".into());
        }
        if !self.0.lock().unwrap().silent {
            self.playback_status_changed(&emitter).await.unwrap();
        }
    }

    async fn next(&self, #[zbus(signal_emitter)] emitter: SignalEmitter<'_>) {
        {
            let mut state = self.0.lock().unwrap();
            state.track += 1;
            state.position_us = 0;
            state.calls.push("Next".into());
        }
        self.metadata_changed(&emitter).await.unwrap();
    }

    fn previous(&self) {
        self.0.lock().unwrap().calls.push("Previous".into());
    }

    fn seek(&self, offset: i64) {
        let mut state = self.0.lock().unwrap();
        state.position_us += offset;
        state.calls.push(format!("Seek {offset}"));
    }

    async fn set_position(
        &self,
        track: ObjectPath<'_>,
        position: i64,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) {
        {
            let mut state = self.0.lock().unwrap();
            state.position_us = position;
            state.calls.push(format!("SetPosition {track} {position}"));
        }
        Self::seeked(&emitter, position).await.unwrap();
    }

    #[zbus(signal)]
    async fn seeked(emitter: &SignalEmitter<'_>, position: i64) -> zbus::Result<()>;

    #[zbus(property)]
    fn playback_status(&self) -> String {
        if self.0.lock().unwrap().playing { "Playing" } else { "Paused" }.into()
    }

    #[zbus(property)]
    fn metadata(&self) -> HashMap<String, OwnedVariant> {
        let n = self.0.lock().unwrap().track;
        HashMap::from([
            ("mpris:trackid".to_owned(), owned(ObjectPath::try_from(format!("/fake/{n}")).unwrap())),
            ("xesam:title".to_owned(), owned(format!("Song {n}"))),
            ("xesam:artist".to_owned(), owned(vec!["Tester".to_owned(), "Friend".to_owned()])),
            ("xesam:album".to_owned(), owned("Album".to_owned())),
            ("mpris:length".to_owned(), owned(200_000_000_i64)),
        ])
    }

    #[zbus(property)]
    fn position(&self) -> i64 {
        self.0.lock().unwrap().position_us
    }

    #[zbus(property)]
    fn rate(&self) -> f64 {
        1.0
    }

    #[zbus(property)]
    fn shuffle(&self) -> bool {
        self.0.lock().unwrap().shuffle
    }

    #[zbus(property)]
    fn set_shuffle(&self, value: bool) {
        let mut state = self.0.lock().unwrap();
        state.shuffle = value;
        state.calls.push(format!("Shuffle {value}"));
    }

    #[zbus(property)]
    fn volume(&self) -> f64 {
        self.0.lock().unwrap().volume
    }

    #[zbus(property)]
    fn set_volume(&self, value: f64) {
        let mut state = self.0.lock().unwrap();
        state.volume = value;
        state.calls.push(format!("Volume {value:.2}"));
    }

    #[zbus(property)]
    fn loop_status(&self) -> String {
        self.0.lock().unwrap().loop_status.into()
    }

    #[zbus(property)]
    fn set_loop_status(&self, value: &str) {
        self.0.lock().unwrap().calls.push(format!("Loop {value}"));
    }

    #[zbus(property)]
    fn can_go_next(&self) -> bool {
        true
    }

    #[zbus(property)]
    fn can_go_previous(&self) -> bool {
        true
    }

    #[zbus(property)]
    fn can_seek(&self) -> bool {
        self.0.lock().unwrap().can_seek
    }
}

struct Fake {
    state: Shared,
    conn: Connection,
}

async fn fake_player(bus: &Bus, name: &str, can_seek: bool) -> Fake {
    let state = Shared::new(Mutex::new(State {
        playing: true,
        track: 1,
        position_us: 65_000_000,
        loop_status: "None",
        volume: 0.5,
        can_seek,
        ..State::default()
    }));
    let conn = Builder::address(bus.address.as_str())
        .name(format!("org.mpris.MediaPlayer2.{name}"))
        .serve_at(PATH, Root)
        .serve_at(PATH, PlayerInterface(Arc::clone(&state)))
        .build()
        .await
        .unwrap();
    Fake { state, conn }
}

async fn until(
    rx: &mut watch::Receiver<Vec<Player>>,
    what: &str,
    ok: impl FnMut(&Vec<Player>) -> bool,
) -> Vec<Player> {
    tokio::time::timeout(Duration::from_secs(5), rx.wait_for(ok))
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for: {what}"))
        .expect("backend went away")
        .clone()
}

fn only<'a>(players: &'a [Player], id: &str) -> &'a Player {
    players.iter().find(|p| p.id == id).unwrap_or_else(|| panic!("no player {id}"))
}

#[tokio::test]
async fn reads_a_player_that_was_already_open() {
    let bus = private_bus().await;
    let _fake = fake_player(&bus, "fake", true).await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    let players = until(&mut rx, "the fake player to show up", |p| !p.is_empty()).await;

    let player = only(&players, "fake");
    assert_eq!(player.identity, "Fake Player");
    assert_eq!(player.status, PlaybackStatus::Playing);
    assert_eq!(player.position_ms, 65_000);
    assert_eq!(player.shuffle, Some(false));
    assert_eq!(player.loop_mode, Some(LoopMode::None));
    assert_eq!(player.volume, Some(0.5));
    assert!(player.can_seek && player.can_next && player.can_previous);
    let track = player.track.as_ref().unwrap();
    assert_eq!(track.title, "Song 1");
    assert_eq!(track.artists, ["Tester", "Friend"]);
    assert_eq!(track.album.as_deref(), Some("Album"));
    assert_eq!(track.length_ms, Some(200_000));
}

#[tokio::test]
async fn sees_players_come_and_go() {
    let bus = private_bus().await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    assert!(rx.borrow().is_empty());

    let late = fake_player(&bus, "late", true).await;
    until(&mut rx, "the late player to appear", |p| p.iter().any(|p| p.id == "late")).await;

    drop(late.conn);
    until(&mut rx, "the late player to leave", |p| p.is_empty()).await;
}

#[tokio::test]
async fn follows_changes_the_player_announces() {
    let bus = private_bus().await;
    let _fake = fake_player(&bus, "fake", true).await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    until(&mut rx, "the player", |p| !p.is_empty()).await;

    backend.control("fake", Command::PlayPause).await.unwrap();
    let players = until(&mut rx, "pause", |p| p.iter().any(|p| p.status == PlaybackStatus::Paused)).await;
    assert_eq!(only(&players, "fake").status, PlaybackStatus::Paused);

    backend.control("fake", Command::Next).await.unwrap();
    let players = until(&mut rx, "the next song", |p| {
        p.iter().any(|p| p.track.as_ref().is_some_and(|t| t.title == "Song 2"))
    })
    .await;
    assert_eq!(only(&players, "fake").position_ms, 0);
}

#[tokio::test]
async fn seeking_sets_the_position_for_the_current_track() {
    let bus = private_bus().await;
    let fake = fake_player(&bus, "fake", true).await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    until(&mut rx, "the player", |p| !p.is_empty()).await;

    backend.control("fake", Command::SeekTo { position_ms: 0 }).await.unwrap();
    assert_eq!(fake.state.lock().unwrap().calls, ["SetPosition /fake/1 0"]);
    // The player announced the seek, so the backend re-reads without being asked.
    until(&mut rx, "the new position", |p| p.iter().any(|p| p.position_ms == 0)).await;
}

#[tokio::test]
async fn sends_the_other_controls_through() {
    let bus = private_bus().await;
    let fake = fake_player(&bus, "fake", true).await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    until(&mut rx, "the player", |p| !p.is_empty()).await;

    backend.control("fake", Command::Previous).await.unwrap();
    backend.control("fake", Command::SetShuffle(true)).await.unwrap();
    backend.control("fake", Command::SetLoop(LoopMode::Track)).await.unwrap();
    backend.control("fake", Command::SetVolume(1.7)).await.unwrap();
    assert_eq!(
        fake.state.lock().unwrap().calls,
        ["Previous", "Shuffle true", "Loop Track", "Volume 1.00"],
        "volume is clamped"
    );
}

#[tokio::test]
async fn refuses_what_the_player_cannot_do() {
    let bus = private_bus().await;
    let _fake = fake_player(&bus, "fake", false).await;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    until(&mut rx, "the player", |p| !p.is_empty()).await;

    let seek = backend.control("fake", Command::SeekTo { position_ms: 5 }).await;
    assert!(matches!(seek, Err(ControlError::Unsupported)), "{seek:?}");
    let unknown = backend.control("nobody", Command::PlayPause).await;
    assert!(matches!(unknown, Err(ControlError::NoSuchPlayer(_))), "{unknown:?}");
}

#[tokio::test]
async fn rereads_a_player_that_does_not_announce_what_a_command_changed() {
    let bus = private_bus().await;
    let fake = fake_player(&bus, "quiet", true).await;
    fake.state.lock().unwrap().silent = true;
    let backend = MprisBackend::connect_to(&bus.address).await.unwrap();
    let mut rx = backend.players();
    until(&mut rx, "the player", |p| !p.is_empty()).await;

    backend.control("quiet", Command::PlayPause).await.unwrap();
    let players = until(&mut rx, "pause, though nothing announced it", |p| {
        p.iter().any(|p| p.status == PlaybackStatus::Paused)
    })
    .await;
    assert_eq!(only(&players, "quiet").status, PlaybackStatus::Paused);
}
