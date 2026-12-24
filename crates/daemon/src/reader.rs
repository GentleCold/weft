//! Local companion for a running harness. A capability is valid
//! for one thread and run on this daemon. It has no Hub or provider rights.
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::{extract::State, http::StatusCode, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{stream, StreamExt};
use ring::hmac;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use weft_proto::{Cli, SessionSpec};

use crate::session::{dispatch, proposal, Cmd, Config};
use crate::store::messages;

pub(crate) mod peer;

#[derive(clap::Args, Serialize, Deserialize)]
pub struct Options {
    /// Installed CLI on the executing machine.
    #[arg(long, value_parser = ["codex", "claude", "agy"])]
    pub harness: Option<String>,
    /// Use the CLI's own login.
    #[arg(long, conflicts_with = "provider")]
    pub account: bool,
    /// Provider name or ID on the executing machine.
    #[arg(long)]
    pub provider: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub effort: Option<String>,
}

#[derive(clap::Args, Serialize, Deserialize)]
pub struct Start {
    #[arg(long)]
    pub title: String,
    /// Check out a branch in a separate worktree.
    #[arg(long)]
    pub worktree: Option<String>,
}

#[derive(clap::Subcommand, Serialize, Deserialize)]
pub enum Action {
    /// List paired, non-isolated peer machines.
    Machines,
    /// List registered projects on another machine.
    Projects {
        #[arg(long)]
        machine: String,
    },
    /// Run a program on a paired machine by name or ID. Use -- before argv.
    /// Returns JSON with exit, success, stdout, stderr and truncated. No implicit shell.
    /// A failed program also makes weft exit unsuccessfully.
    Exec {
        machine: String,
        /// Registered project name or ID. Optional if the target has a general directory.
        #[arg(long)]
        project: Option<String>,
        #[arg(last = true, required = true, num_args=1..)]
        argv: Vec<String>,
    },
    /// Register a project on this machine, creating missing directories.
    /// Returns its id, name and cwd. Repeating a path keeps its original name.
    CreateProject {
        /// Absolute directory or a path beginning with ~/.
        path: String,
        /// Defaults to the directory name.
        #[arg(long)]
        name: Option<String>,
    },
    /// Create an empty linked thread. Use `weft send` to start a task.
    /// The child can look up earlier context with `weft read`.
    Create {
        #[command(flatten)]
        options: Box<Options>,
        /// Paired machine name or ID. Requires --project.
        #[arg(long, requires = "project", conflicts_with = "worktree")]
        machine: Option<String>,
        /// A project name or id. Defaults to this thread's project.
        #[arg(long)]
        project: Option<String>,
        #[command(flatten)]
        start: Start,
    },
    /// Change this thread's location after a successful, idle turn.
    /// Keeps history. The running process stays in its original directory.
    Switch {
        /// Registered local project name or ID. Alone, selects its directory.
        #[arg(long, required_unless_present_any = ["list", "root", "worktree"])]
        project: Option<String>,
        /// List existing worktree branches without changing location.
        #[arg(long, group = "destination")]
        list: bool,
        /// Use the project directory directly.
        #[arg(long, group = "destination")]
        root: bool,
        /// Use an existing worktree by exact branch name. Never creates one.
        #[arg(long, group = "destination")]
        worktree: Option<String>,
    },
    /// Archive an idle child or a thread mentioned from here by the user.
    Delete {
        /// Full thread ID. The current thread cannot delete itself.
        thread: String,
        /// Permanently remove an archived thread and its Weft history.
        #[arg(long)]
        purge: bool,
    },
    /// Resume on a timer or the next event in linked threads.
    Wake {
        text: String,
        /// A delay such as 30m, 2h or 1d.
        #[arg(long, group="when", required_unless_present_any=["at","cron","on","all","any"])]
        after: Option<String>,
        /// A date and time with offset (RFC 3339).
        #[arg(long, group = "when")]
        at: Option<String>,
        /// A five-field calendar schedule, e.g. "0 9 * * 1-5".
        #[arg(long, group = "when")]
        cron: Option<String>,
        /// Watch a linked thread, e.g. complete:ID, failed:ID, stopped:ID or input:ID.
        #[arg(long, group = "when")]
        on: Option<String>,
        /// Wait for every linked thread to complete, comma-separated IDs.
        #[arg(long, group = "when")]
        all: Option<String>,
        /// Wait for the first linked thread to complete, comma-separated IDs.
        #[arg(long, group = "when")]
        any: Option<String>,
        /// Keep an event subscription after delivery.
        #[arg(long, conflicts_with_all=["at","after","cron"])]
        repeat: bool,
        /// An IANA time zone for --cron. Defaults to the machine's zone.
        #[arg(long, requires = "cron")]
        zone: Option<String>,
    },
}

#[derive(clap::Subcommand, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Command {
    #[command(flatten)]
    Propose(Action),
    /// List schedules of the current thread.
    Wakes,
    /// Insert a message in a linked thread, or queue it for later.
    Send {
        thread: String,
        text: String,
        #[arg(long, default_value="steer", value_parser=["steer","queue"])]
        mode: String,
        /// Reuse this key for retries of the same notification.
        #[arg(long)]
        key: Option<String>,
    },
    /// List current and linked threads with native CLI session IDs, oldest first.
    Read {
        thread: Option<String>,
        /// Read conversation text from a remote thread explicitly mentioned here with @.
        #[arg(long, requires = "thread")]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        messages: bool,
        /// Continue with the before value from the previous page.
        #[arg(long, requires = "messages", value_name = "CURSOR")]
        #[serde(skip_serializing_if = "Option::is_none")]
        before: Option<messages::Cursor>,
        /// Maximum messages per page (1 to 32, default 8).
        #[arg(long, requires = "messages", value_parser = clap::value_parser!(u8).range(1..=32))]
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<u8>,
    },
}

