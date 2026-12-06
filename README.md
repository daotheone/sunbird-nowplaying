# sunbird-nowplaying

Media controls and synced lyrics above your account in Discord, for **whatever is playing on your Linux desktop**: Spotify, a YouTube tab in Firefox or Zen, mpv, VLC, Gapless, and anything else that speaks [MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/). It's a plugin for [Sunbird](https://github.com/sunbird-tools/sunbird), plus a small Rust daemon that does the operating-system half.

> Unaffiliated with Sunbird and Discord.

- Shows the **album cover**, song, artists, album and **which app** is playing, with a progress bar and the elapsed and total time
- Shuffle, previous, play/pause, next and repeat, **only the ones the player actually supports**
- **Synced lyrics** from [LRCLIB](https://lrclib.net): the line being sung over the next one, kept on disk so every song costs one request, ever
- **Several players at once:** shows the one that's playing, with a button to switch, and per-app ignore and prefer lists
- **Event-driven:** the daemon listens for the players' change signals, so button presses and track changes show up at once with no polling
- **A Now Playing tab on your profile** with the song, the controls and all the lyrics
- **Optional extras:** back and forward 10 seconds, volume down and up, and a notification when the song changes
- A **♪ button next to Mute** hides and shows the panels, and remembers it
- Hides itself after you've been idle for a while, and follows your Discord theme

## Install

Linux only (for now), Sunbird v0.6.4 or newer (build `2026.12.03.0301`): it needs panel pictures and the account-row button.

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

The daemon only listens on your own machine and refuses anything without the plugin's header or with an `Origin`, so web pages open in your browser can't drive it. The one exception is the album-art address (`/v1/art`), which Discord's image loader fetches for the panel without that header; it still refuses foreign hosts and cross-origin loads, and it only ever returns real picture bytes (a file that isn't an image is never sent, whatever a player claims its cover is). The API is documented at the top of [`crates/nowplayingd/src/api.rs`](crates/nowplayingd/src/api.rs).

```
crates/
├── core/         # player model, which player to show, LRC parsing, the Backend trait
├── mpris/        # the Linux backend (zbus): discovers, follows and controls players
└── nowplayingd/  # the daemon: HTTP API, lyrics service and cache, installer
plugin/           # the Sunbird plugin (TypeScript), bundled into plugin/dist
```

Other systems plug in by implementing `Backend` in `nowplaying-core`; Windows and macOS are not done yet.

## Settings

In Settings → Sunbird → now-playing: daemon port, show controls, **show album art**, show lyrics and where, a ♪ for songs without lyrics, lyric delay, when to name the app (only when several players are open, by default), **extra buttons** (seek, volume), **announce new songs**, the **hide button by your account**, the **Now Playing tab**, previous restarts the song, hide when idle, **ignore these apps**, **prefer these apps**, and purge the lyrics cache.

The Now Playing tab is on your own profile (click your avatar). The ♪ next to Mute hides only the panels above your account; it turns red while they're hidden, and turning the button off in settings brings them back.

## Not possible yet

These need things Sunbird doesn't give plugins yet, so they may come once it does:

- album art on the profile tab (Desktop Phoenix prints a tab's images as their URLs) and in song notifications (they only take `https` pictures, and covers are usually local files)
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
