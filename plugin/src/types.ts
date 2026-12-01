// What nowplayingd's API v1 sends, as the plugin reads it.

export type Status = "playing" | "paused" | "stopped";
export type LoopMode = "none" | "track" | "playlist";

export interface Track {
  title: string;
  artists: string[];
  album: string | null;
  // Null for streams and players that don't say.
  length_ms: number | null;
  art_url: string | null;
}

export interface Player {
  id: string;
  identity: string;
  status: Status;
  rate: number;
  track: Track | null;
  // True at the moment the daemon answered.
  position_ms: number;
  // Null when the player has no such control, which hides its button.
  shuffle: boolean | null;
  loop_mode: LoopMode | null;
  // 0 to 1, or null when the player has no volume of its own.
  volume: number | null;
  can_next: boolean;
  can_previous: boolean;
  can_seek: boolean;
}

export interface Summary {
  id: string;
  identity: string;
  status: Status;
  active: boolean;
}

export interface View {
  rev: number;
  pinned: string | null;
  active: Player | null;
  players: Summary[];
}

export interface Line {
  t: number;
  text: string;
}