pub struct Reader {
    pub(crate) network: peer::Network,
    address: SocketAddr,
    key: hmac::Key,
    bin: PathBuf,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Ticket {
    pub thread: String,
    pub root: String,
    pub previous: bool,
    pub creator: Option<String>,
    token: String,
    bin: PathBuf,
    address: SocketAddr,
}

impl Reader {
    pub fn install(
        data: &Path,
        address: SocketAddr,
        meeting: weft_common::relay::Meeting,
        access: crate::access::Access,
    ) -> Result<Self> {
        let bin = data.join("workspace-bin");
        std::fs::create_dir_all(&bin)?;
        let meta = bin.symlink_metadata()?;
        ensure!(
            meta.is_dir() && !crate::workspace::linked(&meta),
            "invalid workspace tools directory"
        );
        let (name, wrapper) = if cfg!(windows) {
            (
                "weft.cmd",
                "@echo off\r\n\"%WEFT_DAEMON%\" workspace %*\r\n",
            )
        } else {
            (
                "weft",
                "#!/bin/sh\nexec \"$WEFT_DAEMON\" workspace \"$@\"\n",
            )
        };
        let temp = tempfile::NamedTempFile::new_in(&bin)?;
        std::fs::write(temp.path(), wrapper)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700))?;
        }
        temp.persist(bin.join(name))?;
        let mut secret = [0; 32];
        getrandom::fill(&mut secret).map_err(|_| anyhow::anyhow!("no secure randomness"))?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
        Ok(Self {
            key,
            address,
            bin,
            network: peer::Network::new(meeting, access),
        })
    }

    pub fn issue(&self, spec: &SessionSpec) -> Ticket {
        let input = signature_input(spec);
        let signature = hmac::sign(&self.key, input.as_bytes());
        Ticket {
            thread: spec.id.clone(),
            root: spec.root.clone(),
            previous: false,
            creator: None,
            token: format!("{}.{}", spec.id, URL_SAFE_NO_PAD.encode(signature)),
            bin: self.bin.clone(),
            address: self.address,
        }
    }

    fn check(&self, token: &str, config: &Config) -> Option<String> {
        let (id, signature) = token.split_once('.')?;
        let current = config.available_session(id, true).ok()?;
        let bytes = URL_SAFE_NO_PAD.decode(signature).ok()?;
        let input = signature_input(current);
        hmac::verify(&self.key, input.as_bytes(), &bytes).ok()?;
        Some(id.to_owned())
    }
}

