//! Turns what a player says over D-Bus into a [`Player`].
//!
//! Players are sloppy in ways the spec allows or doesn't: lengths come as
//! `i64`, `u64` or `i32`, artists as a list or a lone string, and any
//! property may be missing. Nothing here fails because one field is odd.

use std::{collections::HashMap, time::Instant};

use nowplaying_core::{LoopMode, PlaybackStatus, Player, Track};
use zbus::OwnedVariant;

type Props = HashMap<String, OwnedVariant>;

fn text(props: &mut Props, key: &str) -> Option<String> {
    props.remove(key).and_then(|v| String::try_from(v).ok())
}

fn flag(props: &mut Props, key: &str) -> Option<bool> {
    props.remove(key).and_then(|v| bool::try_from(v).ok())
}

fn int(value: &OwnedVariant) -> Option<i64> {
    let again = || value.try_clone().ok();
    again()
        .and_then(|v| i64::try_from(v).ok())
        .or_else(|| again().and_then(|v| u64::try_from(v).ok()).and_then(|v| i64::try_from(v).ok()))
        .or_else(|| again().and_then(|v| i32::try_from(v).ok()).map(i64::from))
        .or_else(|| again().and_then(|v| u32::try_from(v).ok()).map(i64::from))
}

fn artists(props: &mut Props) -> Vec<String> {
    let Some(value) = props.remove("xesam:artist") else { return Vec::new() };
    let list = value
        .try_clone()
        .ok()
        .and_then(|v| Vec::<String>::try_from(v).ok())
        .or_else(|| String::try_from(value).ok().map(|one| vec![one]))
        .unwrap_or_default();
    list.into_iter().map(|a| a.trim().to_owned()).filter(|a| !a.is_empty()).collect()
}

/// The last part of a `file:///music/Some%20Song.flac`, for players that give no title.
fn name_from_url(url: &str) -> Option<String> {
    let last = url.split(['?', '#']).next()?.rsplit('/').next()?;
    let bytes = last.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| char::from(b).to_digit(16);
        match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(hi), Some(lo)) => {
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            (byte, _, _) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    let name = String::from_utf8_lossy(&out).into_owned();
    let stem = name.rsplit_once('.').map_or(name.as_str(), |(stem, _)| stem).trim().to_owned();
    (!stem.is_empty()).then_some(stem)
}

/// The track in MPRIS metadata, or `None` when nothing is loaded.
pub fn track(mut meta: Props) -> Option<Track> {
    let mut title = text(&mut meta, "xesam:title").unwrap_or_default().trim().to_owned();
    if title.is_empty() {
        title = text(&mut meta, "xesam:url").and_then(|url| name_from_url(&url)).unwrap_or_default();
    }
    let artists = artists(&mut meta);
    if title.is_empty() && artists.is_empty() {
        return None;
    }
    let length_ms = meta
        .get("mpris:length")
        .and_then(int)
        .filter(|us| *us > 0)
        .and_then(|us| u64::try_from(us / 1000).ok());
    Some(Track {
        title,
        artists,
        album: text(&mut meta, "xesam:album").map(|a| a.trim().to_owned()).filter(|a| !a.is_empty()),
        length_ms,
        art_url: text(&mut meta, "mpris:artUrl").filter(|a| !a.is_empty()),
    })
}

/// A player from its `GetAll` answer for the Player interface.
pub fn player(id: &str, identity: Option<String>, mut all: Props) -> Player {
    let status = match text(&mut all, "PlaybackStatus").as_deref() {
        Some("Playing") => PlaybackStatus::Playing,
        Some("Paused") => PlaybackStatus::Paused,
        _ => PlaybackStatus::Stopped,
    };
    let meta = all.remove("Metadata").and_then(|v| Props::try_from(v).ok()).unwrap_or_default();
    let position_us = all.get("Position").and_then(int).unwrap_or(0);
    let rate = all.remove("Rate").and_then(|v| f64::try_from(v).ok()).unwrap_or(1.0);
    let loop_mode = text(&mut all, "LoopStatus").and_then(|s| match s.as_str() {
        "None" => Some(LoopMode::None),
        "Track" => Some(LoopMode::Track),
        "Playlist" => Some(LoopMode::Playlist),
        _ => None,
    });
    Player {
        id: id.to_owned(),
        identity: identity.filter(|i| !i.is_empty()).unwrap_or_else(|| id.to_owned()),
        status,
        rate,
        track: track(meta),
        position_ms: u64::try_from(position_us / 1000).unwrap_or(0),
        sampled_at: Instant::now(),
        shuffle: flag(&mut all, "Shuffle"),
        loop_mode,
        volume: all
            .remove("Volume")
            .and_then(|v| f64::try_from(v).ok())
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 1.0)),
        can_next: flag(&mut all, "CanGoNext").unwrap_or(true),
        can_previous: flag(&mut all, "CanGoPrevious").unwrap_or(true),
        can_seek: flag(&mut all, "CanSeek").unwrap_or(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_come_from_the_file_name_when_a_player_gives_none() {
        assert_eq!(name_from_url("file:///music/Some%20Song.flac").as_deref(), Some("Some Song"));
        assert_eq!(name_from_url("https://x.example/a/b/video?t=3").as_deref(), Some("video"));
        assert_eq!(name_from_url("file:///music/"), None);
    }

    #[test]
    fn a_stray_percent_is_left_alone() {
        assert_eq!(name_from_url("file:///a/100%.mp3").as_deref(), Some("100%"));
    }

    #[test]
    fn nothing_loaded_is_no_track() {
        assert_eq!(track(Props::new()), None);
    }
}
