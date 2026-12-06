// Media controls and synced lyrics above your account, for whatever plays on this Linux desktop.
// nowplayingd does the operating-system work; this only asks it and draws the answer.

import { API_VERSION, DaemonError, daemon } from "./api.ts";
import {
  type AppNameMode,
  SEEK_STEP_MS,
  VOLUME_STEP,
  artUrl,
  idleAfterMs,
  overflows,
  positionNow,
  seekTarget,
  showAppName,
  songKey,
  volumeTarget,
} from "./logic.ts";
import { ICONS, lyricsPanel, playerPanel, seen, subtitleFor, type Handlers } from "./panel.ts";
import { elsewhere, nowPlayingBlocks } from "./profile.ts";
import type { Line, Player, View } from "./types.ts";

const DEFAULT_PORT = 7843;
// The daemon holds a state request open this long waiting for a change. The runtime's fetch gives up
// at 15 seconds, so stay well under.
const WAIT_MS = 8_000;
// A daemon that restarts is back within a second or two, so a failure retries quickly at first, and
// only a few in a row (a few seconds) clear the panels and say so.
const QUICK_RETRY_MS = 1_500;
const RETRY_MS = 15_000;
const FAILURES_BEFORE_TELLING = 3;
const LYRICS_RETRY_MS = 60_000;
// How often the panels are checked for something new to show; they're only sent when it changed.
const FRAME_MS = 150;
// Phoenix draws these on desktop; MPRIS is Linux's.
const DRAWS = phoenix.platform === "linux";
// Where "hide the panels" is kept, so it lasts across restarts.
const HIDDEN_KEY = "panelsHidden";
// The account-row button's tint while the panels are hidden, Discord's red as on a muted mic.
const HIDDEN_TINT = 0xfff23f43;

const settings = phoenix.settings.define({
  daemonPort: {
    type: "number",
    title: "Daemon port",
    description: "The port nowplayingd listens on (its --port)",
    default: DEFAULT_PORT,
    onChange: () => reconnect(),
  },
  showControls: {
    type: "switch",
    title: "Show media controls",
    description: "The player above your account",
    default: true,
    onChange: () => rebuild(),
  },
  showArt: {
    type: "switch",
    title: "Show album art",
    description: "The cover beside the song, loaded from nowplayingd on this computer",
    default: true,
  },
  showLyrics: {
    type: "switch",
    title: "Show synced lyrics",
    description: "The line being sung, under the player",
    default: false,
    onChange: () => rebuild(),
  },
  lyricsPosition: {
    type: "select",
    title: "Position of the lyrics",
    options: [
      { value: "below", label: "Below the player" },
      { value: "above", label: "Above the player" },
    ],
    default: "below",
    onChange: () => rebuild(),
  },
  noteWithoutLyrics: {
    type: "switch",
    title: "Music note without lyrics",
    description: "Show a ♪ when a song has no synced lyrics",
    default: true,
  },
  lyricDelay: {
    type: "number",
    title: "Lyric delay",
    description: "Milliseconds to hold lyrics back (negative shows them earlier)",
    default: 0,
  },
  showAppName: {
    type: "select",
    title: "Show the app's name",
    description: "Name the app playing, like “in Firefox”",
    options: [
      { value: "auto", label: "When several players are open" },
      { value: "always", label: "Always" },
      { value: "never", label: "Never" },
    ],
    default: "auto",
  },
  extraButtons: {
    type: "multiselect",
    title: "Extra buttons",
    description: "More buttons on the player, for players that support them",
    options: [
      { value: "seek", label: "Back and forward 10 seconds" },
      { value: "volume", label: "Volume down and up" },
    ],
    default: [],
  },
  trackToasts: {
    type: "switch",
    title: "Announce new songs",
    description: "A small notification when the song changes",
    default: false,
  },
  accountButton: {
    type: "switch",
    title: "Hide button by your account",
    description: "A ♪ next to Mute that hides and shows the panels",
    default: true,
    onChange: () => placeButton(),
  },
  profileTab: {
    type: "switch",
    title: "Now Playing tab on your profile",
    description: "The song, the controls and all the lyrics, on your own profile",
    default: true,
    onChange: () => rebuild(),
  },
  previousRestarts: {
    type: "switch",
    title: "Previous restarts the song",
    description: "Pressing previous after 3 seconds starts the song over",
    default: true,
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
      { value: "30", label: "After 30 minutes" },
    ],
    default: "5",
  },
  ignoreApps: {
    type: "text",
    title: "Ignore these apps",
    description: "Comma-separated names, like firefox, chromium. Their media is never shown.",
    default: "",
    onChange: () => reconnect(),
  },
  preferApps: {
    type: "text",
    title: "Prefer these apps",
    description: "Comma-separated, best first, like spotify, mpv. Wins when several play at once.",
    default: "",
    onChange: () => reconnect(),
  },
  purgeLyricsCache: {
    type: "button",
    title: "Purge the lyrics cache",
    onPress() {
      void (async () => {
        try {
          const count = await api.purge();
          lyrics = undefined;
          phoenix.ui.toast(`Forgot lyrics for ${count} ${count === 1 ? "song" : "songs"}`);
        } catch (err) {
          phoenix.ui.toast(describe(err));
        }
      })();
    },
  },
});