// A restored thread can keep its run id. A child process left behind
// by the old CLI must not recover its local ticket on restore.
fn signature_input(spec: &SessionSpec) -> String {
    format!("{}\n{}\n{}", spec.id, spec.run_id, spec.archive_revision)
}

impl Ticket {
    pub fn attach(&self, cmd: &mut tokio::process::Command, path: Option<&String>) -> Result<()> {
        let path = path
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"))
            .unwrap_or_default();
        let paths = std::iter::once(self.bin.clone()).chain(std::env::split_paths(&path));
        cmd.env("PATH", std::env::join_paths(paths)?)
            .env("WEFT_DAEMON", std::env::current_exe()?)
            .env("WEFT_READER", self.address.to_string())
            .env("WEFT_THREAD", &self.thread)
            .env("WEFT_PROJECT", &self.root)
            .env("WEFT_READ_TOKEN", &self.token);
        Ok(())
    }
}

pub async fn client(command: Command, turn: Option<String>) -> Result<()> {
    let addr: SocketAddr = std::env::var("WEFT_READER")
        .context("run weft inside a Weft thread")?
        .parse()?;
    ensure!(addr.ip().is_loopback(), "invalid local reader");
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(
            if matches!(command, Command::Propose(_)) {
                1320
            } else {
                15
            },
        ))
        .build()?
        .post(format!("http://{addr}/thread"))
        .bearer_auth(std::env::var("WEFT_READ_TOKEN")?)
        .header("content-type", "application/json")
        .header("x-weft-label", turn.unwrap_or_default())
        .header(
            "x-weft-request",
            std::env::var("WEFT_REQUEST_TOKEN").unwrap_or_default(),
        )
        .body(serde_json::to_vec(&command)?)
        .send()
        .await?;
    if !response.status().is_success() && matches!(command, Command::Read { messages: true, .. }) {
        anyhow::bail!(
            "Remote text unavailable. Check the @ thread selection and that both daemons \
             are online and running 0.1.35 or later. Retry without --before if the message changed."
        );
    }
    ensure!(
        response.status().is_success(),
        "this request is unavailable to the current thread"
    );
    let body = response.text().await?;
    if matches!(command, Command::Propose(_)) {
        let value = serde_json::from_str::<Value>(&body)?;
        if let Some(error) = value["error"].as_str() {
            anyhow::bail!("{error}");
        }
        if matches!(command, Command::Propose(Action::Exec { .. })) && value["success"] == false {
            println!("{body}");
            anyhow::bail!("remote program failed");
        }
    }
    println!("{body}");
    Ok(())
}

