//! The HTTP API the plugin speaks, version 1.
//!
//! ```text
//! GET  /v1/hello                      who is this, and which API
//! GET  /v1/state?rev=N&wait_ms=M      the active player; waits up to M ms for a change after rev N
//! POST /v1/control/{action}           play-pause | next | previous | seek | shuffle | loop | volume
//! POST /v1/select                     pin a player (?player=ID), unpin (?player=), or ?next=1
//! GET  /v1/lyrics                     synced lyrics for ?title&artist&album&length_ms
//! POST /v1/lyrics/purge               forget cached lyrics
//! GET  /v1/art?player=ID              the player's album art, for Discord to draw (no header needed)
//! ```
//!
//! Every endpoint takes `ignore` and `prefer` (comma-separated app names).
//! Requests need an `x-nowplaying` header and a loopback `Host`, and must not
//! carry an `Origin`, which together keep web pages from driving the daemon.
//! The art endpoint skips the header, since Discord's image loader can't send
//! one, and only ever returns picture bytes.

use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use nowplaying_core::{Backend, Command, ControlError, LoopMode, select::Rules};
use serde::Deserialize;
use serde_json::json;

use crate::{
    art::{self, Art},
    hub::{Hub, View},
    lyrics::{self, Lyrics},
};

pub const API_VERSION: u32 = 1;
/// A client asking to wait is never held longer than this, so a dead
/// connection frees its task soon.
const MAX_WAIT: Duration = Duration::from_secs(25);

pub struct App<B: Backend> {
    pub hub: Arc<Hub<B>>,
    pub lyrics: Lyrics,
    pub art: Art,
}

pub fn router<B: Backend>(app: Arc<App<B>>) -> Router {
    Router::new()
        .route("/v1/hello", get(hello))
        .route("/v1/state", get(state::<B>))
        .route("/v1/control/{action}", post(control::<B>))
        .route("/v1/select", post(select::<B>))
        .route("/v1/lyrics", get(lyrics_for::<B>))
        .route("/v1/lyrics/purge", post(purge::<B>))
        .route("/v1/art", get(art_for::<B>))
        .layer(middleware::from_fn(guard))
        .with_state(app)
}

struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<ControlError> for ApiError {
    fn from(err: ControlError) -> Self {
        let status = match err {
            ControlError::NoSuchPlayer(_) => StatusCode::NOT_FOUND,
            ControlError::Unsupported => StatusCode::CONFLICT,
            ControlError::Refused(_) => StatusCode::BAD_GATEWAY,
        };
        Self(status, err.to_string())
    }
}

fn bad_request(message: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

async fn guard(request: Request, next: Next) -> Response {
    let headers: &HeaderMap = request.headers();
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    // `[::1]:7843` and `localhost` alike: drop a trailing port, if there is one.
    let name = match host.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    };
    let local = matches!(name, "127.0.0.1" | "localhost" | "[::1]");
    let needs_header = request.uri().path() != "/v1/art";
    if !local
        || headers.contains_key(header::ORIGIN)
        || (needs_header && !headers.contains_key("x-nowplaying"))
    {
        return ApiError(StatusCode::FORBIDDEN, "not from the now-playing plugin".into()).into_response();
    }
    next.run(request).await
}

#[derive(Deserialize, Default)]
struct Common {
    ignore: Option<String>,
    prefer: Option<String>,
}

impl Common {
    fn rules(&self) -> Rules {
        Rules::parse(self.ignore.as_deref().unwrap_or_default(), self.prefer.as_deref().unwrap_or_default())
    }
}

async fn hello() -> Json<serde_json::Value> {
    Json(
        json!({ "name": "nowplayingd", "version": env!("CARGO_PKG_VERSION"), "api": API_VERSION, "backend": "mpris" }),
    )
}

#[derive(Deserialize)]
struct StateQuery {
    rev: Option<u64>,
    wait_ms: Option<u64>,
    #[serde(flatten)]
    common: Common,
}

