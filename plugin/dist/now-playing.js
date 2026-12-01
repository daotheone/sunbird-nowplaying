// @description Media controls and synced lyrics above your account, for any player on Linux
// @version 0.1.0
// @author daotheone
// @min-sunbird 2026.11.29.2238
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
  function query(fields) {
    return Object.entries(fields).filter(([, value]) => value !== void 0 && value !== null && value !== "").map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join("&");
  }
  var idleAfterMs = (minutes) => (Number(minutes) || 0) * 6e4;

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
  function daemon(port) {
    const base = () => `http://127.0.0.1:${port()}`;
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
        throw new DaemonError(`Can't reach nowplayingd on port ${port()}. Is it running? (run \`nowplayingd install\`)`);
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
    switch: svg("M6.99 11 3 15l3.99 4v-3H14v-2H6.99zM21 9l-3.99-4v3H10v2h7.01v3z")
  };
  function subtitleFor(player2) {
    const track = player2.track;
    const parts = [];
    if (track?.artists.length) parts.push(`by ${track.artists.join(", ")}`);
    if (track?.album) parts.push(`on ${track.album}`);
    parts.push(`in ${player2.identity}`);
    return parts.join(" \xB7 ");
  }
  function playerPanel({ player: player2, at, step: step2, switchable, on }) {
    const track = player2.track;
    if (!track) return null;
    const subtitle = subtitleFor(player2);
    const buttons = [];
    if (player2.shuffle !== null) {
      buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: player2.shuffle, onPress: on.shuffle });
    }
    if (player2.can_previous || player2.can_seek) {
      buttons.push({ label: "Previous", icon: ICONS.previous, onPress: on.previous });
    }
    buttons.push({
      label: player2.status === "playing" ? "Pause" : "Play",
      icon: player2.status === "playing" ? ICONS.pause : ICONS.play,
      onPress: on.toggle
    });
    if (player2.can_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: on.next });
    if (player2.loop_mode !== null) {
      buttons.push({
        label: "Repeat",
        icon: player2.loop_mode === "track" ? ICONS.repeatOne : ICONS.repeat,
        active: player2.loop_mode !== "none",
        onPress: on.repeat
      });
    }
    if (switchable) buttons.push({ label: "Switch player", icon: ICONS.switch, onPress: on.switchPlayer });
    const length = track.length_ms;
    return {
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
      panel.title,
      panel.subtitle,
      panel.progress && [panel.progress.start, panel.progress.end],
      panel.buttons?.map((b) => [b.label, b.icon, b.active])
    ]);
  }

  // src/index.ts
  var DEFAULT_PORT = 7843;
  var WAIT_MS = 8e3;
  var RETRY_MS = 15e3;
  var LYRICS_RETRY_MS = 6e4;
  var FRAME_MS = 150;
  var DRAWS = phoenix.platform === "linux";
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
  var api = daemon(() => Math.trunc(Number(settings.daemonPort)) || DEFAULT_PORT);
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
    switchPlayer: act(() => api.select({ next: true }, rules()))
  };
  var player;
  var lyricsHandle;
  var shownPlayer = "";
  var shownLyrics = "";
  var step = 0;
  var stepFor = null;
  function paint(handle, panel, last) {
    const now = seen(panel);
    if (!handle || now === (last === "p" ? shownPlayer : shownLyrics)) return;
    handle.update(panel);
    if (last === "p") shownPlayer = now;
    else shownLyrics = now;
  }
  function draw() {
    const view = snapshot?.view;
    const active = view?.active;
    const visible = DRAWS && snapshot && active?.track && !isIdle();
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
      settings.showControls ? playerPanel({ player: active, at, step, switchable: (view?.players.length ?? 0) > 1, on: handlers }) : null,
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
    void loadLyrics();
    draw();
  }
  var running = true;
  phoenix.onUnload(() => {
    running = false;
  });
  var reported;
  var checked = false;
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
      } catch (err) {
        checked = false;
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
      if (active?.track && settings.showControls && (overflows(active.track.title) || overflows(subtitleFor(active)))) {
        step++;
      }
      draw();
    }
  }
  rebuild();
  void watch();
  void frames();
})();