pub async fn serve(
    State(server): State<Arc<crate::server::Server>>,
    request: axum::extract::Request,
) -> Result<Json<Value>, StatusCode> {
    let node = &server.node;
    let config = node.config();
    let reader = config.reader.as_ref().ok_or(StatusCode::FORBIDDEN)?;
    let header = request
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .ok_or(StatusCode::FORBIDDEN)?;
    let id = reader.check(header, &config).ok_or(StatusCode::FORBIDDEN)?;
    let token = header.to_owned();
    let label = request
        .headers()
        .get("x-weft-label")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let request_proof = request
        .headers()
        .get("x-weft-request")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let bytes = axum::body::to_bytes(request.into_body(), 8192)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let command: Command = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
    let online = node.clock.online.subscribe();
    let connected = *online.borrow();
    let local = match &command {
        Command::Read { thread, .. } => thread.as_ref().map_or(!connected, |target| target == &id),
        Command::Wakes => true,
        _ => false,
    };
    if !local && !connected {
        return Err(StatusCode::FORBIDDEN);
    }
    let config = node.config();
    reader.check(&token, &config).ok_or(StatusCode::FORBIDDEN)?;
    if let Command::Propose(action) = command {
        let run = config
            .available_session(&id, true)
            .map_err(|_| StatusCode::FORBIDDEN)?
            .run_id
            .clone();
        let deletion = match &action {
            Action::Delete { thread, purge } => config
                .catalog_tx
                .clone()
                .zip(reader.network.access.deletion(&id, thread, *purge)),
            _ => None,
        };
        let (reply, result) = tokio::sync::oneshot::channel();
        node.tell(
            &id,
            config.issued(&id),
            Cmd::Propose(Box::new(proposal::Request {
                run,
                proof: request_proof,
                label,
                action,
                deletion,
                reply,
            })),
        );
        drop(config);
        let answer = result.await.map_err(|_| StatusCode::FORBIDDEN)?;
        return Ok(Json(
            answer.unwrap_or_else(|error| json!({ "error":error })),
        ));
    }
    if let Command::Send {
        thread,
        text,
        mode,
        key,
    } = command
    {
        let run = config
            .available_session(&id, true)
            .map_err(|_| StatusCode::FORBIDDEN)?
            .run_id
            .clone();
        let mode = match mode.as_str() {
            "steer" => weft_proto::SendMode::Steer,
            "queue" => weft_proto::SendMode::Queue,
            _ => return Err(StatusCode::BAD_REQUEST),
        };
        peer::await_partner(&config, &id, &thread).await;
        let (reply, result) = tokio::sync::oneshot::channel();
        node.tell(
            &id,
            config.issued(&id),
            Cmd::Dispatch(dispatch::Request {
                proof: request_proof,
                label,
                run,
                thread,
                text,
                mode,
                key,
                reply,
            }),
        );
        let (id, status) = tokio::time::timeout(std::time::Duration::from_secs(12), result)
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
            .map_err(|_| StatusCode::FORBIDDEN)?;
        return Ok(Json(json!({"id":id,"status":status})));
    }
    let page = match &command {
        Command::Read {
            thread,
            messages: true,
            before,
            limit,
        } => {
            let limit = limit.unwrap_or(8);
            if thread.as_deref().and_then(target).is_none() || !(1..=32).contains(&limit) {
                return Err(StatusCode::BAD_REQUEST);
            }
            Some(messages::Request {
                before: before.clone(),
                limit,
            })
        }
        Command::Read {
            before: Some(_), ..
        }
        | Command::Read { limit: Some(_), .. } => return Err(StatusCode::BAD_REQUEST),
        _ => None,
    };
    let snapshot = config.clone();
    let owner = id.clone();
    let (mut rows, mut links) = node
        .store()
        .read(move |db| {
            let mut links = References::default();
            if matches!(command, Command::Wakes) {
                return Ok((wakes(&db, &snapshot, &id)?, links));
            }
            let Command::Read {
                thread, messages, ..
            } = command
            else {
                anyhow::bail!("unsupported command")
            };
            if local {
                links.threads.insert(id.clone());
            } else {
                links = references(&db, &snapshot, &id)?;
            }
            if let Some(target) = thread {
                links.local.retain(|key, _| *key == target);
                links.remote.retain(|key, _| *key == target);
                links.threads.retain(|key| *key == target);
                ensure!(
                    !links.threads.is_empty() || !links.remote.is_empty(),
                    "thread not referenced"
                );
            }
            if messages {
                ensure!(
                    links.remote.len() == 1 && links.threads.is_empty(),
                    "expected a remote mention"
                );
            }
            let mut rows = Vec::new();
            for key in &links.threads {
                let spec = &snapshot.sessions[key];
                let mut row = local_index(&db, &snapshot, key, key == &id)?;
                row["id"] = json!(key);
                row["current"] = json!(key == &id);
                row["machine"] =
                    json!(snapshot.presets.get(&spec.preset_id).map(|p| &p.machine_id));
                rows.push(row);
            }
            rows.sort_by_key(|row| row["current"] != true);
            Ok((rows, links))
        })
        .await
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let result = if let Some(page) = page {
        let grant = links
            .remote
            .values_mut()
            .next()
            .ok_or(StatusCode::FORBIDDEN)?;
        let value = grant
            .messages(node, page)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        json!(value)
    } else {
        append_indexes(node, &links, &mut rows).await;
        Value::Array(rows)
    };
    let latest = node.config();
    if (!local && online.has_changed().unwrap_or(true))
        || latest.archive_serial != config.archive_serial
        || links.remote.values().any(|grant| !grant.current(&latest))
        || links.local.iter().any(|(id, scope)| {
            !peer::local(&latest, &owner, id, scope) && !peer::read_only(&latest, &owner, id, scope)
        })
        || latest
            .reader
            .as_ref()
            .and_then(|r| r.check(&token, &latest))
            .is_none()
    {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Json(result))
}

