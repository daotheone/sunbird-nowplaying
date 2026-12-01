//! Synced lyrics from [LRCLIB](https://lrclib.net), kept on disk so a song
//! only ever costs one request.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use nowplaying_core::lyrics::{Line, parse_lrc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How long "LRCLIB has nothing for this song" is believed; people add lyrics.
const MISSING_FOR: Duration = Duration::from_secs(3 * 24 * 3600);
/// How long every lookup waits after LRCLIB says 429. Its `Retry-After` is
/// not read, so this is a conservative guess.
const RATE_LIMIT_PAUSE: Duration = Duration::from_secs(60);
/// A search hit whose length is further off than this is another recording.
const LENGTH_TOLERANCE_MS: u64 = 8_000;
const CACHE_ENTRIES: usize = 1000;
const USER_AGENT: &str =
    concat!("nowplayingd/", env!("CARGO_PKG_VERSION"), " (https://github.com/daotheone/sunbird-nowplaying)");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Query {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub length_ms: Option<u64>,
}

impl Query {
    fn key(&self) -> String {
        // Seconds, not milliseconds: players disagree by a few hundred.
        let text = format!(
            "{}\n{}\n{}\n{}",
            self.artist.trim().to_lowercase(),
            self.title.trim().to_lowercase(),
            self.album.trim().to_lowercase(),
            self.length_ms.map_or(0, |ms| ms / 1000),
        );
        Sha256::digest(text.as_bytes()).iter().fold(String::new(), |mut hex, byte| {
            hex.push_str(&format!("{byte:02x}"));
            hex
        })
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("LRCLIB is rate limiting, try again soon")]
    RateLimited,
    #[error("couldn't reach LRCLIB: {0}")]
    Unreachable(String),
    #[error("LRCLIB answered {0}")]
    Status(u16),
    #[error("LRCLIB sent something unreadable: {0}")]
    Unreadable(String),
}

#[derive(Serialize, Deserialize)]
struct Entry {
    at: u64,
    lines: Option<Vec<Line>>,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// One JSON file per song, named by a hash of what identifies it.
pub struct Cache {
    dir: PathBuf,
}

impl Cache {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.json"))
    }

    /// `Some(None)` is a remembered "no lyrics"; `None` is "ask LRCLIB".
    fn get(&self, key: &str) -> Option<Option<Vec<Line>>> {
        let entry: Entry = serde_json::from_slice(&std::fs::read(self.path(key)).ok()?).ok()?;
        match entry.lines {
            Some(lines) => Some(Some(lines)),
            None if now_secs().saturating_sub(entry.at) < MISSING_FOR.as_secs() => Some(None),
            None => None,
        }
    }

