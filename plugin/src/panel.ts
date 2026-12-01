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
};

export interface Handlers {
  toggle(): void;
  next(): void;
  previous(): void;
  shuffle(): void;
  repeat(): void;
  switchPlayer(): void;
}

export interface PlayerPanelInput {
  player: Player;
  at: number;
  // Advances while the title scrolls.
  step: number;
  // More than one player is open.
  switchable: boolean;
  on: Handlers;
}

export function subtitleFor(player: Player): string {
  const track = player.track;
  const parts: string[] = [];
  if (track?.artists.length) parts.push(`by ${track.artists.join(", ")}`);
  if (track?.album) parts.push(`on ${track.album}`);
  // Which app plays, since it may be a browser tab rather than a music player.
  parts.push(`in ${player.identity}`);
  return parts.join(" · ");
}

export function playerPanel({ player, at, step, switchable, on }: PlayerPanelInput): Phoenix.UserPanel | null {
  const track = player.track;
  if (!track) return null;
  const subtitle = subtitleFor(player);
  // Only the buttons this player has.
  const buttons: Phoenix.UserPanelButton[] = [];
  if (player.shuffle !== null) {
    buttons.push({ label: "Shuffle", icon: ICONS.shuffle, active: player.shuffle, onPress: on.shuffle });
  }
  if (player.can_previous || player.can_seek) {
    buttons.push({ label: "Previous", icon: ICONS.previous, onPress: on.previous });
  }
  buttons.push({
    label: player.status === "playing" ? "Pause" : "Play",
    icon: player.status === "playing" ? ICONS.pause : ICONS.play,
    onPress: on.toggle,
  });
  if (player.can_next) buttons.push({ label: "Next", icon: ICONS.next, onPress: on.next });
  if (player.loop_mode !== null) {
    buttons.push({
      label: "Repeat",
      icon: player.loop_mode === "track" ? ICONS.repeatOne : ICONS.repeat,
      active: player.loop_mode !== "none",
      onPress: on.repeat,
    });
  }
  if (switchable) buttons.push({ label: "Switch player", icon: ICONS.switch, onPress: on.switchPlayer });

  const length = track.length_ms;
  return {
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
    panel.title,
    panel.subtitle,
    panel.progress && [panel.progress.start, panel.progress.end],
    panel.buttons?.map((b) => [b.label, b.icon, b.active]),
  ]);
}