async fn state<B: Backend>(State(app): State<Arc<App<B>>>, Query(q): Query<StateQuery>) -> Json<View> {
    if let Some(rev) = q.rev {
        let wait = Duration::from_millis(q.wait_ms.unwrap_or(0)).min(MAX_WAIT);
        if !wait.is_zero() {
            app.hub.changed_since(rev, wait).await;
        }
    }
    Json(app.hub.view(&q.common.rules()))
}

#[derive(Deserialize)]
struct ControlQuery {
    player: Option<String>,
    position_ms: Option<u64>,
    /// 0.0 to 1.0, for `volume`.
    level: Option<f64>,
    state: Option<String>,
    #[serde(flatten)]
    common: Common,
}

async fn control<B: Backend>(
    State(app): State<Arc<App<B>>>,
    Path(action): Path<String>,
    Query(q): Query<ControlQuery>,
) -> Result<StatusCode, ApiError> {
    let on = || match q.state.as_deref() {
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        _ => Err(bad_request("state must be true or false")),
    };
    let command = match action.as_str() {
        "play-pause" => Command::PlayPause,
        "next" => Command::Next,
        "previous" => Command::Previous,
        "seek" => Command::SeekTo {
            position_ms: q.position_ms.ok_or_else(|| bad_request("seek needs position_ms"))?,
        },
        "shuffle" => Command::SetShuffle(on()?),
        "volume" => match q.level {
            Some(level) if level.is_finite() => Command::SetVolume(level.clamp(0.0, 1.0)),
            _ => return Err(bad_request("volume needs level, from 0 to 1")),
        },
        "loop" => Command::SetLoop(match q.state.as_deref() {
            Some("none") => LoopMode::None,
            Some("track") => LoopMode::Track,
            Some("playlist") => LoopMode::Playlist,
            _ => return Err(bad_request("state must be none, track or playlist")),
        }),
        other => return Err(ApiError(StatusCode::NOT_FOUND, format!("no such action: {other}"))),
    };
    app.hub.control(q.player.as_deref(), &q.common.rules(), command).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SelectQuery {
    player: Option<String>,
    next: Option<bool>,
    #[serde(flatten)]
    common: Common,
}

async fn select<B: Backend>(
    State(app): State<Arc<App<B>>>,
    Query(q): Query<SelectQuery>,
) -> Result<Json<View>, ApiError> {
    let rules = q.common.rules();
    if q.next == Some(true) {
        app.hub
            .pin_next(&rules)
            .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "no player is open".into()))?;
    } else {
        // An empty `player` unpins.
        app.hub.pin(q.player.filter(|id| !id.is_empty()));
    }
    Ok(Json(app.hub.view(&rules)))
}

#[derive(Deserialize)]
struct LyricsQuery {
    title: String,
    artist: Option<String>,
    album: Option<String>,
    length_ms: Option<u64>,
}

async fn lyrics_for<B: Backend>(
    State(app): State<Arc<App<B>>>,
    Query(q): Query<LyricsQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let query = lyrics::Query {
        title: q.title,
        artist: q.artist.unwrap_or_default(),
        album: q.album.unwrap_or_default(),
        length_ms: q.length_ms,
    };
    match app.lyrics.find(&query).await {
        Ok(lines) => Ok(Json(json!({ "lines": lines }))),
        Err(err @ lyrics::Error::RateLimited) => {
            Err(ApiError(StatusCode::TOO_MANY_REQUESTS, err.to_string()))
        }
        Err(err) => Err(ApiError(StatusCode::BAD_GATEWAY, err.to_string())),
    }
}

#[derive(Deserialize)]
struct ArtQuery {
    player: String,
}

