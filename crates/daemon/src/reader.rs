//! Local companion for a running harness. A capability is valid
//! for one thread and run on this daemon. It has no Hub or provider rights.
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::{extract::State, http::StatusCode, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::hmac;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use weft_proto::{Passage, ReadThread, SessionSpec};

use crate::notebook;
use crate::search::Needle;
use crate::session::{dispatch, proposal, Cmd, Config};

pub(crate) mod peer;

#[derive(clap::Args, Serialize, Deserialize)]
pub struct Options {
    /// Include the source thread ID for on-demand lookup. No history is copied.
    #[arg(long)]
    pub reference: bool,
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
    #[arg(long)]
    pub prompt: String,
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
        /// Registered project name or ID. Defaults to the general directory.
        #[arg(long)]
        project: Option<String>,
        #[arg(last = true, required = true, num_args=1..)]
        argv: Vec<String>,
    },
    /// Start an independent thread in a registered project.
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
pub enum Command {
    #[command(flatten)]
    Propose(Action),
    /// List schedules of the current thread.
    Wakes,
    /// Show the current thread and explicit references, with stable ids.
    Threads,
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
    /// Read recent messages or one message by id.
    Read {
        thread: Option<String>,
        #[arg(long)]
        message: Option<String>,
        #[arg(long)]
        before: Option<u32>,
        #[arg(long)]
        offset: Option<u32>,
        #[arg(long)]
        limit: Option<u32>,
    },
    /// Search a single thread and return matching excerpts.
    Search {
        text: String,
        #[arg(long)]
        thread: Option<String>,
        #[arg(long)]
        before: Option<u32>,
    },
    /// List available thread notes.
    Notes,
    /// Read a thread note, or a specific note marker returned by weft threads.
    Note {
        thread: Option<String>,
        #[arg(skip)]
        #[serde(skip)]
        version: Option<u32>,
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
    let mut command = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
    if let Command::Note {
        thread: Some(marker),
        version,
    } = &mut command
    {
        if let Some((id, suffix)) = target(marker) {
            if let Some(raw) = suffix.strip_prefix('~') {
                *version = Some(raw.parse().map_err(|_| StatusCode::BAD_REQUEST)?);
                marker.truncate(id.len());
            }
        }
    }
    // A disconnected daemon still owns this run's history. Only a live
    // Hub can confirm that another thread hasn't been archived.
    let local = match &command {
        Command::Read { thread, .. }
        | Command::Search { thread, .. }
        | Command::Note { thread, .. } => thread.as_ref().is_none_or(|target| target == &id),
        Command::Wakes => true,
        _ => false,
    };
    let online = node.clock.online.subscribe();
    if !local && !*online.borrow() {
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
        let (reply, result) = tokio::sync::oneshot::channel();
        node.tell(
            &id,
            config.issued(&id),
            Cmd::Propose(Box::new(proposal::Request {
                run,
                proof: request_proof,
                label,
                action,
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
    let snapshot = config.clone();
    let remote = match &command {
        Command::Read { thread, .. }
        | Command::Search { thread, .. }
        | Command::Note { thread, .. } => thread
            .as_ref()
            .filter(|id| !config.sessions.contains_key(*id))
            .cloned(),
        _ => None,
    };
    let owner = id.clone();
    let mut local_links = BTreeMap::new();
    let value = if let Some(other) = remote {
        let (grant, op) = node
            .store()
            .read(move |db| {
                let links = references(&db, &snapshot, &id)?;
                let (marker, op) = match command {
                    Command::Read {
                        message,
                        before,
                        offset,
                        limit,
                        ..
                    } => (
                        message.as_ref().map(|key| format!("{other}#{key}")),
                        peer::Operation::Read(ReadThread {
                            message,
                            before,
                            offset,
                            limit,
                            search: None,
                        }),
                    ),
                    Command::Search { text, before, .. } => (
                        None,
                        peer::Operation::Read(ReadThread {
                            search: Some(text),
                            before,
                            ..Default::default()
                        }),
                    ),
                    Command::Note { version, .. } => (
                        version.map(|v| format!("{other}~{v}")),
                        peer::Operation::Note(version),
                    ),
                    _ => anyhow::bail!("unavailable command"),
                };
                let exact = marker.as_ref().and_then(|m| links.remote.get(m));
                let grant = if matches!(op, peer::Operation::Note(Some(_))) {
                    exact
                } else {
                    exact.or_else(|| links.remote.get(&other))
                }
                .context("no reference")?;
                Ok((grant.clone(), op))
            })
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        grant
            .request(node, op)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?
    } else {
        let (value, guards) = node
            .store()
            .read(move |db| {
                let mut links = read_scope(&db, &snapshot, &id, &command, local)?;
                if let Command::Read {
                    thread: Some(target),
                    ..
                }
                | Command::Search {
                    thread: Some(target),
                    ..
                }
                | Command::Note {
                    thread: Some(target),
                    ..
                } = &command
                {
                    links.local.retain(|key, _| key == target);
                }
                let value = answer(&db, &snapshot, &id, command, &links)?;
                Ok((value, links.local))
            })
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        local_links = guards;
        value
    };
    let latest = node.config();
    // Lists, individual passages and shared notes were authorized against
    // the same snapshot. Do not return stale context after an archive.
    if (!local && online.has_changed().unwrap_or(true))
        || latest.archive_serial != config.archive_serial
        || local_links.iter().any(|(id, scope)| {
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
    Ok(Json(value))
}

#[derive(Default)]
struct References {
    threads: BTreeSet<String>,
    local: BTreeMap<String, String>,
    messages: BTreeSet<(String, String)>,
    versions: BTreeSet<(String, u32)>,
    remote: BTreeMap<String, peer::Grant>,
}

fn target(value: &str) -> Option<(&str, &str)> {
    let (id, suffix) = value.split_at_checked(32)?;
    if !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let message = suffix.strip_prefix('#').is_some_and(|key| {
        !key.is_empty()
            && key.len() <= 512
            && !key.contains(['{', '}'])
            && !key.contains(char::is_whitespace)
    });
    let version = suffix.strip_prefix('~').is_some_and(|n| {
        n.parse::<u32>()
            .is_ok_and(|v| v > 0 && v <= 8192 && v.to_string() == n)
    });
    (suffix.is_empty() || message || version).then_some((id, suffix))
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
        let rest = &text[at + 2..];
        let end = rest.bytes().take(546).position(|b| b == b'}')?;
        let value = &rest[..end];
        target(value).map(|_| (at, value))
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
    let Some((id, _)) = target(marker) else {
        return false;
    };
    if config.sessions.contains_key(id) {
        config.readable_session(id).is_ok_and(|s| {
            if s.needs_access || s.archive_revision > issued {
                return false;
            }
            if !s.archived && (owner == id || marker != id) {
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

fn read_scope(
    db: &Connection,
    config: &Config,
    owner: &str,
    command: &Command,
    local: bool,
) -> Result<References> {
    if local
        && !matches!(
            command,
            Command::Note {
                version: Some(_),
                ..
            }
        )
    {
        return Ok(References {
            threads: BTreeSet::from([owner.into()]),
            ..Default::default()
        });
    }
    references(db, config, owner)
}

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
            let Some((id, suffix)) = target(&value) else {
                continue;
            };
            if !config.sessions.contains_key(id) {
                if let Some(grant) = peer::outgoing(config, owner, &prompt, &value) {
                    allowed.remote.insert(value, grant);
                }
                continue;
            }
            if !config.readable_session(id).is_ok_and(|s| !s.needs_access) {
                continue;
            }
            if config.sessions[id].archived || suffix.is_empty() && !allowed.threads.contains(id) {
                let scope = peer::scope(owner, &prompt, &value);
                if !peer::read_only(config, owner, id, &scope) {
                    continue;
                }
                allowed.local.insert(id.into(), scope);
                if suffix.is_empty() {
                    allowed.threads.insert(id.into());
                }
            }
            if let Some(key) = suffix.strip_prefix('#') {
                allowed.messages.insert((id.into(), key.into()));
            } else if let Some(version) = suffix.strip_prefix('~') {
                allowed.versions.insert((id.into(), version.parse()?));
            }
        }
    }
    Ok(allowed)
}

fn answer(
    db: &Connection,
    config: &Config,
    owner: &str,
    command: Command,
    links: &References,
) -> Result<Value> {
    let scope = config
        .available_session(owner, true)
        .map_err(anyhow::Error::msg)?;
    let allowed = |thread: Option<String>, message: Option<&str>| -> Result<String> {
        let id = thread.unwrap_or_else(|| owner.into());
        if id != owner {
            ensure!(
                links.threads.contains(&id)
                    || message
                        .is_some_and(|key| links.messages.contains(&(id.clone(), key.into()))),
                "thread not referenced"
            );
        }
        Ok(id)
    };
    match command {
        Command::Send { .. } | Command::Propose(_) => {
            anyhow::bail!("delivery requires a live author")
        }
        Command::Wakes => {
            let data = db.query_row("SELECT wakes FROM sessions WHERE id=?1", [owner], |r| {
                r.get::<_, String>(0)
            })?;
            let entries: Vec<weft_proto::Wake> = serde_json::from_str(&data)?;
            let mut output = Vec::with_capacity(entries.len());
            for wake in entries {
                let mut row = serde_json::to_value(&wake)?;
                let reason = wake.problem.as_deref().or_else(|| {
                    (wake.run_id != scope.run_id)
                        .then_some("Review this wake in the current workspace.")
                });
                row["paused"] = json!(reason.is_some());
                if let Some(reason) = reason {
                    row["problem"] = json!(reason);
                }
                output.push(row);
            }
            Ok(Value::Array(output))
        }
        Command::Read {
            thread,
            message,
            before,
            offset,
            limit,
        } => {
            let id = allowed(thread, message.as_deref())?;
            let read = ReadThread {
                message,
                before,
                offset,
                limit,
                search: None,
            };
            Ok(json!(passages(db, &id, read)?))
        }
        Command::Search {
            text,
            thread,
            before,
        } => {
            let read = ReadThread {
                search: Some(text),
                before,
                ..Default::default()
            };
            Ok(json!(passages(db, &allowed(thread, None)?, read)?))
        }
        Command::Threads => {
            let mut out = Vec::new();
            let partners = peer::partners(config, owner);
            for id in &links.threads {
                let s = &config.sessions[id];
                let title: Option<String> = db
                    .query_row(
                        "SELECT substr(title,1,512) FROM sessions WHERE id=?1",
                        [&id],
                        |row| row.get(0),
                    )
                    .optional()?;
                out.push(json!({"id": id, "current": id == owner, "project": s.root,
                    "machine": config.presets.get(&s.preset_id).map(|p| &p.machine_id),
                    "run": s.run_id, "read": true, "notify": partners.contains_key(id),
                    "directory": s.cwd, "branch": s.worktree, "title": if s.title.is_empty() {
                        title.as_deref().unwrap_or("")
                    } else { &s.title }}));
            }
            let passages = links
                .messages
                .iter()
                .map(|(id, key)| (id, format!("{id}#{key}")))
                .chain(
                    links
                        .versions
                        .iter()
                        .map(|(id, version)| (id, format!("{id}~{version}"))),
                );
            for (id, marker) in passages {
                if links.threads.contains(id) {
                    continue;
                }
                let s = &config.sessions[id];
                out.push(json!({"id":id, "machine":config.presets.get(&s.preset_id).map(|p| &p.machine_id),
                    "run":s.run_id, "read":false, "marker":marker, "notify":false}));
            }
            for (marker, grant) in &links.remote {
                let (id, scope) = target(marker).context("invalid marker")?;
                out.push(
                    json!({"id":id, "machine":grant.machine(), "run": grant.run(),
                    "read":scope.is_empty(), "marker":marker, "notify":partners.contains_key(id)}),
                );
            }
            Ok(Value::Array(out))
        }
        Command::Notes | Command::Note { .. } => {
            let mut notes = notebook::list(db)?;
            notes.retain(|n| {
                config
                    .readable_session(&n.thread)
                    .is_ok_and(|s| !s.needs_access)
                    && links.threads.contains(&n.thread)
            });
            if let Command::Note { thread, version } = command {
                let target = thread.as_deref().unwrap_or(owner);
                ensure!(
                    match version {
                        None => notes.iter().any(|n| n.thread == target),
                        Some(n) => links.versions.contains(&(target.into(), n)),
                    },
                    "no accessible note"
                );
                let note = notebook::read(db, target, version)?;
                return Ok(json!({"text":note.text}));
            }
            Ok(json!(notes
                .iter()
                .map(|n| json!({"thread":n.thread, "title":n.title}))
                .collect::<Vec<_>>()))
        }
    }
}

/// Seek by ordinal, only decoding matching top-level messages. The default
/// page and each excerpt are bounded even for a many-megabyte answer.
fn passages(db: &Connection, id: &str, read: ReadThread) -> Result<Vec<Passage>> {
    scan(db, id, read, || Ok(()))
}

pub(crate) fn scan(
    db: &Connection,
    id: &str,
    read: ReadThread,
    check: impl Fn() -> Result<()>,
) -> Result<Vec<Passage>> {
    ensure!(!crate::store::pending_history(db, id)?, "incomplete thread");
    let limit = read.limit.unwrap_or(8).clamp(1, 32) as usize;
    let offset = read.offset.unwrap_or(0) as usize;
    let needle = read
        .search
        .as_deref()
        .map(|v| Needle::new(v).context("empty search"))
        .transpose()?;
    // A separate plan for exact references avoids scanning a long thread
    // backwards. Filter known tool rows before touching their payloads.
    let (index, filter) = if read.message.is_some() {
        ("message_position", "h.id=?3")
    } else {
        ("session_rows", "?3 IS NULL")
    };
    let mut stmt = db.prepare(&format!(
        "SELECT h.id,h.ord,h.at,json_extract(i.body,'$.kind')='user' AND json_extract(i.body,'$.route.wake_at') IS NULL,
                json_extract(i.body,'$.text'),json_extract(i.body,'$.route.source')
         FROM item_outline h INDEXED BY {index} CROSS JOIN items i USING(session,ord)
         WHERE h.session=?1 AND h.ord < ?2 AND h.parent IS NULL AND {filter}
           AND (h.kind IN ('user','agent') OR (h.kind IS NULL AND json_extract(i.body,'$.kind') IN ('user','agent')))
         ORDER BY h.ord DESC"
    ))?;
    let mut rows = stmt.query(params![id, read.before.unwrap_or(u32::MAX), read.message])?;
    let mut out = Vec::new();
    loop {
        check()?;
        let Some(row) = rows.next()? else { break };
        let raw = row.get::<_, String>(4)?;
        let (text, more) = if let Some(needle) = &needle {
            let Some(excerpt) = needle.excerpt(&raw) else {
                continue;
            };
            (excerpt, true)
        } else {
            let mut chars = raw.chars().skip(offset);
            let text: String = chars
                .by_ref()
                .take(if read.message.is_some() { 32768 } else { 4096 })
                .collect();
            (text, chars.next().is_some())
        };
        let source = row.get::<_, Option<String>>(5)?;
        out.push(Passage {
            id: row.get(0)?,
            ordinal: row.get(1)?,
            at: row.get::<_, i64>(2)? as u64,
            user: source.is_none() && row.get(3)?,
            source,
            text,
            more,
        });
        if out.len() >= limit {
            break;
        }
    }
    out.reverse();
    Ok(out)
}

#[test]
fn local_fixed_note_reads_only_the_exact_submitted_reference() -> Result<()> {
    let db = Connection::open_in_memory()?;
    notebook::schema(&db)?;
    db.execute_batch("CREATE TABLE items(session TEXT,id TEXT,parent TEXT,body TEXT);")?;
    let owner = "1".repeat(32);
    let mut config = Config::default();
    config.sessions.insert(owner.clone(), serde_json::from_value(json!({
        "id": owner, "run_id":"r","archived":false,"project_id":"project","preset_id":"preset","root":".","cwd":"."
    }))?);
    let read = |version| {
        let command = Command::Note {
            thread: Some(owner.clone()),
            version: Some(version),
        };
        let links = read_scope(&db, &config, &owner, &command, true)?;
        answer(&db, &config, &owner, command, &links)
    };
    for base in 0..2 {
        notebook::edit(
            &db,
            &owner,
            &weft_proto::NoteEdit {
                base,
                start: 0,
                remove: 0,
                insert: "saved".into(),
                source: None,
            },
            5,
        )?;
    }
    assert!(read(1).is_err());
    let body = json!({"kind":"user","references":[format!("{owner}~1")]});
    db.execute(
        "INSERT INTO items VALUES(?1,'prompt',NULL,?2)",
        params![owner, body.to_string()],
    )?;
    assert_eq!(read(1)?["text"], "saved");
    assert!(read(2).is_err());
    Ok(())
}
