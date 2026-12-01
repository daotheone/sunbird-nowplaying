//! Album art, for Discord to draw from a loopback URL.
//!
//! Players give a `file://` or `https://` address for the cover. The address
//! comes from the player, so nothing is trusted: only image bytes ever leave
//! (a file that isn't a picture is refused, whatever its name), reads and
//! downloads are size-capped, and plain `http://` is never fetched.

use std::{collections::VecDeque, path::PathBuf, sync::Mutex, time::Duration};

const MAX_BYTES: usize = 8 << 20;
const KEPT: usize = 8;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum Error {
    #[error("the player has no album art")]
    None,
    #[error("album art at an address this daemon won't open")]
    Refused,
    #[error("the album art isn't an image")]
    NotAnImage,
    #[error("the album art is too large")]
    TooLarge,
    #[error("couldn't load the album art: {0}")]
    Failed(String),
}

#[derive(Clone)]
pub struct Image {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

/// The kind of picture these bytes are, by their first few.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

/// `%20` and friends in a file URL's path.
fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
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
    out
}

/// The local path in a `file:///...` URL, when it names this machine.
fn file_path(url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("file://")?;
    let path = rest.strip_prefix("localhost").unwrap_or(rest);
    path.starts_with('/').then(|| PathBuf::from(String::from_utf8_lossy(&percent_decode(path)).into_owned()))
}

pub struct Art {
    http: reqwest::Client,
    /// Tests fetch from a plain-HTTP stand-in; the daemon itself never does.
    allow_http: bool,
    kept: Mutex<VecDeque<(String, Image)>>,
}

impl Art {
    pub fn new() -> Self {
        Self::build(false)
    }

    #[cfg(test)]
    fn for_tests() -> Self {
        Self::build(true)
    }

    fn build(allow_http: bool) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::limited(3))
            .build()
            .expect("an HTTP client with default settings builds");
        Self { http, allow_http, kept: Mutex::default() }
    }

    /// The picture at `url`, from memory when it was loaded lately.
    pub async fn load(&self, url: Option<&str>) -> Result<Image, Error> {
        let url = url.filter(|u| !u.is_empty()).ok_or(Error::None)?;
        if let Some((_, image)) = self.kept.lock().expect("art lock").iter().find(|(key, _)| key == url) {
            return Ok(image.clone());
        }
        let bytes = if let Some(path) = file_path(url) {
            read_file(path).await?
        } else if url.starts_with("https://") || (self.allow_http && url.starts_with("http://")) {
            self.download(url).await?
        } else {
            return Err(Error::Refused);
        };
        let image = Image { content_type: sniff(&bytes).ok_or(Error::NotAnImage)?, bytes };
        let mut kept = self.kept.lock().expect("art lock");
        kept.push_front((url.to_owned(), image.clone()));
        kept.truncate(KEPT);
        Ok(image)
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, Error> {
        let failed = |err: reqwest::Error| Error::Failed(err.without_url().to_string());
        let response = self.http.get(url).send().await.map_err(failed)?;
        if !response.status().is_success() {
            return Err(Error::Failed(format!("HTTP {}", response.status().as_u16())));
        }
        if response.content_length().is_some_and(|n| n > MAX_BYTES as u64) {
            return Err(Error::TooLarge);
        }
        let bytes = response.bytes().await.map_err(failed)?;
        if bytes.len() > MAX_BYTES { Err(Error::TooLarge) } else { Ok(bytes.to_vec()) }
    }
}

async fn read_file(path: PathBuf) -> Result<Vec<u8>, Error> {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(&path).await.map_err(|e| Error::Failed(e.to_string()))?;
    // Never read past the cap, whatever the file claims to be (a device, a huge download).
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| Error::Failed(e.to_string()))?;
    if bytes.len() > MAX_BYTES { Err(Error::TooLarge) } else { Ok(bytes) }
}

#[cfg(test)]
mod tests {
    use axum::{Router, http::header, routing::get};

    use super::*;

    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];

    #[test]
    fn recognises_pictures_by_their_first_bytes() {
        assert_eq!(sniff(PNG), Some("image/png"));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff(b"GIF89a"), Some("image/gif"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff(b"RIFF\0\0\0\0WAVEfmt "), None);
        assert_eq!(sniff(b"<html>"), None);
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn file_urls_become_paths() {
        assert_eq!(file_path("file:///home/me/a%20b.png"), Some("/home/me/a b.png".into()));
        assert_eq!(file_path("file://localhost/x/y.png"), Some("/x/y.png".into()));
        assert_eq!(file_path("file://otherhost/x.png"), None, "another machine's file");
        assert_eq!(file_path("https://x/y.png"), None);
    }

    #[tokio::test]
    async fn serves_a_local_picture() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cover art.png");
        std::fs::write(&path, PNG).unwrap();
        let url = format!("file://{}", path.to_str().unwrap().replace(' ', "%20"));
        let image = Art::new().load(Some(&url)).await.unwrap();
        assert_eq!((image.content_type, image.bytes), ("image/png", PNG.to_vec()));
    }

    #[tokio::test]
    async fn a_file_that_is_not_a_picture_never_leaves() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secrets.txt");
        std::fs::write(&path, "hunter2").unwrap();
        let url = format!("file://{}", path.display());
        assert_eq!(Art::new().load(Some(&url)).await.err(), Some(Error::NotAnImage));
    }

    #[tokio::test]
    async fn an_oversize_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.png");
        let mut bytes = PNG.to_vec();
        bytes.resize(MAX_BYTES + 10, 0);
        std::fs::write(&path, bytes).unwrap();
        let url = format!("file://{}", path.display());
        assert_eq!(Art::new().load(Some(&url)).await.err(), Some(Error::TooLarge));
    }

    #[tokio::test]
    async fn no_address_and_odd_addresses_are_refused() {
        let art = Art::new();
        assert_eq!(art.load(None).await.err(), Some(Error::None));
        assert_eq!(art.load(Some("")).await.err(), Some(Error::None));
        assert_eq!(
            art.load(Some("http://example.com/a.png")).await.err(),
            Some(Error::Refused),
            "never plain http"
        );
        assert_eq!(art.load(Some("ftp://example.com/a.png")).await.err(), Some(Error::Refused));
        assert!(matches!(art.load(Some("file:///nonexistent/x.png")).await, Err(Error::Failed(_))));
    }

    #[tokio::test]
    async fn downloads_a_remote_picture_once_and_keeps_it() {
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = std::sync::Arc::clone(&hits);
        let app = Router::new().route(
            "/cover.png",
            get(move || async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                ([(header::CONTENT_TYPE, "image/png")], PNG.to_vec())
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/cover.png", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let art = Art::for_tests();
        assert_eq!(art.load(Some(&url)).await.unwrap().content_type, "image/png");
        assert_eq!(art.load(Some(&url)).await.unwrap().bytes, PNG);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_remote_page_that_is_not_a_picture_is_refused() {
        let app = Router::new().route("/x", get(|| async { "<html>not a cover</html>" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/x", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        assert_eq!(Art::for_tests().load(Some(&url)).await.err(), Some(Error::NotAnImage));
    }
}
