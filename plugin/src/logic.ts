// The plugin's decisions, with no Sunbird in them so tests can run them.

import type { Line, Player } from "./types.ts";

// About what fits across the panel at the sidebar's usual width.
export const PANEL_CHARS = 30;

export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

// Where the player is now: the daemon's answer, run on since it arrived.
export function positionNow(player: Player, receivedAt: number, now: number): number {
  if (player.status !== "playing") return player.position_ms;
  const rate = player.rate > 0 ? player.rate : 1;
  const at = player.position_ms + Math.max(0, now - receivedAt) * rate;
  const length = player.track?.length_ms;
  return length ? Math.min(length, at) : at;
}

const glyphs = (text: string) => [...text];

export function overflows(text: string, width = PANEL_CHARS): boolean {
  return glyphs(text).length > width;
}

// A scrolling window onto text too long to fit: rests at the start for `hold`
// steps, then slides round with a gap before it repeats.
export function ticker(text: string, step: number, width = PANEL_CHARS, hold = 13, gap = 5): string {
  if (!overflows(text, width)) return text;
  const ring = [...glyphs(text), ..." ".repeat(gap)];
  const at = Math.max(0, (step % (ring.length + hold)) - hold);
  return [...ring, ...ring].slice(at, at + width).join("");
}

// Breaks text between words into lines of at most `width`; a longer word goes on lines of its own.
export function wrap(text: string, width = PANEL_CHARS): string {
  const lines: string[] = [];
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

// The index of the line being sung at `at`, or -1 before the first.
export function lineAt(lines: readonly Line[], at: number): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (lines[mid]!.t <= at) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

const REST = "♪";

// What the lyrics panel says: the line being sung and the one after it.
export function lyricLines(
  lines: readonly Line[] | null,
  at: number,
  delay: number,
  note: boolean,
): { now: string; next: string } {
  const placeholder = note ? REST : "";
  if (!lines?.length) return { now: placeholder, next: "" };
  const index = lineAt(lines, at - delay);
  // Instrumental gaps are empty lines in the file.
  const show = (i: number) => {
    const text = lines[i]?.text;
    return text === undefined ? "" : text === "" ? REST : text;
  };
  return { now: index < 0 ? placeholder : show(index), next: show(index + 1) };
}

export function songKey(player: Player): string | null {
  const track = player.track;
  if (!track) return null;
  return [track.title, track.artists.join(","), track.album ?? "", track.length_ms ?? ""].join("\u0000");
}

// A short stable tag for a song, to put in an image address so a new song never shows the old cover.
export function tag(text: string): string {
  let hash = 5381;
  for (const ch of text) hash = ((hash * 33) ^ ch.codePointAt(0)!) >>> 0;
  return hash.toString(16);
}

// Where the panel loads the active song's cover from: the daemon, which reads the player's
// `file://` or `https://` address and only ever answers with picture bytes. The tag changes with
// the song, so a cached cover from the last one is never reused. Null when the player has none.
export function artUrl(port: number, player: Player): string | null {
  const key = songKey(player);
  if (!player.track?.art_url || key === null) return null;
  return `http://127.0.0.1:${port}/v1/art?${query({ player: player.id, v: tag(`${key}\u0000${player.track.art_url}`) })}`;
}

// `a=1&b=x%20y` from the fields that have a value.
export function query(fields: Record<string, string | number | boolean | null | undefined>): string {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`)
    .join("&");
}

export const idleAfterMs = (minutes: string | number): number => (Number(minutes) || 0) * 60_000;

export type AppNameMode = "auto" | "always" | "never";

// Naming the app is noise when there's only one; it matters when several players are open.
export function showAppName(mode: AppNameMode, playersOpen: number): boolean {
  return mode === "always" || (mode === "auto" && playersOpen > 1);
}

export const SEEK_STEP_MS = 10_000;
export const VOLUME_STEP = 0.1;

// Where a skip lands, kept inside the song.
export function seekTarget(at: number, length: number | null, delta: number): number {
  const target = Math.max(0, at + delta);
  return length ? Math.min(target, Math.max(0, length - 1000)) : target;
}

// A volume nudged by a step, kept between silent and full, and rounded so repeated presses don't drift.
export function volumeTarget(current: number, delta: number): number {
  return Math.round(Math.min(1, Math.max(0, current + delta)) * 100) / 100;
}


// Every line of the lyrics, one per row, for a page that shows them all.
export function allLyrics(lines: readonly Line[]): string {
  return lines.map((line) => line.text || "♪").join("\n");
}
