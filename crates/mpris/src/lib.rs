//! Linux media players, through MPRIS on the D-Bus session bus.
//!
//! Nothing polls. A manager task follows players appearing and leaving, and
//! each player gets a task that re-reads it when it announces a change.

mod parse;
mod proxies;

use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::{FutureExt, StreamExt};
use nowplaying_core::{Backend, Command, ControlError, LoopMode, Player};
use proxies::{MprisPlayerProxy, PATH, PLAYER_INTERFACE, PREFIX, ROOT_INTERFACE};
use tokio::{
    sync::{Notify, watch},
    task::JoinHandle,
};
use zbus::{
    Connection, OwnedObjectPath, OwnedVariant,
    connection::Builder,
    fdo::{DBusProxy, PropertiesProxy},
    names::InterfaceName,
};

/// Players re-announce in bursts (a new song changes four properties); wait
/// this long for a burst to end before asking again.
const SETTLE: Duration = Duration::from_millis(40);
/// Some players never announce their position, so read everything again now and then.
const RESYNC: Duration = Duration::from_secs(30);

type Result<T> = std::result::Result<T, zbus::Error>;

struct Shared {
    players: Mutex<BTreeMap<String, Player>>,
    tx: watch::Sender<Vec<Player>>,
    /// Wakes a player's task to read it again, for players that don't announce what a command changed.
    pokes: Mutex<HashMap<String, Arc<Notify>>>,
}

impl Shared {
    fn publish(&self) {
        let now: Vec<Player> = self.players.lock().expect("players lock").values().cloned().collect();
        self.tx.send_if_modified(|current| {
            let changed = *current != now;
            if changed {
                *current = now;
            }
            changed
        });
    }

    fn set(&self, player: Player) {
        self.players.lock().expect("players lock").insert(player.id.clone(), player);
        self.publish();
    }

    fn remove(&self, id: &str) {
        self.pokes.lock().expect("pokes lock").remove(id);
        self.players.lock().expect("players lock").remove(id);
        self.publish();
    }

    fn poke_handle(&self, id: &str) -> Arc<Notify> {
        Arc::clone(self.pokes.lock().expect("pokes lock").entry(id.to_owned()).or_default())
    }

    fn poke(&self, id: &str) {
        if let Some(notify) = self.pokes.lock().expect("pokes lock").get(id) {
            notify.notify_one();
        }
    }

    fn get(&self, id: &str) -> Option<Player> {
        self.players.lock().expect("players lock").get(id).cloned()
    }
}

pub struct MprisBackend {
    conn: Connection,
    shared: Arc<Shared>,
    rx: watch::Receiver<Vec<Player>>,
    manager: JoinHandle<()>,
}

impl Drop for MprisBackend {
    fn drop(&mut self) {
        self.manager.abort();
    }
}

impl MprisBackend {
    /// On the user's session bus.
    pub async fn connect() -> Result<Self> {
        Self::start(Builder::session().build().await?).await
    }

    /// On the bus at `address`, which tests use to run on a private one.
    pub async fn connect_to(address: &str) -> Result<Self> {
        Self::start(Builder::address(address).build().await?).await
    }

    async fn start(conn: Connection) -> Result<Self> {
        let (tx, rx) = watch::channel(Vec::new());
        let shared = Arc::new(Shared { players: Mutex::default(), tx, pokes: Mutex::default() });
        // Subscribed before the first listing, so a player starting in between is seen.
        let dbus = DBusProxy::new(&conn).await?;
        let owners = dbus.receive_name_owner_changed().await?;
        let listed = dbus.list_names().await?;
        let manager = tokio::spawn(manage(conn.clone(), Arc::clone(&shared), owners, listed));
        Ok(Self { conn, shared, rx, manager })
    }

    async fn track_id(proxy: &MprisPlayerProxy<'_>) -> Option<OwnedObjectPath> {
        let meta = proxy.metadata().await.ok()?;
        let id = meta.get("mpris:trackid")?.try_clone().ok()?;
        let path = OwnedObjectPath::try_from(id.try_clone().ok()?)
            .ok()
            .or_else(|| String::try_from(id).ok().and_then(|s| OwnedObjectPath::try_from(s).ok()))?;
        // The spec's "no track" placeholder can't be seeked within.
        (path.as_str() != "/org/mpris/MediaPlayer2/TrackList/NoTrack").then_some(path)
    }
}

fn refused(err: impl std::fmt::Display) -> ControlError {
    ControlError::Refused(err.to_string())
}

impl Backend for MprisBackend {
    fn players(&self) -> watch::Receiver<Vec<Player>> {
        self.rx.clone()
    }