const port = () => Math.trunc(Number(settings.daemonPort)) || DEFAULT_PORT;
const api = daemon(port);
const rules = () => ({ ignore: settings.ignoreApps, prefer: settings.preferApps });

function describe(err: unknown): string {
  if (err instanceof DaemonError) return err.message;
  phoenix.log.error("now-playing:", err);
  return "Something went wrong, see the log.";
}

// What the daemon last said, and when.

let snapshot: { view: View; receivedAt: number } | null = null;
let rev = 0;
// Answers can arrive out of order (a poll and the refresh after a button press), so only
// the newest request started may publish.
let issued = 0;
let applied = 0;
// When playback last stopped, or null while something plays.
let idleSince: number | null = null;

function apply(view: View, mine: number, receivedAt: number): boolean {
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

async function refresh(wait: number): Promise<boolean> {
  const mine = ++issued;
  const view = await api.state(wait === 0 ? 0 : rev, wait, rules());
  return apply(view, mine, Date.now());
}

function isIdle(): boolean {
  const limit = idleAfterMs(settings.idleTimeout);
  return limit > 0 && idleSince !== null && Date.now() - idleSince >= limit;
}

// Lyrics, loaded once per song.

let lyrics: { key: string; lines: Line[] | null } | undefined;
let lyricsTried: { key: string; at: number } | undefined;
let lyricsLoading: string | undefined;

async function loadLyrics() {
  const player = snapshot?.view.active;
  const key = player ? songKey(player) : null;
  if (!DRAWS || !settings.showLyrics || !player?.track || key === null) return;
  if (lyrics?.key === key || lyricsLoading === key) return;
  if (lyricsTried?.key === key && Date.now() - lyricsTried.at < LYRICS_RETRY_MS) return;
  lyricsLoading = key;
  try {
    lyrics = { key, lines: await api.lyrics(player.track) };
    refreshTab();
  } catch (err) {
    phoenix.log.warn("now-playing: lyrics:", err);
    lyricsTried = { key, at: Date.now() };
  } finally {
    lyricsLoading = undefined;
  }
}

// Buttons.

function act(run: () => Promise<unknown>) {
  return () => {
    void (async () => {
      try {
        await run();
        // Players report the new state a moment after they act; the daemon hears it too.
        await phoenix.sleep(120);
        await refresh(0);
      } catch (err) {
        phoenix.ui.toast(describe(err));
      }
    })();
  };
}

const current = (): Player | null => snapshot?.view.active ?? null;

const handlers: Handlers = {
  toggle: act(() => api.control("play-pause", { player: current()?.id }, rules())),
  next: act(() => api.control("next", { player: current()?.id }, rules())),
  previous: act(() => {
    const player = current();
    const at = player && snapshot ? positionNow(player, snapshot.receivedAt, Date.now()) : 0;
    return settings.previousRestarts && player?.can_seek && at > 3000
      ? api.control("seek", { player: player.id, position_ms: 0 }, rules())
      : api.control("previous", { player: player?.id }, rules());
  }),
  shuffle: act(() => api.control("shuffle", { player: current()?.id, state: !current()?.shuffle }, rules())),
  repeat: act(() => {
    const order = ["none", "playlist", "track"] as const;
    const next = order[(order.indexOf(current()?.loop_mode ?? "none") + 1) % order.length];
    return api.control("loop", { player: current()?.id, state: next }, rules());
  }),
  switchPlayer: act(() => api.select({ next: true }, rules())),
  seekBack: act(() => skip(-SEEK_STEP_MS)),
  seekForward: act(() => skip(SEEK_STEP_MS)),
  volumeDown: act(() => nudge(-VOLUME_STEP)),
  volumeUp: act(() => nudge(VOLUME_STEP)),
};

function skip(delta: number) {
  const player = current();
  if (!player || !snapshot) return Promise.resolve();
  const to = seekTarget(positionNow(player, snapshot.receivedAt, Date.now()), player.track?.length_ms ?? null, delta);
  return api.control("seek", { player: player.id, position_ms: Math.round(to) }, rules());
}

function nudge(delta: number) {
  const player = current();
  if (!player || player.volume === null) return Promise.resolve();
  return api.control("volume", { player: player.id, level: volumeTarget(player.volume, delta) }, rules());
}

// Drawing.

let player: Phoenix.UserPanelHandle | undefined;
let lyricsHandle: Phoenix.UserPanelHandle | undefined;
let shownPlayer = "";
let shownLyrics = "";
let step = 0;
let stepFor: string | null = null;

// Sunbird shows a panel update by forcing Discord to repaint, which on Linux only works under
// Wayland. Under X11 the update waits for something else to repaint, while each update hands the
// buttons new ids, so the stale buttons on screen press nothing. Telling the view that holds the
// panels that it changed (an empty patch, updated) repaints it through GPUI's own event loop, which
// X11 has too.
const PANELS_VIEW = "user_panel_view::PanelView";
const repaint: Phoenix.ViewPatchHandle | undefined = (() => {
  if (!DRAWS || !phoenix.ui.patchView) return undefined;
  try {
    return phoenix.ui.patchView(PANELS_VIEW, {});
  } catch (err) {
    phoenix.log.warn("now-playing: no X11 repaint:", err);
    return undefined;
  }
})();

function paint(handle: Phoenix.UserPanelHandle | undefined, panel: Phoenix.UserPanel | null, last: "p" | "l") {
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
    settings.showControls
      ? playerPanel({
          player: active,
          at,
          step,
          switchable: (view?.players.length ?? 0) > 1,
          showApp: showAppName(settings.showAppName as AppNameMode, view?.players.length ?? 0),
          extras: { seek: settings.extraButtons.includes("seek"), volume: settings.extraButtons.includes("volume") },
          art: settings.showArt ? artUrl(port(), active) : null,
          on: handlers,
        })
      : null,
    "p",
  );
  const lines = lyrics?.key === key ? lyrics.lines : null;
  paint(
    lyricsHandle,
    settings.showLyrics
      ? lyricsPanel(lines, at, Number(settings.lyricDelay) || 0, settings.noteWithoutLyrics)
      : null,
    "l",
  );
}

