//! The Weft daemon: runs on every machine that hosts agents. It starts the
//! agent CLIs, turns what they do into session items, stores them and serves
//! them to clients. The hub tells it which presets and sessions exist. It finds
//! the hub, and clients find it, through the relay.

mod access;
mod agenda;
mod agent;
mod archive;
mod harness;
mod harness_config;
mod hub_link;
mod language;
mod navigation;
mod node;
mod profiles;
mod reader;
mod remote;
mod sealed;
mod search;
mod server;
mod session;
mod store;
mod terminal;
mod transfer;
mod uploads;
mod via;
mod workspace;
mod worktree;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use weft_common::relay::{self, Meeting};
use weft_common::VERSION;
use weft_proto::{Cli, DEFAULT_DAEMON_PORT};

#[derive(Parser)]
#[command(name = "weftd", version, about = "Weft daemon")]
struct Args {
    /// The relay the hub listens in, such as `relay.example.com`. Needed on
    /// the first run only; it is remembered afterwards.
    #[arg(long, env = "WEFT_RELAY")]
    relay: Option<String>,
    /// Pair this machine with a personal Worker using a one-time invitation.
    #[arg(long)]
    invite: Option<String>,
    /// Replace this installation's credentials after fresh trusted-device approval.
    #[arg(long, requires = "invite")]
    replace_pairing: bool,
    /// Where the daemon listens on this machine. Nothing connects here
    /// from outside: clients come through the relay, and their tunnels end
    /// at this address.
    #[arg(long, env = "WEFT_DAEMON_LISTEN", default_value_t = SocketAddr::from(([127, 0, 0, 1], DEFAULT_DAEMON_PORT)))]
    listen: SocketAddr,
    /// Name shown for this machine. Defaults to the host name.
    #[arg(long)]
    name: Option<String>,
    /// Use this profile on every run. Defaults to data/ beside the
    /// program or the user's app data for a shared installation.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    #[command(hide = true)]
    Supervise,
    /// List native sessions or request an authorized action from a running turn.
    Workspace {
        /// Turn label supplied when the CLI is reused.
        #[arg(long, global = true)]
        turn: Option<String>,
        #[command(subcommand)]
        command: reader::Command,
    },
    /// Verify a new custom hostname for the same Hub, keeping this device identity.
    BindDomain { domain: String },
    /// Confirm a verified plain checkout restored by an older release on this machine.
    ConfirmCheckout { directory: PathBuf },
    /// Install the latest signed daemon and exit.
    Update,
}

/// A sealed, device-bound Worker identity.
#[derive(Serialize, Deserialize)]
struct Saved {
    private: [u8; 32],
    token: String,
    machine_id: String,
    /// Worker endpoint including its private path.
    relay: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    if matches!(args.command, Some(Command::Supervise)) {
        return remote::supervise().await;
    }
    if let Some(Command::Workspace { command, turn }) = args.command {
        return reader::client(command, turn).await;
    }
    if let Some(Command::Update) = args.command {
        return weft_common::release::update().await;
    }
    anyhow::ensure!(
        args.listen.ip().is_loopback(),
        "weftd must listen on a loopback address"
    );
    let data_dir = weft_common::data_dir(args.data_dir)?;
    // One writer for a device identity and its database. A Windows update
    // starts the replacement process just before its parent exits.
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(data_dir.join("daemon.lock"))?;
    if lock.try_lock().is_err() {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        lock.try_lock()
            .context("stop the running daemon before opening this installation")?;
    }

    if let Some(Command::ConfirmCheckout { directory }) = args.command {
        anyhow::ensure!(
            args.relay.is_none() && args.invite.is_none(),
            "use confirm-checkout without pairing options"
        );
        let saved = sealed::read::<Saved>(&data_dir, "identity.enc")?
            .context("use the paired installation")?;
        let meeting = Meeting::new(&saved.relay, &relay::hex(&saved.private));
        let records = node::recorded_sessions(&data_dir, &meeting.room)?;
        archive::confirm_checkout(&data_dir, &directory, &records)?;
        println!("Confirmed the local checkout directory.");
        return Ok(());
    }

    if let Some(Command::BindDomain { domain }) = args.command {
        anyhow::ensure!(
            args.relay.is_none() && args.invite.is_none(),
            "use bind-domain without pairing options"
        );
        access::bind_domain(&data_dir, &domain).await?;
        tracing::info!("Hub domain verified");
        return Ok(());
    }

    let name = args
        .name
        .unwrap_or_else(|| gethostname::gethostname().to_string_lossy().into_owned());
    if let Some(code) = args.invite {
        anyhow::ensure!(
            args.replace_pairing || (!data_dir.join("identity.enc").try_exists()? && !data_dir.join("identity.pending").try_exists()?),
            "already paired; to replace revoked credentials, use a new invitation with --replace-pairing"
        );
        let worker = relay::address(
            args.relay
                .as_deref()
                .context("pass the Worker domain with --relay")?,
        )?;
        sealed::verify(&data_dir)?;
        let identity = access::enroll(&data_dir, &worker, &name, code).await?;
        access::install(&data_dir, Some(identity)).await?;
        tracing::info!("machine paired");
        return Ok(());
    }
    anyhow::ensure!(args.relay.is_none(), "only specify --relay when pairing");
    access::install(&data_dir, None).await?;
    let saved = sealed::read::<Saved>(&data_dir, "identity.enc")?
        .context("first run: use weftd --relay <Worker domain> --invite <invitation>")?;
    let clis: Vec<Cli> = Cli::ALL
        .into_iter()
        .filter(|cli| which::which(cli.binary()).is_ok())
        .collect();
    if clis.is_empty() {
        tracing::warn!("none of claude, codex, agy is on PATH; presets cannot run on this machine");
    }

    // Agents are told where an attached file lies, whatever directory they
    // work in.
    let uploads = uploads::Uploads::new(std::path::absolute(data_dir.join("uploads"))?);
    let (status_tx, status_rx) = mpsc::unbounded_channel();
    let access = access::Access::new(&saved);
    let meeting = Meeting::new(&saved.relay, &relay::hex(&saved.private));
    let store = store::Store::open(&data_dir.join("daemon.db"), uploads.clone(), &meeting.room)?;
    let door = via::door::Door::new(meeting.clone(), access.clone());
    tokio::spawn(harness::daily(data_dir.clone()));
    let node = node::Node::new(
        store,
        uploads,
        profiles::Profiles::open(&data_dir)?,
        Arc::new(reader::Reader::install(
            &std::path::absolute(&data_dir)?,
            args.listen,
            meeting.clone(),
            access.clone(),
        )?),
        std::path::absolute(data_dir)?,
        door.address(args.listen),
        status_tx,
    );
    let identity = hub_link::Identity {
        // Protocol 11 includes this path. Advertising it must never create a directory.
        workspace: workspace::expand_home("~/.weft/workspace")
            .to_string_lossy()
            .into_owned(),
        access: access.clone(),
        meeting,
        token: saved.token.clone(),
        machine_id: saved.machine_id.clone(),
        name,
        clis,
    };

    let router = server::router(Arc::new(server::Server {
        node: node.clone(),
        access,
        door,
    }));
    tracing::info!("weftd {VERSION}");
    weft_common::serve::serve(args.listen, router, move |local| {
        hub_link::run(identity, node, status_rx, local)
    })
    .await
}