    async fn control(&self, id: &str, command: Command) -> std::result::Result<(), ControlError> {
        let known = self.shared.get(id).ok_or_else(|| ControlError::NoSuchPlayer(id.to_owned()))?;
        let proxy = MprisPlayerProxy::builder(&self.conn)
            .destination(format!("{PREFIX}{id}"))
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await
            .map_err(refused)?;
        match command {
            Command::PlayPause => proxy.play_pause().await,
            Command::Next => proxy.next().await,
            Command::Previous => proxy.previous().await,
            Command::SetShuffle(on) => {
                known.shuffle.ok_or(ControlError::Unsupported)?;
                proxy.set_shuffle(on).await
            }
            Command::SetLoop(mode) => {
                known.loop_mode.ok_or(ControlError::Unsupported)?;
                proxy
                    .set_loop_status(match mode {
                        LoopMode::None => "None",
                        LoopMode::Track => "Track",
                        LoopMode::Playlist => "Playlist",
                    })
                    .await
            }
            Command::SetVolume(level) => {
                known.volume.ok_or(ControlError::Unsupported)?;
                proxy.set_volume(level.clamp(0.0, 1.0)).await
            }
            Command::SeekTo { position_ms } => {
                if !known.can_seek {
                    return Err(ControlError::Unsupported);
                }
                let target = i64::try_from(position_ms.saturating_mul(1000)).unwrap_or(i64::MAX);
                match Self::track_id(&proxy).await {
                    Some(track) => proxy.set_position(&track, target).await,
                    // Players that give no track id can only seek relatively.
                    None => {
                        let now = proxy.position().await.map_err(refused)?;
                        proxy.seek(target - now).await
                    }
                }
            }
        }
        .map_err(refused)?;
        self.shared.poke(id);
        Ok(())
    }
}

async fn manage(
    conn: Connection,
    shared: Arc<Shared>,
    mut owners: zbus::fdo::NameOwnerChangedStream,
    listed: Vec<zbus::names::OwnedBusName>,
) {
    let mut tasks: HashMap<String, JoinHandle<()>> = HashMap::new();
    let start = |tasks: &mut HashMap<String, JoinHandle<()>>, id: &str| {
        if tasks.contains_key(id) {
            return;
        }
        tracing::debug!(player = id, "player appeared");
        tasks.insert(id.to_owned(), tokio::spawn(follow(conn.clone(), Arc::clone(&shared), id.to_owned())));
    };
    for name in &listed {
        if let Some(id) = name.as_str().strip_prefix(PREFIX) {
            start(&mut tasks, id);
        }
    }
    while let Some(signal) = owners.next().await {
        let Ok(args) = signal.args() else { continue };
        let Some(id) = args.name().as_str().strip_prefix(PREFIX) else { continue };
        if args.new_owner().is_none() {
            tracing::debug!(player = id, "player left");
            if let Some(task) = tasks.remove(id) {
                task.abort();
            }
            shared.remove(id);
        } else {
            start(&mut tasks, id);
        }
    }
}

async fn read(props: &PropertiesProxy<'_>, id: &str) -> Result<Player> {
    let all = props.get_all(InterfaceName::try_from(PLAYER_INTERFACE)?).await?;
    let identity = props
        .get(InterfaceName::try_from(ROOT_INTERFACE)?, "Identity")
        .await
        .ok()
        .and_then(|v: OwnedVariant| String::try_from(v).ok());
    Ok(parse::player(id, identity, all))
}

/// Keeps one player's entry current until the task is aborted or the player goes.
async fn follow(conn: Connection, shared: Arc<Shared>, id: String) {
    if let Err(err) = follow_inner(&conn, &shared, &id).await {
        tracing::debug!(player = %id, %err, "stopped following");
    }
}

async fn follow_inner(conn: &Connection, shared: &Shared, id: &str) -> Result<()> {
    let bus = format!("{PREFIX}{id}");
    let props = PropertiesProxy::builder(conn).destination(bus.as_str()).path(PATH).build().await?;
    let player = MprisPlayerProxy::builder(conn)
        .destination(bus.as_str())
        .cache_properties(zbus::proxy::CacheProperties::No)
        .build()
        .await?;
    let mut changes = props.receive_properties_changed().await?;
    let mut seeks = player.receive_seeked().await?;
    let poked = shared.poke_handle(id);
    let mut resync = tokio::time::interval(RESYNC);
    resync.tick().await;
    loop {
        match read(&props, id).await {
            Ok(state) => shared.set(state),
            Err(err) => tracing::debug!(player = id, %err, "couldn't read player"),
        }
        tokio::select! {
            change = changes.next() => if change.is_none() { return Ok(()) },
            seek = seeks.next() => if seek.is_none() { return Ok(()) },
            _ = poked.notified() => {}
            _ = resync.tick() => {}
        }
        // Let a burst of announcements finish, then read once.
        tokio::time::sleep(SETTLE).await;
        while changes.next().now_or_never().is_some_and(|c| c.is_some()) {}
        while seeks.next().now_or_never().is_some_and(|s| s.is_some()) {}
    }
}