// Panels draw in the order they were added, so the lyrics go before or after the player.
function rebuild() {
  player?.();
  lyricsHandle?.();
  const add = (on: boolean) => (on && DRAWS ? phoenix.ui.addUserPanel({ title: "" }) : undefined);
  if (settings.lyricsPosition === "above") {
    lyricsHandle = add(settings.showLyrics);
    player = add(settings.showControls);
  } else {
    player = add(settings.showControls);
    lyricsHandle = add(settings.showLyrics);
  }
  // Each stays hidden until there's something to show.
  player?.update(null);
  lyricsHandle?.update(null);
  shownPlayer = "";
  shownLyrics = "";
  profile?.();
  profile = DRAWS && settings.profileTab ? addTab() : undefined;
  void loadLyrics();
  draw();
}

// The button by your account that hides and shows the panels. The profile tab and the
// notifications stay; this is for getting the panels out of the way.

let hidden = phoenix.storage.get<boolean>(HIDDEN_KEY) === true;
let button: Phoenix.ButtonRemover | undefined;

function buttonLook(): Phoenix.ButtonPatch {
  return hidden
    ? { icon: ICONS.musicOff, label: "Show now playing", tint: HIDDEN_TINT }
    : { icon: ICONS.music, label: "Hide now playing", tint: null };
}

