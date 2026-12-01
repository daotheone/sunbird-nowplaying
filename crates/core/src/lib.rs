//! The parts of nowplaying that don't touch the operating system: what a
//! player is, which one to show, and how synced lyrics read.
//!
//! A platform plugs in by implementing [`Backend`].

pub mod lyrics;
pub mod model;
pub mod select;

use std::future::Future;

pub use model::{Command, ControlError, LoopMode, PlaybackStatus, Player, Track};
use tokio::sync::watch;

/// A source of players: MPRIS on Linux today, other systems' media APIs later.
pub trait Backend: Send + Sync + 'static {
    /// Every open player, republished whenever any of them changes.
    fn players(&self) -> watch::Receiver<Vec<Player>>;

    /// Asks the player with this id to do something.
    fn control(
        &self,
        player: &str,
        command: Command,
    ) -> impl Future<Output = Result<(), ControlError>> + Send;
}
