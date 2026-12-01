import assert from "node:assert/strict";
import { test } from "node:test";

import { clock, idleAfterMs, lineAt, lyricLines, overflows, positionNow, query, songKey, ticker, wrap } from "../src/logic.ts";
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
  can_next: true,
  can_previous: true,
  can_seek: true,
  ...over,
});

const noop = () => {};
const on = { toggle: noop, next: noop, previous: noop, shuffle: noop, repeat: noop, switchPlayer: noop };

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
    playerPanel({ player: p, at: 0, step: 0, switchable, on })!.buttons!.map((b) => b.label);
  assert.deepEqual(labels(player()), ["Shuffle", "Previous", "Pause", "Next", "Repeat"]);
  assert.deepEqual(labels(player({ shuffle: null, loop_mode: null })), ["Previous", "Pause", "Next"]);
  assert.deepEqual(labels(player({ status: "paused", can_next: false })), ["Shuffle", "Previous", "Play", "Repeat"]);
  assert.deepEqual(labels(player(), true).at(-1), "Switch player");
});

test("the panel has a bar only when the length is known, and no panel with no track", () => {
  const panel = (p: Player) => playerPanel({ player: p, at: 65_000, step: 0, switchable: false, on })!;
  assert.deepEqual(panel(player()).progress, { value: 0.325, start: "1:05", end: "3:20" });
  assert.equal(panel(player({ track: { ...player().track!, length_ms: null } })).progress, undefined);
  assert.equal(playerPanel({ player: player({ track: null }), at: 0, step: 0, switchable: false, on }), null);
});

test("the subtitle names the artists, album and app", () => {
  assert.equal(subtitleFor(player()), "by A, B · on Album · in Spotify");
  assert.equal(subtitleFor(player({ track: { ...player().track!, artists: [], album: null } })), "in Spotify");
});

test("a panel is only sent again when something visible changed", () => {
  const at = (ms: number) => seen(playerPanel({ player: player(), at: ms, step: 0, switchable: false, on }));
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