function placeButton() {
  button?.();
  button = undefined;
  if (!DRAWS) return;
  if (!settings.accountButton) {
    // Without the button there'd be no way to bring hidden panels back.
    if (hidden) {
      hidden = false;
      phoenix.storage.set(HIDDEN_KEY, false);
      draw();
    }
    return;
  }
  const look = buttonLook();
  button = phoenix.ui.addAccountButton({
    icon: look.icon!,
    label: look.label!,
    tint: look.tint ?? undefined,
    onPress() {
      hidden = !hidden;
      phoenix.storage.set(HIDDEN_KEY, hidden);
      button?.update(buttonLook());
      draw();
    },
  });
}

// The profile tab, and what makes it draw again.

let profile: Phoenix.Remover | undefined;
let tabShown = "";
// What the tab last drew, so it only redraws when it would look different.
function tabKey(): string {
  const player = current();
  const key = player ? songKey(player) : null;
  const ready = lyrics?.key === key && lyrics?.lines ? lyrics.lines.length : -1;
  return [key, player?.status, player?.identity, ready, settings.showLyrics].join("|");
}

function refreshTab(force = false) {
  const now = tabKey();
  if (!profile || (!force && now === tabShown)) return;
  tabShown = now;
  profile.update?.();
}

function addTab(): Phoenix.Remover {
  return phoenix.ui.addProfileTab({
    title: "Now Playing",
    render(ctx) {
      // Only your own profile says what you're playing.
      if (!ctx.userId || ctx.userId !== ctx.currentUserId) return elsewhere();
      const player = current();
      const key = player ? songKey(player) : null;
      return nowPlayingBlocks({
        player,
        lyrics: lyrics?.key === key ? lyrics.lines : null,
        lyricsEnabled: settings.showLyrics,
        on: { toggle: handlers.toggle, next: handlers.next, previous: handlers.previous },
      });
    },
  });
}

// A notification when the song changes, but not for the first song seen or for a pause.
let announced: string | null | undefined;

function announce(player: Player | null) {
  const key = player?.status === "playing" ? songKey(player) : null;
  if (announced === undefined) {
    announced = key;
    return;
  }
  if (key === null || key === announced) return;
  announced = key;
  const track = player?.track;
  if (!settings.trackToasts || !track) return;
  phoenix.ui.notify({
    title: track.title,
    body: [track.artists.join(", "), track.album].filter(Boolean).join(" · ") || undefined,
    durationMs: 4000,
  });
}

// Two loops: one waits on the daemon, the other keeps the panels current in between.

let running = true;
phoenix.onUnload(() => {
  running = false;
});

// What the last failure was, so a lasting problem is reported once.
let reported: string | undefined;
let checked = false;
// Failed attempts in a row.
let failures = 0;

function reconnect() {
  reported = undefined;
  rev = 0;
  void refresh(0).catch(() => {});
}

async function check() {
  const hello = await api.hello();
  if (hello.api !== API_VERSION) {
    throw new DaemonError(
      hello.api > API_VERSION
        ? "nowplayingd is newer than this plugin; update the plugin."
        : "nowplayingd is older than this plugin; run `nowplayingd install` again.",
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
      await phoenix.sleep(1000);
      continue;
    }
    try {
      if (!checked) await check();
      await refresh(WAIT_MS);
      reported = undefined;
      failures = 0;
    } catch (err) {
      checked = false;
      failures++;
      // A short outage keeps the last panel on screen rather than flickering it away.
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
  // Frames keep to a fixed beat, so a late wake-up doesn't push the rest back.
  let due = Date.now();
  while (running) {
    due += FRAME_MS;
    // After a long stall (a suspended machine), start the beat over rather than catch up.
    if (due < Date.now()) due = Date.now() + FRAME_MS;
    await phoenix.sleep(due - Date.now());
    const active = current();
    if (active?.track && settings.showControls && (overflows(active.track.title) || overflows(subtitleFor(active, showAppName(settings.showAppName as AppNameMode, snapshot?.view.players.length ?? 0))))) {
      step++;
    }
    draw();
  }
}

rebuild();
placeButton();
void watch();
void frames();
