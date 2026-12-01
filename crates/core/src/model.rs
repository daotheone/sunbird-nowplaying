//! What a media player is, independent of how it was found.

use std::time::Instant;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Playing,
    Paused,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoopMode {
    None,
    Track,
    Playlist,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Track {
    pub title: String,
    pub artists: Vec<String>,
    pub album: Option<String>,
    /// `None` for streams and for players that don't say.
    pub length_ms: Option<u64>,
    pub art_url: Option<String>,
}

/// One player at one moment. `position_ms` was true at `sampled_at`; use
/// [`Player::position_at`] for any other moment.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Player {
    /// Stable while the player runs, e.g. `spotify` or `firefox.instance_1_94`.
    pub id: String,
    /// What the app calls itself, e.g. `Spotify`.
    pub identity: String,
    pub status: PlaybackStatus,
    pub rate: f64,
    pub track: Option<Track>,
    pub position_ms: u64,
    #[serde(skip, default = "Instant::now")]
    pub sampled_at: Instant,
    /// `None` when the player has no such control, which hides its button.
    pub shuffle: Option<bool>,
    pub loop_mode: Option<LoopMode>,
    /// 0.0 to 1.0, or `None` when the player has no volume of its own.
    pub volume: Option<f64>,
    pub can_next: bool,
    pub can_previous: bool,
    pub can_seek: bool,
}

impl Player {
    /// Where playback is at `now`, run on from the last sample while playing.
    #[must_use]
    pub fn position_at(&self, now: Instant) -> u64 {
        if self.status != PlaybackStatus::Playing {
            return self.position_ms;
        }
        let elapsed = now.saturating_duration_since(self.sampled_at).as_secs_f64() * 1000.0;
        // Rates are small positive numbers; a bad one must not run time backwards.
        let rate = if self.rate.is_finite() && self.rate > 0.0 { self.rate } else { 1.0 };
        let at = self.position_ms.saturating_add((elapsed * rate) as u64);
        match self.track.as_ref().and_then(|t| t.length_ms) {
            Some(length) => at.min(length),
            None => at,
        }
    }

    /// This player with its position moved up to `now`, as sent to clients.
    #[must_use]
    pub fn as_of(&self, now: Instant) -> Self {
        Self { position_ms: self.position_at(now), sampled_at: now, ..self.clone() }
    }
}

/// Equality is about what the player says, not when it was asked.
impl PartialEq for Player {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
            && self.identity == other.identity
            && self.status == other.status
            && self.rate.to_bits() == other.rate.to_bits()
            && self.track == other.track
            && self.position_ms == other.position_ms
            && self.shuffle == other.shuffle
            && self.loop_mode == other.loop_mode
            && self.volume.map(f64::to_bits) == other.volume.map(f64::to_bits)
            && self.can_next == other.can_next
            && self.can_previous == other.can_previous
            && self.can_seek == other.can_seek
    }
}

/// Something to ask a player to do.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Command {
    PlayPause,
    Next,
    Previous,
    SeekTo {
        position_ms: u64,
    },
    SetShuffle(bool),
    SetLoop(LoopMode),
    /// 0.0 to 1.0.
    SetVolume(f64),
}

#[derive(Debug, thiserror::Error)]
pub enum ControlError {
    #[error("no such player: {0}")]
    NoSuchPlayer(String),
    #[error("the player doesn't support that")]
    Unsupported,
    #[error("the player refused: {0}")]
    Refused(String),
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn player(status: PlaybackStatus, position_ms: u64, length_ms: Option<u64>) -> Player {
        Player {
            id: "p".into(),
            identity: "P".into(),
            status,
            rate: 1.0,
            track: Some(Track { title: "t".into(), length_ms, ..Track::default() }),
            position_ms,
            sampled_at: Instant::now(),
            shuffle: None,
            loop_mode: None,
            volume: None,
            can_next: true,
            can_previous: true,
            can_seek: true,
        }
    }

    #[test]
    fn position_runs_on_while_playing() {
        let p = player(PlaybackStatus::Playing, 10_000, Some(200_000));
        let later = p.sampled_at + Duration::from_secs(3);
        assert_eq!(p.position_at(later), 13_000);
    }

    #[test]
    fn position_holds_while_paused() {
        let p = player(PlaybackStatus::Paused, 10_000, Some(200_000));
        assert_eq!(p.position_at(p.sampled_at + Duration::from_secs(30)), 10_000);
    }

    #[test]
    fn position_stops_at_the_end_of_the_track() {
        let p = player(PlaybackStatus::Playing, 199_000, Some(200_000));
        assert_eq!(p.position_at(p.sampled_at + Duration::from_secs(60)), 200_000);
    }

    #[test]
    fn position_follows_the_playback_rate() {
        let mut p = player(PlaybackStatus::Playing, 0, None);
        p.rate = 2.0;
        assert_eq!(p.position_at(p.sampled_at + Duration::from_secs(5)), 10_000);
    }

    #[test]
    fn a_nonsense_rate_counts_as_normal_speed() {
        let mut p = player(PlaybackStatus::Playing, 0, None);
        p.rate = -3.0;
        assert_eq!(p.position_at(p.sampled_at + Duration::from_secs(2)), 2_000);
    }

    #[test]
    fn equality_ignores_when_it_was_sampled() {
        let a = player(PlaybackStatus::Paused, 5, None);
        let mut b = a.clone();
        b.sampled_at += Duration::from_secs(9);
        assert_eq!(a, b);
    }
}
