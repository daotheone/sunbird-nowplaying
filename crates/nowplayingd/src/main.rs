//! nowplayingd: serves what's playing on this computer to the Sunbird plugin.

mod api;
mod art;
mod hub;
mod install;
mod lyrics;

use std::{net::Ipv4Addr, sync::Arc};

use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use tracing_subscriber::EnvFilter;

pub const DEFAULT_PORT: u16 = 7843;

#[derive(Parser)]
#[command(version, about = "Local media-player daemon for the Sunbird now-playing plugin")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Run the daemon (what happens with no command)
    Serve(ServeArgs),
    /// Set up the daemon to start with your session, and install the plugin
    Install(install::Options),
    /// Undo `install`
    Uninstall,
    /// Print the plugin's JavaScript, to install by hand
    Plugin,
}

#[derive(Args)]
struct ServeArgs {
    /// Port to listen on (127.0.0.1 only); the plugin's "Daemon port" setting must match
    #[arg(long, default_value_t = DEFAULT_PORT, env = "NOWPLAYING_PORT")]
    port: u16,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command.unwrap_or(Command::Serve(ServeArgs { port: DEFAULT_PORT })) {
        Command::Serve(args) => {
            tracing_subscriber::fmt()
                .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
                .init();
            serve(args.port).await
        }
        Command::Install(options) => install::install(&options),
        Command::Uninstall => install::uninstall(),
        Command::Plugin => {
            print!("{}", install::PLUGIN_JS);
            Ok(())
        }
    }
}

#[cfg(target_os = "linux")]
async fn backend() -> Result<impl nowplaying_core::Backend> {
    nowplaying_mpris::MprisBackend::connect().await.context("couldn't reach the D-Bus session bus")
}

async fn serve(port: u16) -> Result<()> {
    let app = Arc::new(api::App {
        hub: hub::Hub::new(backend().await?),
        lyrics: lyrics::Lyrics::new("https://lrclib.net", lyrics::default_cache_dir()),
        art: art::Art::new(),
    });
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.with_context(|| {
        format!("couldn't listen on 127.0.0.1:{port}; is nowplayingd already running? (--port picks another)")
    })?;
    tracing::info!("listening on http://127.0.0.1:{port}");
    axum::serve(listener, api::router(app)).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

async fn shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    let ctrl_c = tokio::signal::ctrl_c();
    match signal(SignalKind::terminate()) {
        Ok(mut term) => tokio::select! { _ = ctrl_c => {}, _ = term.recv() => {} },
        Err(_) => {
            let _ = ctrl_c.await;
        }
    }
}
