import assert from "node:assert/strict";
import { test } from "node:test";

import { allLyrics, artUrl, clock, idleAfterMs, lineAt, lyricLines, overflows, positionNow, query, seekTarget, showAppName, songKey, ticker, volumeTarget, wrap } from "../src/logic.ts";
import { elsewhere, nowPlayingBlocks } from "../src/profile.ts";
import { readLyrics, readView } from "../src/read.ts";
import { playerPanel, seen, subtitleFor } from "../src/panel.ts";
import type { Player } from "../src/types.ts";

const player = (over: Partial<Player> = {}): Player => ({
  id: "spotify",
  identity: "Spotify",
  status: "playing",
  rate: 1,
  track: { title: "Song", artists: ["A", "B"], album: "Album", length_ms: 200_000, art_url: null },
  position_ms: 10_000,
  shuffle: false,
  loop_mode: "none",
  volume: 0.5,
  can_next: true,
  can_previous: true,
  can_seek: true,
  ...over,
});

const noop = () => {};
const on = { toggle: noop, next: noop, previous: noop, shuffle: noop, repeat: noop, switchPlayer: noop, seekBack: noop, seekForward: noop, volumeDown: noop, volumeUp: noop };
const plain = { showApp: true, extras: { seek: false, volume: false }, art: null };

test("clock reads minutes, and hours when there are any", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(65_000), "1:05");
  assert.equal(clock(3_725_000), "1:02:05");
  assert.equal(clock(-5), "0:00");
});

test("position runs on while playing, holds while paused, and stops at the end", () => {
  const p = player();
  assert.equal(positionNow(p, 1000, 4000), 13_000);
  assert.equal(positionNow(player({ status: "paused" }), 1000, 4000), 10_000);
  assert.equal(positionNow(p, 1000, 9_999_999), 200_000);
  assert.equal(positionNow(player({ rate: 2 }), 0, 1000), 12_000);
  assert.equal(positionNow(p, 5000, 1000), 10_000, "a clock set back doesn't run backwards");
});

test("a stream with no length keeps counting", () => {
  const p = player({ track: { ...player().track!, length_ms: null } });
  assert.equal(positionNow(p, 0, 5000), 15_000);
});

test("short text is left alone and long text scrolls through a fixed window", () => {
  assert.equal(ticker("short", 99), "short");
  const long = "x".repeat(10) + "y".repeat(40);
  assert.ok(overflows(long));
  assert.equal(ticker(long, 0).length, 30, "rests at the start first");
  assert.equal(ticker(long, 0), ticker(long, 13));
  assert.notEqual(ticker(long, 0), ticker(long, 20));
  for (let step = 0; step < 200; step++) assert.equal([...ticker(long, step)].length, 30);
});

test("the ticker loops back to where it began", () => {
  const long = "abcdefghij".repeat(5);
  const period = [...long].length + 5 + 13;
  assert.equal(ticker(long, 3), ticker(long, 3 + period));
});

test("wrapping breaks between words and splits oversize ones", () => {
  assert.equal(wrap("one two three", 7), "one two\nthree");
  assert.equal(wrap("abcdefghij", 4), "abcd\nefgh\nij");
  assert.equal(wrap("   "), "");
});

test("the current lyric line is found by time", () => {
  const lines = [{ t: 1000, text: "a" }, { t: 3000, text: "b" }];
  assert.equal(lineAt(lines, 0), -1);
  assert.equal(lineAt(lines, 1000), 0);
  assert.equal(lineAt(lines, 2999), 0);
  assert.equal(lineAt(lines, 3000), 1);
  assert.equal(lineAt([], 5), -1);
});

test("lyrics show the line being sung and the next, with a delay", () => {
  const lines = [{ t: 1000, text: "a" }, { t: 3000, text: "b" }, { t: 5000, text: "" }];
  assert.deepEqual(lyricLines(lines, 3500, 0, true), { now: "b", next: "♪" });
  assert.deepEqual(lyricLines(lines, 3500, 1000, true), { now: "a", next: "b" }, "delay holds lines back");
  assert.deepEqual(lyricLines(lines, 3500, -2000, true), { now: "♪", next: "" }, "negative shows them early");
  assert.deepEqual(lyricLines(lines, 100, 0, true), { now: "♪", next: "a" });
  assert.deepEqual(lyricLines(lines, 100, 0, false), { now: "", next: "a" });
  assert.deepEqual(lyricLines(null, 100, 0, true), { now: "♪", next: "" });
});

