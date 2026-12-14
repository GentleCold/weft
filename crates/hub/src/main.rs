//! The Weft hub: the single source of truth for machines, bots, sessions and
//! status. Clients and daemons each keep one connection to it, a tunnel
//! through the relay that ends at the hub's own listener on this machine.

mod backup;
mod pairing;
mod push;
mod server;
mod state;
mod store;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use weft_common::relay::{self, Meeting};
use weft_common::VERSION;
use weft_proto::DEFAULT_HUB_PORT;

use crate::state::Hub;
use crate::store::SETTINGS;

#[derive(Parser)]
#[command(name = "weft-hub", version, about = "Weft hub")]
struct Args {
    /// Where the hub listens on this machine. Nothing connects here from
    /// outside: devices and machines come through the relay, and their
    /// tunnels end at this address.
    #[arg(long, env = "WEFT_HUB_LISTEN", default_value_t = SocketAddr::from(([127, 0, 0, 1], DEFAULT_HUB_PORT)))]
    listen: SocketAddr,
    /// Where the database and the token live. Defaults to `data` beside
    /// the program.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// The relay this hub listens in, where devices and machines find it:
    /// the address of a deployed `relay/`, such as `relay.example.com`.
    /// Needed on the first run only; it is remembered afterwards.
    #[arg(long, env = "WEFT_RELAY")]
    relay: Option<String>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    #[command(about = "Save a private snapshot in the hub data directory")]
    Backup,
    #[command(about = "Check a backup without changing the current hub")]
    Verify { backup: PathBuf },
    #[command(about = "Restore a backup into a new data directory")]
    Restore { backup: PathBuf },
    /// Print the token that daemons use to join, then exit.
    Token {
        /// Replace the token with a new one first, which shuts out every
        /// daemon and device that holds the old one, a lost device among
        /// them.
        #[arg(long)]
        new: bool,
    },
    /// Print a pairing code, as text and as a QR code, that lets one more
    /// device join, then exit.
    Pair,
    /// Print the Cloudflare rule that keeps whoever does not know this
    /// hub's room away from the relay, then exit. It changes with the
    /// token.
    Fence,
    /// Replace the Weft programs in this program's directory, `weft-hub`
    /// and `weftd`, with those of the newest release, then exit.
    Update,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    if let Some(Command::Update) = args.command {
        return weft_common::release::update().await;
    }
    let data_dir = weft_common::data_dir(args.data_dir)?;
    let database = data_dir.join("hub.db");
    match &args.command {
        Some(Command::Backup) => {
            anyhow::ensure!(database.is_file(), "no hub in this data directory");
            let path = backup::save(&store::Store::open(&database)?)?;
            println!("Private backup: {}", path.display());
            return Ok(());
        }
        Some(Command::Verify { backup } | Command::Restore { backup }) => {
            let check = matches!(args.command, Some(Command::Verify { .. }));
            backup::restore(&data_dir, backup, check)?;
            println!(
                "{}",
                if check {
                    "Backup verified"
                } else {
                    "Hub restored. Stop the old hub before starting this one."
                }
            );
            return Ok(());
        }
        _ => {}
    }
    let store = store::Store::open(&database)?;
    // The relay is chosen where the hub is started; the other commands
    // read what it remembered.
    if let (Some(given), None) = (&args.relay, &args.command) {
        store.put_now(SETTINGS, "relay", &relay::address(given)?)?;
    }
    if let Some(Command::Token { new: true }) = args.command {
        state::new_token(&store)?;
        eprintln!(
            "This is a new token. Restart the hub, then join every daemon again with \
             `weftd --token <token>` and pair every device again. If a Cloudflare rule \
             fences the relay, give it the expression that `weft-hub fence` prints now."
        );
    }
    let hub = Arc::new(Hub::load(store.clone())?);

    match args.command {
        Some(Command::Token { .. }) => {
            println!("{}", hub.token());
            return Ok(());
        }
        Some(Command::Pair) => return print_pairing(&store, hub.meeting()?),
        Some(Command::Fence) => {
            println!("{}", hub.meeting()?.fence());
            eprintln!(
                "Add it in Cloudflare as a custom rule of the relay's domain, with the \
                 action Block. A request that does not name this hub's room is then \
                 turned away before it reaches the relay. The rule holds until the \
                 token is replaced."
            );
            return Ok(());
        }
        None => {}
        _ => unreachable!(),
    }
    let meeting = hub.meeting()?.clone();

    tracing::info!("weft-hub {VERSION}; run `weft-hub pair` to add a device");
    // Whoever comes through the relay holds the token, or the secret of a
    // pairing code that is out.
    let token_key = relay::psk(hub.token());
    let keys = move || {
        let mut keys = vec![token_key];
        keys.extend(pairing::tunnel_keys(&store));
        keys
    };
    let node = relay::HUB_NODE.to_string();
    weft_common::serve::serve(args.listen, server::router(hub), meeting, node, keys).await
}

/// Makes a pairing code and prints it.
fn print_pairing(store: &store::Store, meeting: &Meeting) -> anyhow::Result<()> {
    let code = pairing::create(store, meeting)?;
    println!("{}", pairing::qr_text(&code)?);
    println!("Pairing code: {code}");
    println!(
        "It leads to this hub through the relay at {}. Scan it in the Weft app or paste it \
         there; it works once, within {} minutes.",
        meeting.relay,
        pairing::LIFETIME / 60
    );
    Ok(())
}
