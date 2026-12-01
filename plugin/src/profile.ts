// The "Now Playing" tab on your own profile: the cover, the controls and every line of the lyrics.

import { allLyrics } from "./logic.ts";
import type { Line, Player } from "./types.ts";

export interface TabInput {
  player: Player | null;
  // Null while they're not loaded, or off.
  lyrics: readonly Line[] | null;
  lyricsEnabled: boolean;
  // Where the cover can be fetched from, when it should be shown.
  art: string | null;
  on: { toggle(): void; next(): void; previous(): void };
}

export function elsewhere(): Phoenix.ProfileBlock[] {
  return [{ type: "text", text: "This tab shows what you're playing, on your own profile." }];
}

export function nowPlayingBlocks({ player, lyrics, lyricsEnabled, art, on }: TabInput): Phoenix.ProfileBlock[] {
  const track = player?.track;
  if (!player || !track) return [{ type: "text", text: "Nothing is playing." }];
  const playing = player.status === "playing";
  const by = track.artists.length ? `by ${track.artists.join(", ")}` : "";
  const blocks: Phoenix.ProfileBlock[] = [
    {
      type: "entry",
      title: track.title,
      subtitle: [by, track.album ? `on ${track.album}` : ""].filter(Boolean).join(" · ") || undefined,
      text: `${playing ? "Playing" : player.status === "paused" ? "Paused" : "Stopped"} in ${player.identity}`,
      images: art ? [art] : undefined,
    },
    {
      type: "buttons",
      buttons: [
        { label: "⏮ Previous", onPress: on.previous },
        { label: playing ? "⏸ Pause" : "▶ Play", onPress: on.toggle },
        { label: "⏭ Next", onPress: on.next },
      ],
    },
  ];
  if (lyrics?.length) blocks.push({ type: "text", title: "Lyrics", text: allLyrics(lyrics) });
  else if (!lyricsEnabled) {
    blocks.push({ type: "text", title: "Lyrics", text: "Turn on “Show synced lyrics” in this plugin's settings to see them here." });
  } else blocks.push({ type: "text", title: "Lyrics", text: "No synced lyrics for this song." });
  return blocks;
}