async fn art_for<B: Backend>(
    State(app): State<Arc<App<B>>>,
    Query(q): Query<ArtQuery>,
) -> Result<Response, ApiError> {
    let player = app
        .hub
        .player(&q.player)
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("no such player: {}", q.player)))?;
    let url = player.track.and_then(|t| t.art_url);
    let loaded = app.art.load(url.as_deref()).await;
    match &loaded {
        Ok(image) => {
            tracing::info!(player = %q.player, bytes = image.bytes.len(), kind = image.content_type, "served album art")
        }
        Err(err) => tracing::warn!(player = %q.player, %err, "album art not served"),
    }
    match loaded {
        // The address carries the song, so a picture never goes stale.
        Ok(image) => Ok((
            [(header::CONTENT_TYPE, image.content_type), (header::CACHE_CONTROL, "private, max-age=3600")],
            image.bytes,
        )
            .into_response()),
        Err(art::Error::None) => Err(ApiError(StatusCode::NOT_FOUND, art::Error::None.to_string())),
        Err(err @ (art::Error::Refused | art::Error::NotAnImage | art::Error::TooLarge)) => {
            Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY, err.to_string()))
        }
        Err(err) => Err(ApiError(StatusCode::BAD_GATEWAY, err.to_string())),
    }
}

async fn purge<B: Backend>(State(app): State<Arc<App<B>>>) -> Json<serde_json::Value> {
    Json(json!({ "purged": app.lyrics.purge() }))
}

#[cfg(test)]
mod tests {
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use nowplaying_core::PlaybackStatus::{Paused, Playing};
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;
    use crate::hub::testing::{Fake, player};

    fn app(players: Vec<nowplaying_core::Player>) -> (Router, Arc<App<Fake>>) {
        let dir = tempfile::tempdir().unwrap().keep();
        let app = Arc::new(App {
            hub: Hub::new(Fake::new(players)),
            lyrics: Lyrics::new("http://127.0.0.1:9", dir),
            art: Art::new(),
        });
        (router(Arc::clone(&app)), app)
    }

    async fn call(router: &Router, method: &str, uri: &str) -> (StatusCode, Value) {
        send(
            router,
            Request::builder()
                .method(method)
                .uri(uri)
                .header("host", "127.0.0.1:7843")
                .header("x-nowplaying", "1"),
        )
        .await
    }