async fn append_indexes(node: &crate::node::Node, links: &References, rows: &mut Vec<Value>) {
    // A slow or older peer must not hide the local index. All peer results
    // still require the exact same live grants when the batch completes.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut remote = stream::iter(links.remote.clone())
        .map(|(id, grant)| async move {
            let request = grant.request(node, peer::Operation::Index);
            let result = tokio::time::timeout_at(deadline, request).await;
            let mut row = match result {
                Ok(Ok(value)) => serde_json::from_value::<Index>(value)
                    .ok()
                    .map(|index| json!(index)),
                _ => None,
            }
            .unwrap_or_else(|| json!({"sessions": null, "unavailable": true}));
            row["id"] = json!(id);
            row["machine"] = json!(grant.machine());
            row["current"] = json!(false);
            row
        })
        .buffered(4);
    while let Some(row) = remote.next().await {
        rows.push(row);
    }
}

#[derive(Default)]
struct References {
    threads: BTreeSet<String>,
    local: BTreeMap<String, String>,
    remote: BTreeMap<String, peer::Grant>,
}

pub(crate) fn target(value: &str) -> Option<&str> {
    (value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())).then_some(value)
}

/// Freeze the visible scope when a client prompt is accepted. Never infer
/// permissions from imported messages, tool output or an agent's reply.
pub(crate) fn selected(
    owner: &str,
    prompt: &str,
    text: &str,
    config: &Config,
    notify: Option<&std::collections::BTreeMap<String, String>>,
    issued: u64,
) -> Result<Option<Vec<String>>, &'static str> {
    const STALE: &str = "A referenced thread changed or is unavailable. Select it again.";
    if notify.is_some() {
        return Err("This pending message uses an expired notification. Select the thread again.");
    }
    let mut found = Vec::new();
    for value in markers(text)? {
        if !visible(config, owner, prompt, value, issued) {
            return Err(STALE);
        }
        found.push(value.to_owned());
    }
    Ok((!found.is_empty()).then_some(found))
}

fn candidates(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.match_indices("@{").filter_map(|(at, _)| {
        let value = text[at + 2..].get(..33)?.strip_suffix('}')?;
        target(value).map(|id| (at, id))
    })
}

fn markers(text: &str) -> Result<BTreeSet<&str>, &'static str> {
    use pulldown_cmark::{Event, Parser, Tag};
    if !text.contains("@{") {
        return Ok(BTreeSet::new());
    }
    let mut found = BTreeSet::new();
    let mut skip = 0;
    for (event, span) in Parser::new(text).into_offset_iter() {
        if span.start < skip {
            continue;
        }
        match event {
            Event::Start(
                Tag::BlockQuote(_)
                | Tag::CodeBlock(_)
                | Tag::Link { .. }
                | Tag::Image { .. }
                | Tag::HtmlBlock,
            ) => {
                skip = span.end;
            }
            Event::Text(_) => {
                let source = &text[span.clone()];
                for (at, value) in candidates(source) {
                    if text[..span.start + at].ends_with('\\') {
                        continue;
                    }
                    found.insert(value);
                    if found.len() > 128 {
                        return Err("Too many references in one message.");
                    }
                }
            }
            _ => {}
        }
    }
    Ok(found)
}

pub(crate) fn visible(
    config: &Config,
    owner: &str,
    prompt: &str,
    marker: &str,
    issued: u64,
) -> bool {
    let Some(id) = target(marker) else {
        return false;
    };
    if config.sessions.contains_key(id) {
        config.readable_session(id).is_ok_and(|s| {
            if s.needs_access || s.archive_revision > issued {
                return false;
            }
            if !s.archived && owner == id {
                return true;
            }
            // Do not acknowledge a whole-thread mention if its exact route
            // never arrived. Keep it available for retry in the composer.
            let scope = peer::scope(owner, prompt, marker);
            peer::read_only(config, owner, id, &scope) || peer::local(config, owner, id, &scope)
        })
    } else {
        peer::outgoing(config, owner, prompt, marker).is_some()
    }
}

const REFERENCE_ROWS: &str = "SELECT id,json_extract(body,'$.references') FROM items
        WHERE session=?1 AND parent IS NULL AND body LIKE '{\"kind\":\"user\"%'
        AND instr(body,',\"references\":[')>0";

