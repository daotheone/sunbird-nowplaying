// What goes in the two panels above your account.

import { clock, lyricLines, ticker, wrap } from "./logic.ts";
import type { Line, Player } from "./types.ts";

// Material Design Icons, Apache-2.0 (https://github.com/google/material-design-icons).
const svg = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${path}"/></svg>`;
export const ICONS = {
  shuffle: svg(
    "M10.59 9.17 5.41 4 4 5.41l5.17 5.17zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04z",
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
  musicOff: svg("M4.27 3 3 4.27l9 9v.28c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4v-1.73L19.73 21 21 19.73 4.27 3zM14 7h4V3h-6v5.18l2 2z"),
};

export interface Handlers {
  toggle(): void;
  next(): void;
  previous(): void;
  shuffle(): void;
  repeat(): void;
  switchPlayer(): void;
  seekBack(): void;
  seekForward(): void;
  volumeDown(): void;
  volumeUp(): void;
}

// Buttons beyond the usual five, which the user opts into.
export interface Extras {
  seek: boolean;
  volume: boolean;
}

export interface PlayerPanelInput {
  player: Player;
  at: number;
  // Advances while the title scrolls.
  step: number;
  // More than one player is open.
  switchable: boolean;
  // Name the app in the subtitle.
  showApp: boolean;
  extras: Extras;
  // Where the cover can be loaded from, or null to draw none.
  art: string | null;
  on: Handlers;
}

export function subtitleFor(player: Player, showApp = true): string {
  const track = player.track;
  const parts: string[] = [];
  if (track?.artists.length) parts.push(`by ${track.artists.join(", ")}`);
  if (track?.album) parts.push(`on ${track.album}`);
  // Which app plays, since it may be a browser tab rather than a music player.
  if (showApp || parts.length === 0) parts.push(`in ${player.identity}`);
  return parts.join(" · ");
}

export function playerPanel({ player, at, step, switchable, showApp, extras, art, on }: PlayerPanelInput): Phoenix.UserPanel | null {
  const track = player.track;
  if (!track) return null;
  const subtitle = subtitleFor(player, showApp);
  // Only the buttons this player has.
  const buttons: Phoenix.UserPanelButton[] = [];
  if (player.shuffle !== null) {
    buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: player.shuffle, onPress: on.shuffle });
  }
  if (player.can_previous || player.can_seek) {
    buttons.push({ label: "Previous", icon: ICONS.previous, onPress: on.previous });
  }
  const seek = extras.seek && player.can_seek;
  if (seek) buttons.push({ label: "Back 10 seconds", icon: ICONS.back, onPress: on.seekBack });
  buttons.push({
    label: player.status === "playing" ? "Pause" : "Play",
    icon: player.status === "playing" ? ICONS.pause : ICONS.play,
    onPress: on.toggle,
  });
  if (seek) buttons.push({ label: "Forward 10 seconds", icon: ICONS.forward, onPress: on.seekForward });
  if (player.can_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: on.next });
  if (player.loop_mode !== null) {
    buttons.push({
      label: "Repeat",
      icon: player.loop_mode === "track" ? ICONS.repeatOne : ICONS.repeat,
      active: player.loop_mode !== "none",
      onPress: on.repeat,
    });
  }
  if (extras.volume && player.volume !== null) {
    buttons.push({ label: "Volume down", icon: ICONS.volumeDown, onPress: on.volumeDown });
    buttons.push({ label: "Volume up", icon: ICONS.volumeUp, onPress: on.volumeUp });
  }
  if (switchable) buttons.push({ label: "Switch player", icon: ICONS.switch, onPress: on.switchPlayer });

  const length = track.length_ms;
  return {
    image: art ?? undefined,
    title: ticker(track.title, step),
    subtitle: ticker(subtitle, step),
    // A stream, or a player that doesn't say how long the song is, gets no bar.
    progress: length ? { value: Math.min(1, at / length), start: clock(at), end: clock(length) } : undefined,
    buttons,
  };
}

export function lyricsPanel(
  lines: readonly Line[] | null,
  at: number,
  delay: number,
  note: boolean,
): Phoenix.UserPanel {
  const { now, next } = lyricLines(lines, at, delay, note);
  // A panel needs a title to keep its place, even for an empty line.
  return { title: wrap(now) || " ", subtitle: wrap(next) };
}

// What the user can see of a panel, so unchanged ones aren't sent again. The bar moves with the
// clock text beside it, once a second, so its exact fill isn't part of this.
export function seen(panel: Phoenix.UserPanel | null): string {
  if (!panel) return "";
  return JSON.stringify([
    panel.image,
    panel.title,
    panel.subtitle,
    panel.progress && [panel.progress.start, panel.progress.end],
    panel.buttons?.map((b) => [b.label, b.icon, b.active]),
  ]);
}
