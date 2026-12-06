// @description Media controls and synced lyrics above your account, for any player on Linux
// @version 0.2.0
// @author daotheone
// @platform linux
// @min-sunbird 2026.12.03.0301
// @permissions http
"use strict";
(() => {
  // src/logic.ts
  var PANEL_CHARS = 30;
  function clock(ms) {
    const total = Math.max(0, Math.floor(ms / 1e3));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total % 3600 / 60);
    const seconds = String(total % 60).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
  }
  function positionNow(player2, receivedAt, now) {
    if (player2.status !== "playing") return player2.position_ms;
    const rate = player2.rate > 0 ? player2.rate : 1;
    const at = player2.position_ms + Math.max(0, now - receivedAt) * rate;
    const length = player2.track?.length_ms;
    return length ? Math.min(length, at) : at;
  }
  var glyphs = (text) => [...text];
  function overflows(text, width = PANEL_CHARS) {
    return glyphs(text).length > width;
  }
  function ticker(text, step2, width = PANEL_CHARS, hold = 13, gap = 5) {
    if (!overflows(text, width)) return text;
    const ring = [...glyphs(text), ..." ".repeat(gap)];
    const at = Math.max(0, step2 % (ring.length + hold) - hold);
    return [...ring, ...ring].slice(at, at + width).join("");
  }
  function wrap(text, width = PANEL_CHARS) {
    const lines = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      if (line && glyphs(line).length + 1 + glyphs(word).length > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
      while (glyphs(line).length > width) {
        lines.push(glyphs(line).slice(0, width).join(""));
        line = glyphs(line).slice(width).join("");
      }
    }
    if (line) lines.push(line);
    return lines.join("\n");
  }
  function lineAt(lines, at) {
    let low = 0;
    let high = lines.length;
    while (low < high) {
      const mid = low + high >> 1;
      if (lines[mid].t <= at) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  }
  var REST = "\u266A";
  function lyricLines(lines, at, delay, note) {
    const placeholder = note ? REST : "";
    if (!lines?.length) return { now: placeholder, next: "" };
    const index = lineAt(lines, at - delay);
    const show = (i) => {
      const text = lines[i]?.text;
      return text === void 0 ? "" : text === "" ? REST : text;
    };
    return { now: index < 0 ? placeholder : show(index), next: show(index + 1) };
  }
  function songKey(player2) {
    const track = player2.track;
    if (!track) return null;
    return [track.title, track.artists.join(","), track.album ?? "", track.length_ms ?? ""].join("\0");
  }
  function tag(text) {
    let hash = 5381;
    for (const ch of text) hash = (hash * 33 ^ ch.codePointAt(0)) >>> 0;
    return hash.toString(16);
  }
  function artUrl(port2, player2) {
    const key = songKey(player2);
    if (!player2.track?.art_url || key === null) return null;
    return `http://127.0.0.1:${port2}/v1/art?${query({ player: player2.id, v: tag(`${key}\0${player2.track.art_url}`) })}`;
  }
  function query(fields) {
    return Object.entries(fields).filter(([, value]) => value !== void 0 && value !== null && value !== "").map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join("&");
  }
  var idleAfterMs = (minutes) => (Number(minutes) || 0) * 6e4;
  function showAppName(mode, playersOpen) {
    return mode === "always" || mode === "auto" && playersOpen > 1;
  }
  var SEEK_STEP_MS = 1e4;
  var VOLUME_STEP = 0.1;
  function seekTarget(at, length, delta) {
    const target = Math.max(0, at + delta);
    return length ? Math.min(target, Math.max(0, length - 1e3)) : target;
  }
  function volumeTarget(current2, delta) {
    return Math.round(Math.min(1, Math.max(0, current2 + delta)) * 100) / 100;
  }
  function allLyrics(lines) {
    return lines.map((line) => line.text || "\u266A").join("\n");
  }

  // src/read.ts
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var STATUSES = ["playing", "paused", "stopped"];
  var LOOPS = ["none", "track", "playlist"];
  function fail(what) {
    throw new Error(`the daemon sent ${what} this plugin can't read`);
  }
  function str(value, what) {
    return typeof value === "string" ? value : fail(what);
  }
  function num(value, what) {
    return typeof value === "number" && Number.isFinite(value) ? value : fail(what);
  }
  function bool(value, what) {
    return typeof value === "boolean" ? value : fail(what);
  }
  function maybe(value, read) {
    return value === null || value === void 0 ? null : read(value);
  }
  function readTrack(value) {
    if (!isObject(value)) fail("a track");
    const artists = Array.isArray(value.artists) ? value.artists : fail("a track's artists");
    return {
      title: str(value.title, "a track title"),
      artists: artists.map((a) => str(a, "an artist")),
      album: maybe(value.album, (v) => str(v, "an album")),
      length_ms: maybe(value.length_ms, (v) => num(v, "a track length")),
      art_url: maybe(value.art_url, (v) => str(v, "artwork"))
    };
  }
  function readPlayer(value) {
    if (!isObject(value)) fail("a player");
    const status = STATUSES.includes(value.status) ? value.status : fail("a playback status");
    return {
      id: str(value.id, "a player id"),
      identity: str(value.identity, "a player name"),
      status,
      rate: num(value.rate, "a playback rate"),
      track: maybe(value.track, readTrack),
      position_ms: num(value.position_ms, "a position"),
      shuffle: maybe(value.shuffle, (v) => bool(v, "a shuffle state")),
      volume: maybe(value.volume, (v) => num(v, "a volume")),
      loop_mode: maybe(value.loop_mode, (v) => LOOPS.includes(v) ? v : fail("a loop mode")),
      can_next: bool(value.can_next, "a capability"),
      can_previous: bool(value.can_previous, "a capability"),
      can_seek: bool(value.can_seek, "a capability")
    };
  }
  function readSummary(value) {
    if (!isObject(value)) fail("a player summary");
    return {
      id: str(value.id, "a player id"),
      identity: str(value.identity, "a player name"),
      status: STATUSES.includes(value.status) ? value.status : fail("a playback status"),
      active: bool(value.active, "a player flag")
    };
  }
  function readView(value) {
    if (!isObject(value)) fail("a state that isn't an object");
    const players = Array.isArray(value.players) ? value.players : fail("a player list");
    return {
      rev: num(value.rev, "a revision"),
      pinned: maybe(value.pinned, (v) => str(v, "a pin")),
      active: maybe(value.active, readPlayer),
      players: players.map(readSummary)
    };
  }
  function readLyrics(value) {
    if (!isObject(value)) fail("lyrics that aren't an object");
    return maybe(value.lines, (lines) => {
      if (!Array.isArray(lines)) fail("lyrics that aren't a list");
      return lines.map((line) => {
        if (!isObject(line)) fail("a lyric line");
        return { t: num(line.t, "a lyric time"), text: str(line.text, "a lyric") };
      });
    });
  }
  function readError(value) {
    return isObject(value) && typeof value.error === "string" ? value.error : void 0;
  }

  // src/api.ts
  var API_VERSION = 1;
  var DaemonError = class extends Error {
  };
  function daemon(port2) {
    const base = () => `http://127.0.0.1:${port2()}`;
    async function call(method, path, params = {}) {
      const text = query(params);
      try {
        return await phoenix.fetch(`${base()}${path}${text ? `?${text}` : ""}`, {
          method,
          // The daemon refuses requests without this, which a web page can't add.
          headers: { "x-nowplaying": "1" }
        });
      } catch (err) {
        phoenix.log.info("now-playing: daemon unreachable:", err);
        throw new DaemonError(`Can't reach nowplayingd on port ${port2()}. Is it running? (run \`nowplayingd install\`)`);
      }
    }
    async function ok(response) {
      if (response.ok) return response;
      let detail;
      try {
        detail = readError(response.json());
      } catch {
      }
      throw new DaemonError(detail ?? `nowplayingd said ${response.status}.`);
    }
    const withRules = (rules2) => ({ ignore: rules2.ignore, prefer: rules2.prefer });
    return {
      async hello() {
        const body = (await ok(await call("GET", "/v1/hello"))).json();
        return { api: Number(body.api), version: String(body.version) };
      },
      // The active player, answered at once when `rev` is stale, else after the
      // daemon sees a change or `waitMs` passes.
      async state(rev2, waitMs, rules2) {
        const res = await ok(await call("GET", "/v1/state", { rev: rev2, wait_ms: waitMs, ...withRules(rules2) }));
        return readView(res.json());
      },
      async control(action, options, rules2) {
        await ok(await call("POST", `/v1/control/${action}`, { ...options, ...withRules(rules2) }));
      },
      // Pins the next player, or one by id; "" unpins.
      async select(choice, rules2) {
        const res = await ok(await call("POST", "/v1/select", { ...choice, ...withRules(rules2) }));
        return readView(res.json());
      },
      async lyrics(track) {
        const res = await ok(
          await call("GET", "/v1/lyrics", {
            title: track.title,
            artist: track.artists[0],
            album: track.album,
            length_ms: track.length_ms
          })
        );
        return readLyrics(res.json());
      },
      async purge() {
        const body = (await ok(await call("POST", "/v1/lyrics/purge"))).json();
        return Number(body.purged) || 0;
      }
    };
  }

  // src/panel.ts
  var svg = (path) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
  var ICONS = {
    shuffle: svg(
      "M10.59 9.17 5.41 4 4 5.41l5.17 5.17zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04z"
    ),
    previous: svg("M6 6h2v12H6zm3.5 6 8.5 6V6z"),
    play: svg("M8 5v14l11-7z"),
    pause: svg("M6 19h4V5H6zm8-14v14h4V5z"),
    next: svg("M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"),
    repeat: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"),
    repeatOne: svg("M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2zm-4-2V9h-1l-2 1v1h1.5v4z"),
    switch: svg("M6.99 11 3 15l3.99 4v-3H14v-2H6.99zM21 9l-3.99-4v3H10v2h7.01v3z"),
    back: svg("M11 18V6l-8.5 6zm.5-6 8.5 6V6z"),
    forward: svg("M4 18l8.5-6L4 6zm9-12v12l8.5-6z"),
    volumeDown: svg("M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9z"),
    volumeUp: svg("M3 9v6h4l5 5V4L7 9zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"),
    // The account-row button, while the panels show and while they're hidden.
    music: svg("M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"),
    musicOff: svg("M4.27 3 3 4.27l9 9v.28c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4v-1.73L19.73 21 21 19.73 4.27 3zM14 7h4V3h-6v5.18l2 2z")
  };
  function subtitleFor(player2, showApp = true) {
    const track = player2.track;
    const parts = [];
    if (track?.artists.length) parts.push(`by ${track.artists.join(", ")}`);
    if (track?.album) parts.push(`on ${track.album}`);
    if (showApp || parts.length === 0) parts.push(`in ${player2.identity}`);
    return parts.join(" \xB7 ");
  }
  function playerPanel({ player: player2, at, step: step2, switchable, showApp, extras, art, on }) {
    const track = player2.track;
    if (!track) return null;
    const subtitle = subtitleFor(player2, showApp);
    const buttons = [];
    if (player2.shuffle !== null) {
      buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: player2.shuffle, onPress: on.shuffle });
    }
    if (player2.can_previous || player2.can_seek) {
      buttons.push({ label: "Previous", icon: ICONS.previous, onPress: on.previous });
    }
    const seek = extras.seek && player2.can_seek;
    if (seek) buttons.push({ label: "Back 10 seconds", icon: ICONS.back, onPress: on.seekBack });
    buttons.push({
      label: player2.status === "playing" ? "Pause" : "Play",
      icon: player2.status === "playing" ? ICONS.pause : ICONS.play,
      onPress: on.toggle
    });
    if (seek) buttons.push({ label: "Forward 10 seconds", icon: ICONS.forward, onPress: on.seekForward });
    if (player2.can_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: on.next });
    if (player2.loop_mode !== null) {
      buttons.push({
        label: "Repeat",
        icon: player2.loop_mode === "track" ? ICONS.repeatOne : ICONS.repeat,
        active: player2.loop_mode !== "none",
        onPress: on.repeat
      });
    }
    if (extras.volume && player2.volume !== null) {
      buttons.push({ label: "Volume down", icon: ICONS.volumeDown, onPress: on.volumeDown });
      buttons.push({ label: "Volume up", icon: ICONS.volumeUp, onPress: on.volumeUp });
    }
    if (switchable) buttons.push({ label: "Switch player", icon: ICONS.switch, onPress: on.switchPlayer });
    const length = track.length_ms;
    return {
      image: art ?? void 0,
      title: ticker(track.title, step2),
      subtitle: ticker(subtitle, step2),
      // A stream, or a player that doesn't say how long the song is, gets no bar.
      progress: length ? { value: Math.min(1, at / length), start: clock(at), end: clock(length) } : void 0,
      buttons
    };
  }
  function lyricsPanel(lines, at, delay, note) {
    const { now, next } = lyricLines(lines, at, delay, note);
    return { title: wrap(now) || " ", subtitle: wrap(next) };
  }
  function seen(panel) {
    if (!panel) return "";
    return JSON.stringify([
      panel.image,
      panel.title,
      panel.subtitle,
      panel.progress && [panel.progress.start, panel.progress.end],
      panel.buttons?.map((b) => [b.label, b.icon, b.active])
    ]);
  }

  // src/profile.ts
  function elsewhere() {
    return [{ type: "text", text: "This tab shows what you're playing, on your own profile." }];
  }
  function nowPlayingBlocks({ player: player2, lyrics: lyrics2, lyricsEnabled, on }) {
    const track = player2?.track;
    if (!player2 || !track) return [{ type: "text", text: "Nothing is playing." }];
    const playing = player2.status === "playing";
    const by = track.artists.length ? `by ${track.artists.join(", ")}` : "";
    const blocks = [
      {
        type: "entry",
        title: track.title,
        subtitle: [by, track.album ? `on ${track.album}` : ""].filter(Boolean).join(" \xB7 ") || void 0,
        text: `${playing ? "Playing" : player2.status === "paused" ? "Paused" : "Stopped"} in ${player2.identity}`
      },
      {
        type: "buttons",
        buttons: [
          { label: "\u23EE Previous", onPress: on.previous },
          { label: playing ? "\u23F8 Pause" : "\u25B6 Play", onPress: on.toggle },
          { label: "\u23ED Next", onPress: on.next }
        ]
      }
    ];
    if (lyrics2?.length) blocks.push({ type: "text", title: "Lyrics", text: allLyrics(lyrics2) });
    else if (!lyricsEnabled) {
      blocks.push({ type: "text", title: "Lyrics", text: "Turn on \u201CShow synced lyrics\u201D in this plugin's settings to see them here." });
    } else blocks.push({ type: "text", title: "Lyrics", text: "No synced lyrics for this song." });
    return blocks;
  }

  // src/index.ts
  var DEFAULT_PORT = 7843;
  var WAIT_MS = 8e3;
  var QUICK_RETRY_MS = 1500;
  var RETRY_MS = 15e3;
  var FAILURES_BEFORE_TELLING = 3;
  var LYRICS_RETRY_MS = 6e4;
  var FRAME_MS = 150;
  var DRAWS = phoenix.platform === "linux";
  var HIDDEN_KEY = "panelsHidden";
  var HIDDEN_TINT = 4294065987;
  var settings = phoenix.settings.define({
    daemonPort: {
      type: "number",
      title: "Daemon port",
      description: "The port nowplayingd listens on (its --port)",
      default: DEFAULT_PORT,
      onChange: () => reconnect()
    },
    showControls: {
      type: "switch",
      title: "Show media controls",
      description: "The player above your account",
      default: true,
      onChange: () => rebuild()
    },
    showArt: {
      type: "switch",
      title: "Show album art",
      description: "The cover beside the song, loaded from nowplayingd on this computer",
      default: true
    },
    showLyrics: {
      type: "switch",
      title: "Show synced lyrics",
      description: "The line being sung, under the player",
      default: false,
      onChange: () => rebuild()
    },
    lyricsPosition: {
      type: "select",
      title: "Position of the lyrics",
      options: [
        { value: "below", label: "Below the player" },
        { value: "above", label: "Above the player" }
      ],
      default: "below",
      onChange: () => rebuild()
    },
    noteWithoutLyrics: {
      type: "switch",
      title: "Music note without lyrics",
      description: "Show a \u266A when a song has no synced lyrics",
      default: true
    },
    lyricDelay: {
      type: "number",
      title: "Lyric delay",
      description: "Milliseconds to hold lyrics back (negative shows them earlier)",
      default: 0
    },
    showAppName: {
      type: "select",
      title: "Show the app's name",
      description: "Name the app playing, like \u201Cin Firefox\u201D",
      options: [
        { value: "auto", label: "When several players are open" },
        { value: "always", label: "Always" },
        { value: "never", label: "Never" }
      ],
      default: "auto"
    },
    extraButtons: {
      type: "multiselect",
      title: "Extra buttons",
      description: "More buttons on the player, for players that support them",
      options: [
        { value: "seek", label: "Back and forward 10 seconds" },
        { value: "volume", label: "Volume down and up" }
      ],
      default: []
    },
    trackToasts: {
      type: "switch",
      title: "Announce new songs",
      description: "A small notification when the song changes",
      default: false
    },
    accountButton: {
      type: "switch",
      title: "Hide button by your account",
      description: "A \u266A next to Mute that hides and shows the panels",
      default: true,
      onChange: () => placeButton()
    },
    profileTab: {
      type: "switch",
      title: "Now Playing tab on your profile",
      description: "The song, the controls and all the lyrics, on your own profile",
      default: true,
      onChange: () => rebuild()
    },
    previousRestarts: {
      type: "switch",
      title: "Previous restarts the song",
      description: "Pressing previous after 3 seconds starts the song over",
      default: true
    },
    idleTimeout: {
      type: "select",
      title: "Hide when idle",
      description: "Hide the panels once playback has been paused or stopped this long",
      options: [
        { value: "0", label: "Never" },
        { value: "1", label: "After 1 minute" },
        { value: "5", label: "After 5 minutes" },
        { value: "15", label: "After 15 minutes" },
        { value: "30", label: "After 30 minutes" }
      ],
      default: "5"
    },
    ignoreApps: {
      type: "text",
      title: "Ignore these apps",
      description: "Comma-separated names, like firefox, chromium. Their media is never shown.",
      default: "",
      onChange: () => reconnect()
    },
    preferApps: {
      type: "text",
      title: "Prefer these apps",
      description: "Comma-separated, best first, like spotify, mpv. Wins when several play at once.",
      default: "",
      onChange: () => reconnect()
    },
    purgeLyricsCache: {
      type: "button",
      title: "Purge the lyrics cache",
      onPress() {
        void (async () => {
          try {
            const count = await api.purge();
            lyrics = void 0;
            phoenix.ui.toast(`Forgot lyrics for ${count} ${count === 1 ? "song" : "songs"}`);
          } catch (err) {
            phoenix.ui.toast(describe(err));
          }
        })();
      }
    }
  });
  var port = () => Math.trunc(Number(settings.daemonPort)) || DEFAULT_PORT;
  var api = daemon(port);
  var rules = () => ({ ignore: settings.ignoreApps, prefer: settings.preferApps });
  function describe(err) {
    if (err instanceof DaemonError) return err.message;
    phoenix.log.error("now-playing:", err);
    return "Something went wrong, see the log.";
  }
  var snapshot = null;
  var rev = 0;
  var issued = 0;
  var applied = 0;
  var idleSince = null;
  function apply(view, mine, receivedAt) {
    if (mine < applied) return false;
    applied = mine;
    rev = view.rev;
    snapshot = { view, receivedAt };
    if (view.active?.status === "playing") idleSince = null;
    else idleSince ??= receivedAt;
    announce(view.active);
    refreshTab();
    void loadLyrics();
    return true;
  }
  function lost() {
    snapshot = null;
    idleSince ??= Date.now();
  }
  async function refresh(wait) {
    const mine = ++issued;
    const view = await api.state(wait === 0 ? 0 : rev, wait, rules());
    return apply(view, mine, Date.now());
  }
  function isIdle() {
    const limit = idleAfterMs(settings.idleTimeout);
    return limit > 0 && idleSince !== null && Date.now() - idleSince >= limit;
  }
  var lyrics;
  var lyricsTried;
  var lyricsLoading;
  async function loadLyrics() {
    const player2 = snapshot?.view.active;
    const key = player2 ? songKey(player2) : null;
    if (!DRAWS || !settings.showLyrics || !player2?.track || key === null) return;
    if (lyrics?.key === key || lyricsLoading === key) return;
    if (lyricsTried?.key === key && Date.now() - lyricsTried.at < LYRICS_RETRY_MS) return;
    lyricsLoading = key;
    try {
      lyrics = { key, lines: await api.lyrics(player2.track) };
      refreshTab();
    } catch (err) {
      phoenix.log.warn("now-playing: lyrics:", err);
      lyricsTried = { key, at: Date.now() };
    } finally {
      lyricsLoading = void 0;
    }
  }
  function act(run) {
    return () => {
      void (async () => {
        try {
          await run();
          await phoenix.sleep(120);
          await refresh(0);
        } catch (err) {
          phoenix.ui.toast(describe(err));
        }
      })();
    };
  }
  var current = () => snapshot?.view.active ?? null;
  var handlers = {
    toggle: act(() => api.control("play-pause", { player: current()?.id }, rules())),
    next: act(() => api.control("next", { player: current()?.id }, rules())),
    previous: act(() => {
      const player2 = current();
      const at = player2 && snapshot ? positionNow(player2, snapshot.receivedAt, Date.now()) : 0;
      return settings.previousRestarts && player2?.can_seek && at > 3e3 ? api.control("seek", { player: player2.id, position_ms: 0 }, rules()) : api.control("previous", { player: player2?.id }, rules());
    }),
    shuffle: act(() => api.control("shuffle", { player: current()?.id, state: !current()?.shuffle }, rules())),
    repeat: act(() => {
      const order = ["none", "playlist", "track"];
      const next = order[(order.indexOf(current()?.loop_mode ?? "none") + 1) % order.length];
      return api.control("loop", { player: current()?.id, state: next }, rules());
    }),
    switchPlayer: act(() => api.select({ next: true }, rules())),
    seekBack: act(() => skip(-SEEK_STEP_MS)),
    seekForward: act(() => skip(SEEK_STEP_MS)),
    volumeDown: act(() => nudge(-VOLUME_STEP)),
    volumeUp: act(() => nudge(VOLUME_STEP))
  };
  function skip(delta) {
    const player2 = current();
    if (!player2 || !snapshot) return Promise.resolve();
    const to = seekTarget(positionNow(player2, snapshot.receivedAt, Date.now()), player2.track?.length_ms ?? null, delta);
    return api.control("seek", { player: player2.id, position_ms: Math.round(to) }, rules());
  }
  function nudge(delta) {
    const player2 = current();
    if (!player2 || player2.volume === null) return Promise.resolve();
    return api.control("volume", { player: player2.id, level: volumeTarget(player2.volume, delta) }, rules());
  }
  var player;
  var lyricsHandle;
  var shownPlayer = "";
  var shownLyrics = "";
  var step = 0;
  var stepFor = null;
  var PANELS_VIEW = "user_panel_view::PanelView";
  var repaint = (() => {
    if (!DRAWS || !phoenix.ui.patchView) return void 0;
    try {
      return phoenix.ui.patchView(PANELS_VIEW, {});
    } catch (err) {
      phoenix.log.warn("now-playing: no X11 repaint:", err);
      return void 0;
    }
  })();
  function paint(handle, panel, last) {
    const now = seen(panel);
    if (!handle || now === (last === "p" ? shownPlayer : shownLyrics)) return;
    handle.update(panel);
    repaint?.update({});
    if (last === "p") shownPlayer = now;
    else shownLyrics = now;
  }
  function draw() {
    const view = snapshot?.view;
    const active = view?.active;
    const visible = DRAWS && snapshot && active?.track && !isIdle() && !hidden;
    if (!visible || !active || !snapshot) {
      paint(player, null, "p");
      paint(lyricsHandle, null, "l");
      return;
    }
    const at = positionNow(active, snapshot.receivedAt, Date.now());
    const key = songKey(active);
    if (key !== stepFor) {
      stepFor = key;
      step = 0;
    }
    paint(
      player,
      settings.showControls ? playerPanel({
        player: active,
        at,
        step,
        switchable: (view?.players.length ?? 0) > 1,
        showApp: showAppName(settings.showAppName, view?.players.length ?? 0),
        extras: { seek: settings.extraButtons.includes("seek"), volume: settings.extraButtons.includes("volume") },
        art: settings.showArt ? artUrl(port(), active) : null,
        on: handlers
      }) : null,
      "p"
    );
    const lines = lyrics?.key === key ? lyrics.lines : null;
    paint(
      lyricsHandle,
      settings.showLyrics ? lyricsPanel(lines, at, Number(settings.lyricDelay) || 0, settings.noteWithoutLyrics) : null,
      "l"
    );
  }
  function rebuild() {
    player?.();
    lyricsHandle?.();
    const add = (on) => on && DRAWS ? phoenix.ui.addUserPanel({ title: "" }) : void 0;
    if (settings.lyricsPosition === "above") {
      lyricsHandle = add(settings.showLyrics);
      player = add(settings.showControls);
    } else {
      player = add(settings.showControls);
      lyricsHandle = add(settings.showLyrics);
    }
    player?.update(null);
    lyricsHandle?.update(null);
    shownPlayer = "";
    shownLyrics = "";
    profile?.();
    profile = DRAWS && settings.profileTab ? addTab() : void 0;
    void loadLyrics();
    draw();
  }
  var hidden = phoenix.storage.get(HIDDEN_KEY) === true;
  var button;
  function buttonLook() {
    return hidden ? { icon: ICONS.musicOff, label: "Show now playing", tint: HIDDEN_TINT } : { icon: ICONS.music, label: "Hide now playing", tint: null };
  }
  function placeButton() {
    button?.();
    button = void 0;
    if (!DRAWS) return;
    if (!settings.accountButton) {
      if (hidden) {
        hidden = false;
        phoenix.storage.set(HIDDEN_KEY, false);
        draw();
      }
      return;
    }
    const look = buttonLook();
    button = phoenix.ui.addAccountButton({
      icon: look.icon,
      label: look.label,
      tint: look.tint ?? void 0,
      onPress() {
        hidden = !hidden;
        phoenix.storage.set(HIDDEN_KEY, hidden);
        button?.update(buttonLook());
        draw();
      }
    });
  }
  var profile;
  var tabShown = "";
  function tabKey() {
    const player2 = current();
    const key = player2 ? songKey(player2) : null;
    const ready = lyrics?.key === key && lyrics?.lines ? lyrics.lines.length : -1;
    return [key, player2?.status, player2?.identity, ready, settings.showLyrics].join("|");
  }
  function refreshTab(force = false) {
    const now = tabKey();
    if (!profile || !force && now === tabShown) return;
    tabShown = now;
    profile.update?.();
  }
  function addTab() {
    return phoenix.ui.addProfileTab({
      title: "Now Playing",
      render(ctx) {
        if (!ctx.userId || ctx.userId !== ctx.currentUserId) return elsewhere();
        const player2 = current();
        const key = player2 ? songKey(player2) : null;
        return nowPlayingBlocks({
          player: player2,
          lyrics: lyrics?.key === key ? lyrics.lines : null,
          lyricsEnabled: settings.showLyrics,
          on: { toggle: handlers.toggle, next: handlers.next, previous: handlers.previous }
        });
      }
    });
  }
  var announced;
  function announce(player2) {
    const key = player2?.status === "playing" ? songKey(player2) : null;
    if (announced === void 0) {
      announced = key;
      return;
    }
    if (key === null || key === announced) return;
    announced = key;
    const track = player2?.track;
    if (!settings.trackToasts || !track) return;
    phoenix.ui.notify({
      title: track.title,
      body: [track.artists.join(", "), track.album].filter(Boolean).join(" \xB7 ") || void 0,
      durationMs: 4e3
    });
  }
  var running = true;
  phoenix.onUnload(() => {
    running = false;
  });
  var reported;
  var checked = false;
  var failures = 0;
  function reconnect() {
    reported = void 0;
    rev = 0;
    void refresh(0).catch(() => {
    });
  }
  async function check() {
    const hello = await api.hello();
    if (hello.api !== API_VERSION) {
      throw new DaemonError(
        hello.api > API_VERSION ? "nowplayingd is newer than this plugin; update the plugin." : "nowplayingd is older than this plugin; run `nowplayingd install` again."
      );
    }
    checked = true;
  }
  async function watch() {
    if (!DRAWS) {
      phoenix.log.info("now-playing: MPRIS is Linux only, so nothing is drawn here");
      return;
    }
    while (running) {
      if (!settings.showControls && !settings.showLyrics) {
        await phoenix.sleep(1e3);
        continue;
      }
      try {
        if (!checked) await check();
        await refresh(WAIT_MS);
        reported = void 0;
        failures = 0;
      } catch (err) {
        checked = false;
        failures++;
        if (failures < FAILURES_BEFORE_TELLING) {
          await phoenix.sleep(QUICK_RETRY_MS);
          continue;
        }
        lost();
        const text = describe(err);
        if (text !== reported) {
          reported = text;
          phoenix.log.warn("now-playing:", text);
          phoenix.ui.toast(text);
        }
        await phoenix.sleep(RETRY_MS);
      }
    }
  }
  async function frames() {
    if (!DRAWS) return;
    let due = Date.now();
    while (running) {
      due += FRAME_MS;
      if (due < Date.now()) due = Date.now() + FRAME_MS;
      await phoenix.sleep(due - Date.now());
      const active = current();
      if (active?.track && settings.showControls && (overflows(active.track.title) || overflows(subtitleFor(active, showAppName(settings.showAppName, snapshot?.view.players.length ?? 0))))) {
        step++;
      }
      draw();
    }
  }
  rebuild();
  placeButton();
  void watch();
  void frames();
})();