    fn put(&self, key: &str, lines: Option<Vec<Line>>) {
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&self.dir)?;
            let bytes =
                serde_json::to_vec(&Entry { at: now_secs(), lines }).map_err(std::io::Error::other)?;
            // Written aside and renamed in, so a crash never leaves half a file.
            let temp = self.dir.join(format!("{key}.tmp"));
            std::fs::write(&temp, bytes)?;
            std::fs::rename(temp, self.path(key))
        };
        if let Err(err) = write() {
            tracing::warn!(%err, dir = %self.dir.display(), "couldn't cache lyrics");
            return;
        }
        self.trim();
    }

    /// Drops the oldest entries past the limit.
    fn trim(&self) {
        let Ok(read) = std::fs::read_dir(&self.dir) else { return };
        let mut files: Vec<_> = read
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        if files.len() <= CACHE_ENTRIES {
            return;
        }
        files.sort();
        for (_, path) in files.iter().take(files.len() - CACHE_ENTRIES) {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Forgets everything; returns how many songs that was.
    pub fn purge(&self) -> usize {
        let Ok(read) = std::fs::read_dir(&self.dir) else { return 0 };
        read.flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter(|e| std::fs::remove_file(e.path()).is_ok())
            .count()
    }
}

#[derive(Deserialize)]
struct Record {
    #[serde(rename = "syncedLyrics")]
    synced: Option<String>,
    duration: Option<f64>,
}

impl Record {
    fn lines(&self) -> Option<Vec<Line>> {
        let lines = parse_lrc(self.synced.as_deref()?);
        (!lines.is_empty()).then_some(lines)
    }
}

pub struct Lyrics {
    http: reqwest::Client,
    base: String,
    cache: Cache,
    paused_until: Mutex<Option<Instant>>,
}

impl Lyrics {
    pub fn new(base: &str, cache_dir: PathBuf) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(8))
            .build()
            .expect("an HTTP client with default settings builds");
        Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
            cache: Cache::new(cache_dir),
            paused_until: Mutex::default(),
        }
    }

    pub fn purge(&self) -> usize {
        self.cache.purge()
    }

    /// Synced lines for the song, or `None` when LRCLIB has none.
    pub async fn find(&self, query: &Query) -> Result<Option<Vec<Line>>, Error> {
        let key = query.key();
        if let Some(cached) = self.cache.get(&key) {
            return Ok(cached);
        }
        if self.paused_until.lock().expect("pause lock").is_some_and(|until| Instant::now() < until) {
            return Err(Error::RateLimited);
        }
        let lines = self.lookup(query).await?;
        self.cache.put(&key, lines.clone());
        Ok(lines)
    }

    async fn get(&self, route: &str, params: &[(&str, String)]) -> Result<Option<reqwest::Response>, Error> {
        let response = self
            .http
            .get(format!("{}{route}", self.base))
            .query(params)
            .send()
            .await
            .map_err(|err| Error::Unreachable(err.without_url().to_string()))?;
        match response.status().as_u16() {
            200 => Ok(Some(response)),
            404 => Ok(None),
            429 => {
                *self.paused_until.lock().expect("pause lock") = Some(Instant::now() + RATE_LIMIT_PAUSE);
                Err(Error::RateLimited)
            }
            other => Err(Error::Status(other)),
        }
    }

    async fn lookup(&self, q: &Query) -> Result<Option<Vec<Line>>, Error> {
        // An exact match on everything first; it needs an artist and a length.
        if let (false, Some(length)) = (q.artist.is_empty(), q.length_ms) {
            let params = [
                ("artist_name", q.artist.clone()),
                ("track_name", q.title.clone()),
                ("album_name", q.album.clone()),
                ("duration", (length / 1000).to_string()),
            ];
            if let Some(response) = self.get("/api/get", &params).await? {
                let record: Record = response.json().await.map_err(|e| Error::Unreadable(e.to_string()))?;
                if let Some(lines) = record.lines() {
                    return Ok(Some(lines));
                }
            }
        }
        // Then a search, which finds songs whose album or length differ a little.
        let params = if q.artist.is_empty() {
            vec![("q", q.title.clone())]
        } else {
            vec![("artist_name", q.artist.clone()), ("track_name", q.title.clone())]
        };
        let Some(response) = self.get("/api/search", &params).await? else { return Ok(None) };
        let hits: Vec<Record> = response.json().await.map_err(|e| Error::Unreadable(e.to_string()))?;
        let off = |hit: &Record| match (q.length_ms, hit.duration) {
            (Some(want), Some(got)) => (got * 1000.0 - want as f64).abs() as u64,
            _ => 0,
        };
        let best = hits
            .iter()
            .filter(|hit| hit.lines().is_some() && (q.length_ms.is_none() || off(hit) <= LENGTH_TOLERANCE_MS))
            .min_by_key(|hit| off(hit));
        Ok(best.and_then(Record::lines))
    }
}

