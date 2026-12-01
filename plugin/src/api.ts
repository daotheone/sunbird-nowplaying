// The daemon's HTTP API, version 1.

import { query } from "./logic.ts";
import { readError, readLyrics, readView } from "./read.ts";
import type { Line, Track, View } from "./types.ts";

export const API_VERSION = 1;

// Something worth telling the user, as opposed to a bug in the plugin.
export class DaemonError extends Error {}

export interface Rules {
  ignore: string;
  prefer: string;
}

export interface Hello {
  api: number;
  version: string;
}

export function daemon(port: () => number) {
  const base = () => `http://127.0.0.1:${port()}`;

  async function call(method: "GET" | "POST", path: string, params: Parameters<typeof query>[0] = {}) {
    const text = query(params);
    try {
      return await phoenix.fetch(`${base()}${path}${text ? `?${text}` : ""}`, {
        method,
        // The daemon refuses requests without this, which a web page can't add.
        headers: { "x-nowplaying": "1" },
      });
    } catch (err) {
      phoenix.log.info("now-playing: daemon unreachable:", err);
      throw new DaemonError(`Can't reach nowplayingd on port ${port()}. Is it running? (run \`nowplayingd install\`)`);
    }
  }

  async function ok(response: Phoenix.FetchResponse) {
    if (response.ok) return response;
    let detail: string | undefined;
    try {
      detail = readError(response.json<unknown>());
    } catch {
      // Not JSON; the status says enough.
    }
    throw new DaemonError(detail ?? `nowplayingd said ${response.status}.`);
  }

  const withRules = (rules: Rules) => ({ ignore: rules.ignore, prefer: rules.prefer });

  return {
    async hello(): Promise<Hello> {
      const body = (await ok(await call("GET", "/v1/hello"))).json<{ api?: unknown; version?: unknown }>();
      return { api: Number(body.api), version: String(body.version) };
    },

    // The active player, answered at once when `rev` is stale, else after the
    // daemon sees a change or `waitMs` passes.
    async state(rev: number, waitMs: number, rules: Rules): Promise<View> {
      const res = await ok(await call("GET", "/v1/state", { rev, wait_ms: waitMs, ...withRules(rules) }));
      return readView(res.json<unknown>());
    },

    async control(
      action: "play-pause" | "next" | "previous" | "seek" | "shuffle" | "loop" | "volume",
      options: { player?: string; position_ms?: number; level?: number; state?: string | boolean },
      rules: Rules,
    ): Promise<void> {
      await ok(await call("POST", `/v1/control/${action}`, { ...options, ...withRules(rules) }));
    },

    // Pins the next player, or one by id; "" unpins.
    async select(choice: { next: true } | { player: string }, rules: Rules): Promise<View> {
      const res = await ok(await call("POST", "/v1/select", { ...choice, ...withRules(rules) }));
      return readView(res.json<unknown>());
    },

    async lyrics(track: Track): Promise<Line[] | null> {
      const res = await ok(
        await call("GET", "/v1/lyrics", {
          title: track.title,
          artist: track.artists[0],
          album: track.album,
          length_ms: track.length_ms,
        }),
      );
      return readLyrics(res.json<unknown>());
    },

    async purge(): Promise<number> {
      const body = (await ok(await call("POST", "/v1/lyrics/purge"))).json<{ purged?: unknown }>();
      return Number(body.purged) || 0;
    },
  };
}

export type Daemon = ReturnType<typeof daemon>;