fn references(db: &Connection, config: &Config, owner: &str) -> Result<References> {
    let mut allowed = References::default();
    allowed.threads.insert(owner.to_owned());
    for (id, partner) in peer::partners(config, owner) {
        if let Some(remote) = partner.remote {
            allowed.remote.insert(id, remote);
        } else {
            allowed.local.insert(id.clone(), partner.scope);
            allowed.threads.insert(id);
        }
    }
    let mut stmt = db.prepare(REFERENCE_ROWS)?;
    for row in stmt.query_map([owner], |r| {
        Ok((
            r.get::<_, String>(0)?,
            crate::store::json_field::<Vec<String>>(r, 1)?,
        ))
    })? {
        let (prompt, markers) = row?;
        for value in markers {
            let Some(id) = target(&value) else {
                continue;
            };
            if !config.sessions.contains_key(id) {
                if let Some(grant) = peer::outgoing(config, owner, &prompt, &value) {
                    // A repeated mention can still be awaiting activation.
                    // Retain a usable explicit selection, never a partner digest.
                    if !allowed
                        .remote
                        .get(id)
                        .is_some_and(|old| old.allows_text(config))
                    {
                        allowed.remote.insert(value, grant);
                    }
                }
                continue;
            }
            if !config.readable_session(id).is_ok_and(|s| !s.needs_access) {
                continue;
            }
            if !allowed.threads.contains(id) {
                let scope = peer::scope(owner, &prompt, &value);
                if !peer::read_only(config, owner, id, &scope) {
                    continue;
                }
                allowed.local.insert(id.into(), scope);
                allowed.threads.insert(id.into());
            }
        }
    }
    Ok(allowed)
}

fn wakes(db: &Connection, config: &Config, owner: &str) -> Result<Vec<Value>> {
    let scope = config
        .available_session(owner, true)
        .map_err(anyhow::Error::msg)?;
    let data = db.query_row("SELECT wakes FROM sessions WHERE id=?1", [owner], |r| {
        r.get::<_, String>(0)
    })?;
    let entries: Vec<weft_proto::Wake> = serde_json::from_str(&data)?;
    let mut output = Vec::with_capacity(entries.len());
    for wake in entries {
        let mut row = serde_json::to_value(&wake)?;
        let reason = wake.problem.as_deref().or_else(|| {
            (wake.run_id != scope.run_id).then_some("Review this wake in the current workspace.")
        });
        row["paused"] = json!(reason.is_some());
        if let Some(reason) = reason {
            row["problem"] = json!(reason);
        }
        output.push(row);
    }
    Ok(output)
}

#[derive(Serialize, Deserialize)]
struct Native {
    cli: Cli,
    id: String,
}

#[derive(Serialize, Deserialize)]
struct Index {
    title: String,
    sessions: Vec<Native>,
}

fn local_index(db: &Connection, config: &Config, id: &str, current: bool) -> Result<Value> {
    match index(db, config, id) {
        Ok(value) => Ok(json!(value)),
        Err(_) if !current => Ok(json!({"sessions":null,"unavailable":true})),
        Err(error) => Err(error),
    }
}