test("a song is keyed by what identifies it", () => {
  assert.notEqual(songKey(player()), songKey(player({ track: { ...player().track!, title: "Other" } })));
  assert.equal(songKey(player({ track: null })), null);
});

test("queries skip empty fields and escape the rest", () => {
  assert.equal(query({ a: "x y", b: "", c: undefined, d: null, e: 0, f: false }), "a=x%20y&e=0&f=false");
});

test("idle minutes become milliseconds, and 0 means never", () => {
  assert.equal(idleAfterMs("5"), 300_000);
  assert.equal(idleAfterMs("0"), 0);
  assert.equal(idleAfterMs("nonsense"), 0);
});

test("the panel shows only the buttons the player supports", () => {
  const labels = (p: Player, switchable = false) =>
    playerPanel({ player: p, at: 0, step: 0, switchable, ...plain, on })!.buttons!.map((b) => b.label);
  assert.deepEqual(labels(player()), ["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
  assert.deepEqual(labels(player({ shuffle: null, loop_mode: null })), ["Previous", "Pause", "Next"]);
  assert.deepEqual(labels(player({ status: "paused", can_next: false })), ["Shuffle", "Previous", "Play", "Repeat"]);
  assert.deepEqual(labels(player(), true).at(-1), "Switch player");
});

test("the panel has a bar only when the length is known, and no panel with no track", () => {
  const panel = (p: Player) => playerPanel({ player: p, at: 65_000, step: 0, switchable: false, ...plain, on })!;
  assert.deepEqual(panel(player()).progress, { value: 0.325, start: "1:05", end: "3:20" });
  assert.equal(panel(player({ track: { ...player().track!, length_ms: null } })).progress, undefined);
  assert.equal(playerPanel({ player: player({ track: null }), at: 0, step: 0, switchable: false, ...plain, on }), null);
});

test("the subtitle names the artists, album and app", () => {
  assert.equal(subtitleFor(player()), "by A, B · on Album · in Spotify");
  assert.equal(subtitleFor(player({ track: { ...player().track!, artists: [], album: null } })), "in Spotify");
});

test("a panel is only sent again when something visible changed", () => {
  const at = (ms: number) => seen(playerPanel({ player: player(), at: ms, step: 0, switchable: false, ...plain, on }));
  assert.equal(at(65_100), at(65_900), "same second, nothing to redraw");
  assert.notEqual(at(65_900), at(66_100));
  assert.equal(seen(null), "");
});

test("a good state reads, and a bad one is refused rather than half used", () => {
  const good = { rev: 3, pinned: null, active: player(), players: [{ id: "spotify", identity: "Spotify", status: "playing", active: true }] };
  assert.equal(readView(good).active?.track?.title, "Song");
  assert.equal(readView({ ...good, active: null }).active, null);
  assert.throws(() => readView({ ...good, rev: "3" }));
  assert.throws(() => readView({ ...good, active: { ...player(), status: "dancing" } }));
  assert.throws(() => readView(null));
  assert.throws(() => readView({ ...good, players: "none" }));
});

test("lyrics read as lines, or as none", () => {
  assert.equal(readLyrics({ lines: null }), null);
  assert.deepEqual(readLyrics({ lines: [{ t: 1, text: "a" }] }), [{ t: 1, text: "a" }]);
  assert.throws(() => readLyrics({ lines: [{ t: "1", text: "a" }] }));
});

test("the app's name is shown when it helps", () => {
  assert.equal(showAppName("auto", 1), false);
  assert.equal(showAppName("auto", 2), true);
  assert.equal(showAppName("always", 1), true);
  assert.equal(showAppName("never", 5), false);
  assert.equal(subtitleFor(player(), false), "by A, B · on Album");
  assert.equal(subtitleFor(player({ track: { ...player().track!, artists: [], album: null } }), false), "in Spotify", "never an empty line");
});

test("skipping stays inside the song", () => {
  assert.equal(seekTarget(65_000, 200_000, 10_000), 75_000);
  assert.equal(seekTarget(3_000, 200_000, -10_000), 0);
  assert.equal(seekTarget(195_000, 200_000, 10_000), 199_000);
  assert.equal(seekTarget(50_000, null, 10_000), 60_000, "a stream has no end to stop at");
});

test("volume steps stay between silent and full without drifting", () => {
  assert.equal(volumeTarget(0.5, 0.1), 0.6);
  assert.equal(volumeTarget(0.95, 0.1), 1);
  assert.equal(volumeTarget(0.05, -0.1), 0);
  let level = 0.3;
  for (let i = 0; i < 7; i++) level = volumeTarget(level, 0.1);
  assert.equal(level, 1);
  assert.equal(volumeTarget(0.7, -0.1), 0.6);
});

test("extra buttons appear only when asked for and supported", () => {
  const labels = (p: Player, seek: boolean, volume: boolean) =>
    playerPanel({ player: p, at: 0, step: 0, switchable: false, showApp: true, extras: { seek, volume }, art: null, on })!.buttons!.map((b) => b.label);
  assert.deepEqual(labels(player(), false, false), ["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
  assert.deepEqual(labels(player(), true, true), [
    "Shuffle", "Previous", "Back 10 seconds", "Pause", "Forward 10 seconds", "Next", "Repeat", "Volume down", "Volume up",
  ]);
  assert.deepEqual(labels(player({ can_seek: false, volume: null }), true, true), ["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
});

test("all the lyrics read top to bottom, with a note for the empty lines", () => {
  assert.equal(allLyrics([{ t: 1, text: "one" }, { t: 2, text: "" }, { t: 3, text: "three" }]), "one\n♪\nthree");
});

test("the now-playing tab shows the song, the controls and the lyrics", () => {
  const input = { player: player(), lyrics: [{ t: 1, text: "la" }], lyricsEnabled: true, on: { toggle: noop, next: noop, previous: noop } };
  const blocks = nowPlayingBlocks(input);
  assert.deepEqual(blocks.map((b) => b.type), ["entry", "buttons", "text"]);
  const entry = blocks[0] as { title: string; subtitle?: string; text: string; images?: string[] };
  assert.equal(entry.title, "Song");
  assert.equal(entry.subtitle, "by A, B · on Album");
  assert.equal(entry.text, "Playing in Spotify");
  assert.equal(entry.images, undefined, "desktop would print an image URL as text");
  assert.equal((blocks[2] as { text: string }).text, "la");
});

test("the tab explains itself when there is nothing to show", () => {
  const base = { player: player(), lyrics: null, lyricsEnabled: true, on: { toggle: noop, next: noop, previous: noop } };
  assert.equal((nowPlayingBlocks({ ...base, player: null })[0] as { text: string }).text, "Nothing is playing.");
  assert.equal((nowPlayingBlocks(base)[2] as { text: string }).text, "No synced lyrics for this song.");
  assert.match((nowPlayingBlocks({ ...base, lyricsEnabled: false })[2] as { text: string }).text, /Turn on/);
  const paused = nowPlayingBlocks({ ...base, player: player({ status: "paused" }) });
  assert.equal((paused[1] as { buttons: { label: string }[] }).buttons[1]!.label, "▶ Play");
  assert.match((elsewhere()[0] as { text: string }).text, /own profile/);
});

test("the cover comes from the daemon, at an address that changes with the song", () => {
  const p = player({ track: { ...player().track!, art_url: "file:///music/cover.jpg" } });
  const url = artUrl(7843, p)!;
  assert.match(url, /^http:\/\/127\.0\.0\.1:7843\/v1\/art\?player=[^&]+&v=[0-9a-f]+$/);
  assert.equal(artUrl(7843, p), url, "the same song keeps its address");
  assert.notEqual(artUrl(7843, { ...p, track: { ...p.track!, title: "Another" } }), url);
  assert.notEqual(artUrl(7843, { ...p, track: { ...p.track!, art_url: "file:///music/other.jpg" } }), url);
  assert.equal(artUrl(7843, { ...p, track: { ...p.track!, art_url: null } }), null, "no cover, no image");
  assert.equal(artUrl(7843, { ...p, track: null }), null);
});

test("the panel draws the cover it's given, and a new cover is sent again", () => {
  const panel = (art: string | null) => playerPanel({ player: player(), at: 0, step: 0, switchable: false, ...plain, art, on })!;
  assert.equal(panel("http://127.0.0.1:7843/v1/art?player=x&v=1").image, "http://127.0.0.1:7843/v1/art?player=x&v=1");
  assert.equal(panel(null).image, undefined);
  assert.notEqual(seen(panel("http://a/1")), seen(panel("http://a/2")));
});