/// Where lyrics are kept: `$XDG_CACHE_HOME/nowplaying/lyrics`, else `~/.cache/...`.
pub fn default_cache_dir() -> PathBuf {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| Path::new(&home).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("nowplaying").join("lyrics")
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use axum::{Json, Router, extract::Query as Params, http::StatusCode, routing::get};
    use serde_json::{Value, json};

    use super::*;

    fn query(title: &str) -> Query {
        Query {
            title: title.into(),
            artist: "Artist".into(),
            album: "Album".into(),
            length_ms: Some(200_000),
        }
    }

    /// A stand-in LRCLIB that counts the requests it gets.
    async fn lrclib(get_status: u16, search: Value) -> (String, Arc<AtomicUsize>) {
        let hits = Arc::new(AtomicUsize::new(0));
        let (a, b) = (Arc::clone(&hits), Arc::clone(&hits));
        let app = Router::new()
            .route(
                "/api/get",
                get(move |Params(p): Params<std::collections::HashMap<String, String>>| async move {
                    a.fetch_add(1, Ordering::SeqCst);
                    match get_status {
                        200 => (StatusCode::OK, Json(json!({"duration": 200.0, "syncedLyrics": format!("[00:01.00]exact {}", p["track_name"])}))),
                        code => (StatusCode::from_u16(code).unwrap(), Json(json!({}))),
                    }
                }),
            )
            .route(
                "/api/search",
                get(move || async move {
                    b.fetch_add(1, Ordering::SeqCst);
                    Json(search)
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, hits)
    }

    fn service(url: &str) -> (Lyrics, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        (Lyrics::new(url, dir.path().join("lyrics")), dir)
    }

    #[tokio::test]
    async fn an_exact_match_is_used_and_cached() {
        let (url, hits) = lrclib(200, json!([])).await;
        let (lyrics, _dir) = service(&url);
        let first = lyrics.find(&query("Song")).await.unwrap().unwrap();
        assert_eq!(first[0].text, "exact Song");
        assert_eq!(first[0].t, 1000);
        // The second ask never leaves the machine.
        assert_eq!(lyrics.find(&query("Song")).await.unwrap().unwrap(), first);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn the_cache_survives_a_restart() {
        let (url, hits) = lrclib(200, json!([])).await;
        let dir = tempfile::tempdir().unwrap();
        Lyrics::new(&url, dir.path().into()).find(&query("Song")).await.unwrap();
        let again = Lyrics::new(&url, dir.path().into()).find(&query("Song")).await.unwrap();
        assert!(again.is_some());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn falls_back_to_the_closest_search_hit() {
        let search = json!([
            {"duration": 300.0, "syncedLyrics": "[00:01.00]too long"},
            {"duration": 203.0, "syncedLyrics": "[00:01.00]right one"},
            {"duration": 200.0, "syncedLyrics": null},
        ]);
        let (url, _) = lrclib(404, search).await;
        let (lyrics, _dir) = service(&url);
        let found = lyrics.find(&query("Song")).await.unwrap().unwrap();
        assert_eq!(found[0].text, "right one");
    }

    #[tokio::test]
    async fn a_hit_for_another_recording_is_not_used() {
        let (url, _) =
            lrclib(404, json!([{"duration": 340.0, "syncedLyrics": "[00:01.00]live version"}])).await;
        let (lyrics, _dir) = service(&url);
        assert_eq!(lyrics.find(&query("Song")).await.unwrap(), None);
    }

    #[tokio::test]
    async fn without_a_length_any_synced_hit_will_do() {
        let (url, _) =
            lrclib(404, json!([{"duration": 340.0, "syncedLyrics": "[00:01.00]some version"}])).await;
        let (lyrics, _dir) = service(&url);
        let q = Query { length_ms: None, artist: String::new(), ..query("Song") };
        assert!(lyrics.find(&q).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn no_lyrics_is_remembered_too() {
        let (url, hits) = lrclib(404, json!([])).await;
        let (lyrics, _dir) = service(&url);
        assert_eq!(lyrics.find(&query("Song")).await.unwrap(), None);
        assert_eq!(lyrics.find(&query("Song")).await.unwrap(), None);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "one get and one search, then nothing");
    }

    #[tokio::test]
    async fn rate_limiting_pauses_every_lookup_and_is_not_cached() {
        let (url, hits) = lrclib(429, json!([])).await;
        let (lyrics, _dir) = service(&url);
        assert!(matches!(lyrics.find(&query("A")).await, Err(Error::RateLimited)));
        assert!(matches!(lyrics.find(&query("B")).await, Err(Error::RateLimited)));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "the second lookup never asked");
    }

    #[tokio::test]
    async fn server_errors_are_errors_not_missing_lyrics() {
        let (url, _) = lrclib(500, json!([])).await;
        let (lyrics, _dir) = service(&url);
        assert!(matches!(lyrics.find(&query("A")).await, Err(Error::Status(500))));
    }

    #[tokio::test]
    async fn purging_forgets_cached_songs() {
        let (url, hits) = lrclib(200, json!([])).await;
        let (lyrics, _dir) = service(&url);
        lyrics.find(&query("Song")).await.unwrap();
        assert_eq!(lyrics.purge(), 1);
        lyrics.find(&query("Song")).await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_song_is_the_same_song_whatever_the_case_or_a_few_ms() {
        let a = query("Song");
        let b = Query { title: " SONG ".into(), length_ms: Some(200_400), ..a.clone() };
        assert_eq!(a.key(), b.key());
        assert_ne!(a.key(), Query { length_ms: Some(230_000), ..a.clone() }.key());
    }
}
