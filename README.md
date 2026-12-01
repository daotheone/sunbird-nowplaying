# sunbird-nowplaying

Media controls and synced lyrics above your account in Discord, for **whatever is playing on your Linux desktop**: Spotify, a YouTube tab in Firefox or Zen, mpv, VLC, Gapless, and anything else that speaks [MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/). It's a plugin for [Sunbird](https://github.com/sunbird-tools/sunbird), plus a small Rust daemon that does the operating-system half.

> Unaffiliated with Sunbird and Discord.

- Shows the song, artists, album and **which app** is playing, with a progress bar and the elapsed and total time
- Shuffle, previous, play/pause, next and repeat, **only the ones the player actually supports**
- **Synced lyrics** from [LRCLIB](https://lrclib.net): the line being sung over the next one, kept on disk so every song costs one request, ever
- **Several players at once:** shows the one that's playing, with a button to switch, and per-app ignore and prefer lists
- **Event-driven:** the daemon listens for the players' change signals, so button presses and track changes show up at once with no polling
- Hides itself after you've been idle for a while, and follows your Discord theme

## Install

Linux only (for now), Sunbird `2026.11.29.2238` or newer.

```sh
curl -fsSL https://raw.githubusercontent.com/daotheone/sunbird-nowplaying/main/install.sh | sh
```

That downloads a single static binary, checks its checksum, starts it with your session, and drops the plugin into Sunbird's plugins folder. Then restart Discord and turn on **now-playing** in Settings → Sunbird.

From source instead (needs a Rust toolchain):

```sh
cargo install --git https://github.com/daotheone/sunbird-nowplaying nowplayingd --locked
nowplayingd install
```

`nowplayingd install --help` has the options (`--plugin-dir`, `--no-plugin`, `--no-service`), and `nowplayingd uninstall` undoes it all. No Sunbird folder found? The plugin is saved to `~/.local/share/nowplaying/now-playing.js` to install from a file.

## How it works

Plugins can't reach D-Bus, where MPRIS lives, only HTTP. So the daemon watches your players over D-Bus and serves them on `127.0.0.1`, and the plugin asks it.

```mermaid
sequenceDiagram
    participant Plugin as now-playing.js (in Discord)
    participant Daemon as nowplayingd (127.0.0.1:7843)
    participant Player as any MPRIS player
    Plugin->>Daemon: GET /v1/state?rev=7&wait_ms=8000
    Note over Daemon: waits for a change
    Player-->>Daemon: PropertiesChanged (new song)
    Daemon-->>Plugin: the active player, rev 8
    Plugin->>Daemon: POST /v1/control/next
    Daemon->>Player: Next
```

The request that waits is a long-poll, so updates arrive the moment they happen while an idle desktop costs almost nothing. Between answers the plugin runs the progress bar and lyric line itself, and only sends the panel to Discord when something you can see changed.

The daemon only listens on your own machine and refuses anything without the plugin's header or with an `Origin`, so web pages open in your browser can't drive it. The API is documented at the top of [`crates/nowplayingd/src/api.rs`](crates/nowplayingd/src/api.rs).

```
crates/
├── core/         # player model, which player to show, LRC parsing, the Backend trait
├── mpris/        # the Linux backend (zbus): discovers, follows and controls players
└── nowplayingd/  # the daemon: HTTP API, lyrics service and cache, installer
plugin/           # the Sunbird plugin (TypeScript), bundled into plugin/dist
```

Other systems plug in by implementing `Backend` in `nowplaying-core`; Windows and macOS are not done yet.

## Settings

In Settings → Sunbird → now-playing: daemon port, show controls, show lyrics and where, a ♪ for songs without lyrics, lyric delay, previous restarts the song, hide when idle, **ignore these apps**, **prefer these apps**, and purge the lyrics cache.

## Not possible yet

These need things Sunbird doesn't give plugins yet, so they may come once it does:

- album art (panels can't draw images)
- seeking by clicking the bar, and a volume slider (no clickable bars or sliders)
- controls that only appear on hover
- Windows and macOS (they'd need their own `Backend`)
- phones (the panel only exists on desktop)

## Building

```sh
cargo test --workspace          # the integration tests need `dbus-daemon`
cargo clippy --workspace --all-targets -- -D warnings

cd plugin
npm ci && npm run types         # types fetches Sunbird's phoenix.d.ts
npm run check && npm test && npm run build
```

`plugin/dist/now-playing.js` is committed because the daemon embeds it; CI fails if it's stale. The tests run the daemon against a fake MPRIS player on a private D-Bus session, so they never touch your real players.

## Credits

This was written from scratch, but it stands on good ideas from earlier projects, each credited here with its license:

- **[Vencord](https://github.com/Vendicated/Vencord) `spotifyControls`** (GPL-3.0): the player above the account panel, and previous restarting the song after a few seconds
- **[Equicord](https://github.com/Equicord/Equicord) `musicControls`** (GPL-3.0): lyrics above or below the player, a lyric delay, purging the lyrics cache, a note for songs without lyrics
- **[verstummter/music-controls](https://github.com/verstummter/music-controls)** (GPL-3.0): the first Sunbird port of these ideas, and the reason this exists
- **[DiscordLyrics](https://github.com/zzblow/DiscordLyrics)** (GPL-3.0): synced lyrics from LRCLIB inside Discord
- **[playerctl](https://github.com/altdesktop/playerctl)** (LGPL-3.0): choosing players by name and ignoring some, and following players by their signals instead of polling
- **[Waybar](https://github.com/Alexays/Waybar)**'s MPRIS module (MIT): ignoring players by name
- **[GNOME Media Controls](https://github.com/sakithb/media-controls)** (MIT): scrolling long titles, a player blacklist
- **[LRCLIB](https://lrclib.net)** (MIT), for the lyrics themselves
- **[Material Design Icons](https://github.com/google/material-design-icons)** (Apache-2.0), for the button icons

Only ideas and behaviour came from those projects; no source code did.

## License

[Apache-2.0](LICENSE). Forks and redistributions must keep the [NOTICE](NOTICE) file, which credits the original author.