    async fn send(router: &Router, request: axum::http::request::Builder) -> (StatusCode, Value) {
        let response = router.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn says_hello() {
        let (router, _) = app(vec![]);
        let (status, body) = call(&router, "GET", "/v1/hello").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!((body["api"].as_u64(), body["name"].as_str()), (Some(1), Some("nowplayingd")));
    }

    #[tokio::test]
    async fn refuses_requests_a_web_page_could_make() {
        let (router, _) = app(vec![]);
        let plain = |b: axum::http::request::Builder| b;
        let cases = [
            ("no plugin header", plain(Request::builder().uri("/v1/hello").header("host", "127.0.0.1:7843"))),
            (
                "a foreign host (DNS rebinding)",
                plain(
                    Request::builder()
                        .uri("/v1/hello")
                        .header("host", "evil.example")
                        .header("x-nowplaying", "1"),
                ),
            ),
            (
                "a foreign host with a loopback prefix",
                plain(
                    Request::builder()
                        .uri("/v1/hello")
                        .header("host", "127.0.0.1.evil.example")
                        .header("x-nowplaying", "1"),
                ),
            ),
            (
                "a cross-origin page",
                plain(
                    Request::builder()
                        .uri("/v1/hello")
                        .header("host", "localhost:7843")
                        .header("x-nowplaying", "1")
                        .header("origin", "https://evil.example"),
                ),
            ),
            ("no host at all", plain(Request::builder().uri("/v1/hello").header("x-nowplaying", "1"))),
        ];
        for (what, request) in cases {
            let (status, _) = send(&router, request).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{what}");
        }
    }

    #[tokio::test]
    async fn accepts_every_spelling_of_loopback() {
        let (router, _) = app(vec![]);
        for host in ["127.0.0.1", "127.0.0.1:7843", "localhost", "localhost:1", "[::1]:7843", "[::1]"] {
            let request =
                Request::builder().uri("/v1/hello").header("host", host).header("x-nowplaying", "1");
            assert_eq!(send(&router, request).await.0, StatusCode::OK, "{host}");
        }
    }

    #[tokio::test]
    async fn reports_the_active_player_and_applies_rules() {
        let (router, _) = app(vec![player("firefox", Playing), player("mpv", Paused)]);
        let (_, body) = call(&router, "GET", "/v1/state").await;
        assert_eq!(body["active"]["id"], "firefox");
        assert_eq!(body["active"]["status"], "playing");
        assert_eq!(body["players"].as_array().unwrap().len(), 2);

        let (_, body) = call(&router, "GET", "/v1/state?ignore=firefox").await;
        assert_eq!(body["active"]["id"], "mpv");
        assert_eq!(body["players"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn no_players_is_a_null_active_not_an_error() {
        let (router, _) = app(vec![]);
        let (status, body) = call(&router, "GET", "/v1/state").await;
        assert_eq!(status, StatusCode::OK);
        assert!(body["active"].is_null());
    }

    #[tokio::test]
    async fn state_waits_for_a_change_after_the_revision_it_is_given() {
        let (router, app) = app(vec![player("a", Paused)]);
        let (_, first) = call(&router, "GET", "/v1/state").await;
        let rev = first["rev"].as_u64().unwrap();

        let waiting = tokio::spawn({
            let router = router.clone();
            async move { call(&router, "GET", &format!("/v1/state?rev={rev}&wait_ms=5000")).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished(), "should still be waiting");
        app.hub.backend_for_test().set(vec![player("a", Playing)]);
        let (_, body) = tokio::time::timeout(Duration::from_secs(2), waiting).await.unwrap().unwrap();
        assert_eq!(body["active"]["status"], "playing");
        assert!(body["rev"].as_u64().unwrap() > rev);
    }

    #[tokio::test]
    async fn state_with_a_stale_revision_answers_at_once() {
        let (router, _) = app(vec![]);
        let started = std::time::Instant::now();
        call(&router, "GET", "/v1/state?rev=0&wait_ms=20000").await;
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn controls_reach_the_player() {
        let (router, app) = app(vec![player("a", Playing)]);
        assert_eq!(call(&router, "POST", "/v1/control/play-pause").await.0, StatusCode::NO_CONTENT);
        assert_eq!(call(&router, "POST", "/v1/control/seek?position_ms=0").await.0, StatusCode::NO_CONTENT);
        assert_eq!(call(&router, "POST", "/v1/control/shuffle?state=true").await.0, StatusCode::NO_CONTENT);
        assert_eq!(call(&router, "POST", "/v1/control/loop?state=track").await.0, StatusCode::NO_CONTENT);
        let sent: Vec<_> =
            app.hub.backend_for_test().commands.lock().unwrap().iter().map(|(_, c)| *c).collect();
        assert_eq!(
            sent,
            [
                Command::PlayPause,
                Command::SeekTo { position_ms: 0 },
                Command::SetShuffle(true),
                Command::SetLoop(LoopMode::Track)
            ]
        );
    }

    #[tokio::test]
    async fn bad_controls_are_told_why() {
        let (router, _) = app(vec![player("a", Playing)]);
        assert_eq!(call(&router, "POST", "/v1/control/seek").await.0, StatusCode::BAD_REQUEST);
        assert_eq!(call(&router, "POST", "/v1/control/shuffle?state=maybe").await.0, StatusCode::BAD_REQUEST);
        assert_eq!(call(&router, "POST", "/v1/control/loop").await.0, StatusCode::BAD_REQUEST);
        assert_eq!(call(&router, "POST", "/v1/control/explode").await.0, StatusCode::NOT_FOUND);
        assert_eq!(call(&router, "POST", "/v1/control/next?player=gone").await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn controlling_with_nothing_open_is_not_found() {
        let (router, _) = app(vec![]);
        assert_eq!(call(&router, "POST", "/v1/control/next").await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn selecting_pins_cycles_and_unpins() {
        let (router, _) = app(vec![player("a", Playing), player("b", Paused)]);
        let (_, body) = call(&router, "POST", "/v1/select?player=b").await;
        assert_eq!((body["active"]["id"].as_str(), body["pinned"].as_str()), (Some("b"), Some("b")));
        let (_, body) = call(&router, "POST", "/v1/select?next=true").await;
        assert_eq!(body["active"]["id"], "a");
        let (_, body) = call(&router, "POST", "/v1/select?player=").await;
        assert!(body["pinned"].is_null());
    }

    #[tokio::test]
    async fn lyrics_failures_are_reported_not_hidden() {
        // The test service points at a port nothing listens on.
        let (router, _) = app(vec![]);
        let (status, body) = call(&router, "GET", "/v1/lyrics?title=Song&artist=A&length_ms=1000").await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(body["error"].as_str().unwrap().contains("LRCLIB"));
        assert_eq!(call(&router, "GET", "/v1/lyrics").await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn purging_reports_how_many_songs_it_forgot() {
        let (router, _) = app(vec![]);
        let (status, body) = call(&router, "POST", "/v1/lyrics/purge").await;
        assert_eq!((status, body["purged"].as_u64()), (StatusCode::OK, Some(0)));
    }

    #[tokio::test]
    async fn volume_is_clamped_and_needs_a_level() {
        let (router, app) = app(vec![player("a", Playing)]);
        assert_eq!(call(&router, "POST", "/v1/control/volume?level=0.4").await.0, StatusCode::NO_CONTENT);
        assert_eq!(call(&router, "POST", "/v1/control/volume?level=9").await.0, StatusCode::NO_CONTENT);
        assert_eq!(call(&router, "POST", "/v1/control/volume").await.0, StatusCode::BAD_REQUEST);
        assert_eq!(call(&router, "POST", "/v1/control/volume?level=loud").await.0, StatusCode::BAD_REQUEST);
        let sent: Vec<_> =
            app.hub.backend_for_test().commands.lock().unwrap().iter().map(|(_, c)| *c).collect();
        assert_eq!(sent, [Command::SetVolume(0.4), Command::SetVolume(1.0)]);
    }

    /// An image request, as Discord makes it: no plugin header.
    async fn art_request(
        router: &Router,
        host: &str,
        origin: Option<&str>,
        query: &str,
    ) -> (StatusCode, Vec<u8>, Option<String>) {
        let mut request = Request::builder().uri(format!("/v1/art?{query}")).header("host", host);
        if let Some(origin) = origin {
            request = request.header("origin", origin);
        }
        let response = router.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        let status = response.status();
        let content_type = response.headers().get("content-type").map(|v| v.to_str().unwrap().to_owned());
        (status, response.into_body().collect().await.unwrap().to_bytes().to_vec(), content_type)
    }

    #[tokio::test]
    async fn art_is_served_to_an_image_loader_but_only_as_a_picture() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("cover.png");
        std::fs::write(&png, [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).unwrap();
        let text = dir.path().join("notes.txt");
        std::fs::write(&text, "private").unwrap();

        let mut with_art = player("a", Playing);
        with_art.track.as_mut().unwrap().art_url = Some(format!("file://{}", png.display()));
        let mut sneaky = player("b", Playing);
        sneaky.track.as_mut().unwrap().art_url = Some(format!("file://{}", text.display()));
        let (router, _) = app(vec![with_art, sneaky, player("c", Playing)]);

        let (status, body, content_type) = art_request(&router, "127.0.0.1:7843", None, "player=a").await;
        assert_eq!((status, content_type.as_deref(), body.len()), (StatusCode::OK, Some("image/png"), 10));
        assert_eq!(
            art_request(&router, "127.0.0.1:7843", None, "player=b").await.0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            art_request(&router, "127.0.0.1:7843", None, "player=c").await.0,
            StatusCode::NOT_FOUND,
            "no art"
        );
        assert_eq!(
            art_request(&router, "127.0.0.1:7843", None, "player=gone").await.0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn art_still_refuses_foreign_hosts_and_cross_origin_loads() {
        let (router, _) = app(vec![player("a", Playing)]);
        assert_eq!(art_request(&router, "evil.example", None, "player=a").await.0, StatusCode::FORBIDDEN);
        assert_eq!(
            art_request(&router, "127.0.0.1:7843", Some("https://evil.example"), "player=a").await.0,
            StatusCode::FORBIDDEN
        );
        // Only art skips the header; everything else still needs it.
        let request = Request::builder().uri("/v1/state").header("host", "127.0.0.1:7843");
        assert_eq!(send(&router, request).await.0, StatusCode::FORBIDDEN);
    }
}
