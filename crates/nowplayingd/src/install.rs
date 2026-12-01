//! `nowplayingd install`: puts the daemon where it starts with your session and
//! the plugin where Sunbird loads it, so one command is the whole setup.

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use anyhow::{Context, Result, bail};

/// The built plugin, so a single binary carries both halves.
pub const PLUGIN_JS: &str = include_str!("../../../plugin/dist/now-playing.js");
const PLUGIN_FILE: &str = "now-playing.js";
const UNIT: &str = "nowplayingd.service";
const AUTOSTART: &str = "nowplayingd.desktop";

#[derive(clap::Args, Default)]
pub struct Options {
    /// Install the plugin into this Sunbird plugins folder instead of looking for one.
    #[arg(long, value_name = "DIR")]
    pub plugin_dir: Option<PathBuf>,
    /// Leave the plugin alone; only set up the daemon.
    #[arg(long)]
    pub no_plugin: bool,
    /// Don't start the daemon with your session (it still runs now).
    #[arg(long)]
    pub no_service: bool,
}

struct Dirs {
    home: PathBuf,
    config: PathBuf,
    data: PathBuf,
}

impl Dirs {
    fn from_env() -> Result<Self> {
        let home = PathBuf::from(std::env::var_os("HOME").context("$HOME isn't set")?);
        let xdg = |var: &str, fallback: &str| {
            std::env::var_os(var)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .unwrap_or_else(|| home.join(fallback))
        };
        Ok(Self {
            config: xdg("XDG_CONFIG_HOME", ".config"),
            data: xdg("XDG_DATA_HOME", ".local/share"),
            home,
        })
    }

    fn bin(&self) -> PathBuf {
        self.home.join(".local/bin/nowplayingd")
    }

    fn unit(&self) -> PathBuf {
        self.config.join("systemd/user").join(UNIT)
    }

    fn autostart(&self) -> PathBuf {
        self.config.join("autostart").join(AUTOSTART)
    }

    /// Where the plugin goes when no Sunbird is found, to install by hand.
    fn spare_plugin(&self) -> PathBuf {
        self.data.join("nowplaying").join(PLUGIN_FILE)
    }

    /// Every Sunbird plugins folder: a native install keeps one under the
    /// data dir, a Flatpak one under `~/.var/app/<app>/data`.
    fn plugin_dirs(&self) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let roots = [self.data.clone()]
            .into_iter()
            .chain(subdirs(&self.home.join(".var/app")).into_iter().map(|app| app.join("data")));
        for root in roots {
            for product in subdirs(&root) {
                let plugins = product.join("sunbird/plugins");
                if plugins.is_dir() {
                    found.push(plugins);
                }
            }
        }
        found.sort();
        found.dedup();
        found
    }
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()
}

fn unit_text(bin: &Path) -> String {
    format!(
        "[Unit]\nDescription=now-playing daemon for the Sunbird plugin\n\n\
         [Service]\nExecStart=\"{}\" serve\nRestart=on-failure\nRestartSec=2\n\n\
         [Install]\nWantedBy=default.target\n",
        bin.display()
    )
}

fn autostart_text(bin: &Path) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=nowplayingd\nComment=now-playing daemon for the Sunbird plugin\n\
         Exec=\"{}\" serve\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n",
        bin.display()
    )
}

fn write(path: &Path, text: &str, mode: u32) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("couldn't create {}", parent.display()))?;
    }
    fs::write(path, text).with_context(|| format!("couldn't write {}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(())
}

/// Copies this program to `dest`, beside it and renamed in so it works while the old copy runs.
fn place_binary(dest: &Path) -> Result<()> {
    let me = std::env::current_exe()?.canonicalize()?;
    if dest.canonicalize().is_ok_and(|d| d == me) {
        return Ok(());
    }
    fs::create_dir_all(dest.parent().context("no parent folder")?)?;
    let temp = dest.with_extension("new");
    fs::copy(&me, &temp).with_context(|| format!("couldn't copy to {}", temp.display()))?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(0o755))?;
    fs::rename(&temp, dest)?;
    Ok(())
}

