// Checks what the daemon sent before the rest of the plugin trusts it.

import type { Line, LoopMode, Player, Status, Summary, Track, View } from "./types.ts";

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const STATUSES: readonly unknown[] = ["playing", "paused", "stopped"];
const LOOPS: readonly unknown[] = ["none", "track", "playlist"];

function fail(what: string): never {
  throw new Error(`the daemon sent ${what} this plugin can't read`);
}

function str(value: unknown, what: string): string {
  return typeof value === "string" ? value : fail(what);
}

function num(value: unknown, what: string): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fail(what);
}

function bool(value: unknown, what: string): boolean {
  return typeof value === "boolean" ? value : fail(what);
}

// Absent and null both mean "the player doesn't have this".
function maybe<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value);
}

function readTrack(value: unknown): Track {
  if (!isObject(value)) fail("a track");
  const artists = Array.isArray(value.artists) ? value.artists : fail("a track's artists");
  return {
    title: str(value.title, "a track title"),
    artists: artists.map((a) => str(a, "an artist")),
    album: maybe(value.album, (v) => str(v, "an album")),
    length_ms: maybe(value.length_ms, (v) => num(v, "a track length")),
    art_url: maybe(value.art_url, (v) => str(v, "artwork")),
  };
}

function readPlayer(value: unknown): Player {
  if (!isObject(value)) fail("a player");
  const status = STATUSES.includes(value.status) ? (value.status as Status) : fail("a playback status");
  return {
    id: str(value.id, "a player id"),
    identity: str(value.identity, "a player name"),
    status,
    rate: num(value.rate, "a playback rate"),
    track: maybe(value.track, readTrack),
    position_ms: num(value.position_ms, "a position"),
    shuffle: maybe(value.shuffle, (v) => bool(v, "a shuffle state")),
    volume: maybe(value.volume, (v) => num(v, "a volume")),
    loop_mode: maybe(value.loop_mode, (v) => (LOOPS.includes(v) ? (v as LoopMode) : fail("a loop mode"))),
    can_next: bool(value.can_next, "a capability"),
    can_previous: bool(value.can_previous, "a capability"),
    can_seek: bool(value.can_seek, "a capability"),
  };
}

function readSummary(value: unknown): Summary {
  if (!isObject(value)) fail("a player summary");
  return {
    id: str(value.id, "a player id"),
    identity: str(value.identity, "a player name"),
    status: STATUSES.includes(value.status) ? (value.status as Status) : fail("a playback status"),
    active: bool(value.active, "a player flag"),
  };
}

export function readView(value: unknown): View {
  if (!isObject(value)) fail("a state that isn't an object");
  const players = Array.isArray(value.players) ? value.players : fail("a player list");
  return {
    rev: num(value.rev, "a revision"),
    pinned: maybe(value.pinned, (v) => str(v, "a pin")),
    active: maybe(value.active, readPlayer),
    players: players.map(readSummary),
  };
}

// Null when there are no synced lyrics for the song.
export function readLyrics(value: unknown): Line[] | null {
  if (!isObject(value)) fail("lyrics that aren't an object");
  return maybe(value.lines, (lines) => {
    if (!Array.isArray(lines)) fail("lyrics that aren't a list");
    return lines.map((line) => {
      if (!isObject(line)) fail("a lyric line");
      return { t: num(line.t, "a lyric time"), text: str(line.text, "a lyric") };
    });
  });
}

export function readError(value: unknown): string | undefined {
  return isObject(value) && typeof value.error === "string" ? value.error : undefined;
}