// Only committed, owned CLI IDs are locators. A fork origin could point
// past the copied prefix, and a pending switch still belongs to its old run.
fn index(db: &Connection, config: &Config, id: &str) -> Result<Index> {
    let spec = config.readable_session(id).map_err(anyhow::Error::msg)?;
    ensure!(
        !spec.needs_access && !crate::store::pending_history(db, id)?,
        "unavailable thread"
    );
    let preset = config
        .presets
        .get(&spec.preset_id)
        .context("missing harness")?;
    let (title, mut timeline, current) = db
        .query_row(
            "SELECT substr(title,1,512),timeline,cli_session FROM sessions WHERE id=?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    crate::store::json_field::<crate::session::runs::Timeline>(row, 1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .unwrap_or_default();
    timeline.ready().map_err(anyhow::Error::msg)?;
    crate::store::detach_fork(db, id, &mut timeline)?;
    let mut seen = std::collections::HashSet::new();
    let sessions = timeline
        .parts
        .into_iter()
        .map(|p| (p.location.cli, p.native))
        .chain([(preset.cli, current)])
        .filter_map(|(cli, id)| Some(Native { cli, id: id? }))
        .filter(|n| !n.id.is_empty() && seen.insert((n.cli, n.id.clone())))
        .collect();
    Ok(Index {
        title: if spec.title.is_empty() {
            title
        } else {
            spec.title.clone()
        },
        sessions,
    })
}

#[test]
fn reader_requires_a_specific_thread_for_message_pages() {
    use clap::Parser;

    for thread in [None, Some("thread")] {
        let old = json!({"Read":{"thread":thread}});
        let command: Command = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(json!(command), old);
    }
    for args in [
        vec!["read", "--message", "item"],
        vec!["read", "--limit", "5"],
        vec!["read", "--messages"],
        vec!["read", "thread", "--before", "1"],
        vec!["read", "thread", "--messages", "--limit", "0"],
        vec!["read", "thread", "--messages", "--limit", "33"],
        vec!["read", "thread", "--messages", "--before", "1:2"],
        vec!["note"],
        vec!["notes"],
        vec!["search", "text"],
    ] {
        assert!(
            crate::Args::try_parse_from(["weftd", "workspace"].into_iter().chain(args)).is_err()
        );
    }
    for args in [
        vec!["read"],
        vec!["read", "thread"],
        vec![
            "read",
            "thread",
            "--messages",
            "--before",
            "12",
            "--limit",
            "32",
        ],
    ] {
        assert!(
            crate::Args::try_parse_from(["weftd", "workspace"].into_iter().chain(args)).is_ok()
        );
    }
    let old = json!({"Read": {"thread": "thread", "message": "item"}});
    assert!(serde_json::from_value::<Command>(old).is_err());
}

#[test]
fn index_lists_distinct_owned_native_sessions_in_order() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE sessions(id TEXT,title TEXT,timeline TEXT,cli_session TEXT);
                      CREATE TABLE usage_turns(session TEXT,ord INTEGER,at INTEGER);
                      CREATE TABLE pending_history(target TEXT);",
    )?;
    let mut config = Config::default();
    let id = "a".repeat(32);
    config.sessions.insert(id.clone(), serde_json::from_value(json!({
        "id":id,"run_id":"r","archived":false,"project_id":"project","preset_id":"p","root":".","cwd":"."
    }))?);
    config.presets.insert(
        "p".into(),
        serde_json::from_value(json!({
            "id":"p","machine_id":"machine","cli":"codex","created_at":1
        }))?,
    );
    let part = |end: u64, cli: &str, native: Option<&str>| {
        json!({
            "location":{"end":end, "cli":cli, "root":".","cwd":"."}, "native": native,
            "env_id":"private"
        })
    };
    let timeline = json!({"parts":[part(2,"claude",Some("first")),part(4,"claude",Some("first")),
                                 part(6,"codex",None),part(9,"codex",Some("second"))]});
    db.execute(
        "INSERT INTO sessions VALUES(?1,'Example',?2,'active')",
        (&id, timeline.to_string()),
    )?;
    assert_eq!(
        json!(index(&db, &config, &id)?),
        json!({"title":"Example","sessions":[
            {"cli":"claude","id":"first"},{"cli":"codex","id":"second"},{"cli":"codex","id":"active"}
        ]})
    );
    let runs: crate::session::runs::Timeline = serde_json::from_value(timeline)?;
    let fork = runs.prefix(3);
    assert_eq!(fork.parts.len(), 2);
    assert_eq!(fork.parts[1].location.end, 3);
    assert!(fork.parts.iter().all(|part| part.native.is_none()));

    // An imported fork may have lost its local inherited field.
    db.execute("INSERT INTO usage_turns VALUES(?1,4,-1)", [&id])?;
    assert_eq!(
        json!(index(&db, &config, &id)?)["sessions"],
        json!([{"cli":"codex","id":"second"},{"cli":"codex","id":"active"}])
    );
    db.execute("INSERT INTO pending_history VALUES(?1)", [&id])?;
    assert!(local_index(&db, &config, &id, true).is_err());
    assert_eq!(
        local_index(&db, &config, &id, false)?,
        json!({"sessions":null,"unavailable":true})
    );
    Ok(())
}