fn systemctl(args: &[&str]) -> bool {
    Command::new("systemctl")
        .arg("--user")
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn has_systemd() -> bool {
    systemctl(&["show-environment"])
}

pub fn install(opts: &Options) -> Result<()> {
    let dirs = Dirs::from_env()?;
    let bin = dirs.bin();
    place_binary(&bin)?;
    println!("✓ daemon: {}", bin.display());

    if has_systemd() && !opts.no_service {
        write(&dirs.unit(), &unit_text(&bin), 0o644)?;
        let _ = fs::remove_file(dirs.autostart());
        if !(systemctl(&["daemon-reload"]) && systemctl(&["enable", UNIT]) && systemctl(&["restart", UNIT])) {
            bail!("systemd wouldn't start {UNIT}; see `systemctl --user status {UNIT}`");
        }
        println!("✓ starts with your session, and is running now (systemd user service)");
    } else if opts.no_service {
        spawn_detached(&bin)?;
        println!("✓ running now; not set to start with your session (--no-service)");
    } else {
        write(&dirs.autostart(), &autostart_text(&bin), 0o644)?;
        spawn_detached(&bin)?;
        println!("✓ starts with your session and is running now (no systemd here, so an autostart entry)");
    }

    if !opts.no_plugin {
        install_plugin(&dirs, opts.plugin_dir.as_deref())?;
    }
    Ok(())
}

fn spawn_detached(bin: &Path) -> Result<()> {
    Command::new(bin)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("couldn't start the daemon")?;
    Ok(())
}

fn install_plugin(dirs: &Dirs, chosen: Option<&Path>) -> Result<()> {
    let targets = match chosen {
        Some(dir) => vec![dir.to_path_buf()],
        None => dirs.plugin_dirs(),
    };
    if targets.is_empty() {
        let spare = dirs.spare_plugin();
        write(&spare, PLUGIN_JS, 0o644)?;
        println!("! couldn't find Sunbird's plugins folder (has Sunbird run yet?)");
        println!("  The plugin is at {}", spare.display());
        println!("  In Discord: Settings → Sunbird → install a plugin from a file, and pick it.");
        println!("  Or run again with --plugin-dir <folder>.");
        return Ok(());
    }
    for dir in targets {
        write(&dir.join(PLUGIN_FILE), PLUGIN_JS, 0o600)?;
        println!("✓ plugin: {}", dir.join(PLUGIN_FILE).display());
    }
    println!("  Restart Discord, then turn on \"now-playing\" in Settings → Sunbird.");
    Ok(())
}

pub fn uninstall() -> Result<()> {
    let dirs = Dirs::from_env()?;
    systemctl(&["disable", "--now", UNIT]);
    // Without systemd the daemon was started by hand, so ask it to stop.
    let _ = Command::new("pkill").args(["-x", "nowplayingd"]).status();
    for path in [dirs.unit(), dirs.autostart(), dirs.bin(), dirs.spare_plugin()] {
        if fs::remove_file(&path).is_ok() {
            println!("✓ removed {}", path.display());
        }
    }
    systemctl(&["daemon-reload"]);
    for dir in dirs.plugin_dirs() {
        let path = dir.join(PLUGIN_FILE);
        if fs::remove_file(&path).is_ok() {
            println!("✓ removed {}", path.display());
        }
    }
    println!("Lyrics cache left in ~/.cache/nowplaying; delete it if you like.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dirs(root: &Path) -> Dirs {
        Dirs { home: root.to_path_buf(), config: root.join(".config"), data: root.join(".local/share") }
    }

    #[test]
    fn finds_native_and_flatpak_plugin_folders() {
        let root = tempfile::tempdir().unwrap();
        let native = root.path().join(".local/share/discord-phoenix/sunbird/plugins");
        let flatpak =
            root.path().join(".var/app/com.discordapp.Discord/data/discord-phoenix/sunbird/plugins");
        let decoy = root.path().join(".local/share/other/not-sunbird/plugins");
        for dir in [&native, &flatpak, &decoy] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut want = vec![native, flatpak];
        want.sort();
        assert_eq!(dirs(root.path()).plugin_dirs(), want);
    }

    #[test]
    fn no_sunbird_means_no_folders() {
        let root = tempfile::tempdir().unwrap();
        assert!(dirs(root.path()).plugin_dirs().is_empty());
    }

    #[test]
    fn units_point_at_the_installed_binary() {
        let unit = unit_text(Path::new("/home/me/.local/bin/nowplayingd"));
        assert!(unit.contains("ExecStart=\"/home/me/.local/bin/nowplayingd\" serve"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(autostart_text(Path::new("/x/nowplayingd")).contains("Exec=\"/x/nowplayingd\" serve"));
    }

    #[test]
    fn plugin_goes_into_a_chosen_folder_privately() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("plugins");
        install_plugin(&dirs(root.path()), Some(&target)).unwrap();
        let file = target.join(PLUGIN_FILE);
        assert_eq!(fs::read_to_string(&file).unwrap(), PLUGIN_JS);
        assert_eq!(fs::metadata(file).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn with_no_sunbird_the_plugin_is_left_to_install_by_hand() {
        let root = tempfile::tempdir().unwrap();
        install_plugin(&dirs(root.path()), None).unwrap();
        assert!(dirs(root.path()).spare_plugin().is_file());
    }
}
