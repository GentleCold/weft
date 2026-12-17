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
    /// Ask to start an independent thread in a registered local project.
    Create {
        /// A project name or id. Defaults to this thread's project.
        #[arg(long)]
        project: Option<String>,
        #[command(flatten)]
        start: Start,
    },
    /// Ask to branch the visible discussion, sharing the checkout unless specified.
    Fork {
        #[command(flatten)]
        start: Start,
    },
    /// Ask to continue this thread later. Choose one of --after, --at or --cron.
    Wake {
        text: String,
        /// A delay such as 30m, 2h or 1d.
        #[arg(long, group="when", required_unless_present_any=["at","cron"])]
        after: Option<String>,
        /// A date and time with offset (RFC 3339).
        #[arg(long, group = "when")]
        at: Option<String>,
        /// A five-field calendar schedule, e.g. "0 9 * * 1-5".
        #[arg(long, group = "when")]
        cron: Option<String>,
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
    /// Notify a thread explicitly linked with @{ID!} for this turn.
    Send {
        thread: String,
        text: String,
        #[arg(long, default_value="steer", value_parser=["steer","queue","interrupt"])]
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
    /// List available notes and their current versions.
    Notes,
    /// Read the note of a thread, optionally at a specific version.
    Note {
        thread: Option<String>,
        #[arg(long)]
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
                1200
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
        .header(
            "x-weft-turn",
            std::env::var("WEFT_SEND_TOKEN").unwrap_or_default(),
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
        if let Some(error) = serde_json::from_str::<Value>(&body)?["error"].as_str() {
            anyhow::bail!("{error}");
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
    let proof = request
        .headers()
        .get("x-weft-turn")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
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
    let command = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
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
    let mut targets = Vec::new();
    if matches!(command, Command::Send { .. } | Command::Threads) {
        let run = config
            .available_session(&id, true)
            .map_err(|_| StatusCode::FORBIDDEN)?
            .run_id
            .clone();
        if let Command::Send {
            thread,
            text,
            mode,
            key,
        } = command
        {
            let mode =
                serde_json::from_value(Value::String(mode)).map_err(|_| StatusCode::BAD_REQUEST)?;
            let (reply, result) = tokio::sync::oneshot::channel();
            node.tell(
                &id,
                config.issued(&id),
                Cmd::Dispatch(dispatch::Request {
                    proof,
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
        let (reply, result) = tokio::sync::oneshot::channel();
        node.tell(&id, config.issued(&id), Cmd::Targets { run, proof, reply });
        targets = result.await.unwrap_or_default();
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
    let mut value = if let Some(other) = remote {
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
                let grant = marker
                    .as_ref()
                    .and_then(|m| links.remote.get(m))
                    .or_else(|| links.remote.get(&other))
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
        node.store()
            .read(move |db| answer(&db, &snapshot, &id, command))
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?
    };
    let latest = node.config();
    // Lists, individual passages and shared notes were authorized against
    // the same snapshot. Do not return stale context after an archive.
    if (!local && online.has_changed().unwrap_or(true))
        || latest.archive_serial != config.archive_serial
        || latest
            .reader
            .as_ref()
            .and_then(|r| r.check(&token, &latest))
            .is_none()
    {
        return Err(StatusCode::FORBIDDEN);
    }
    // A notification grant is independent of read access. Expose only
    // the already-mentioned id unless the user also authorized reading.
    if let Some(list) = value.as_array_mut() {
        for target in targets {
            if latest.sessions.contains_key(&target)
                && latest.available_session(&target, true).is_err()
            {
                continue;
            }
            if let Some(item) = list.iter_mut().find(|item| item["id"] == target) {
                item["notify"] = Value::Bool(true);
            } else {
                list.push(json!({"id":target, "notify":true, "read":false}));
            }
        }
    }
    Ok(Json(value))
}

#[derive(Default)]
struct References {
    threads: BTreeSet<String>,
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
    (suffix.is_empty() || suffix == "!" || message || version).then_some((id, suffix))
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
    const STALE: &str = "A referenced thread is archived or unavailable. Remove the mention or restore the thread and send again.";
    if notify.is_some_and(|map| {
        map.iter()
            .any(|(id, run)| !visible(config, owner, prompt, &format!("{id}!"), issued, Some(run)))
    }) {
        return Err("A notification target changed. Review it and send again.");
    }
    let mut found = Vec::new();
    for value in markers(text)? {
        if !visible(config, owner, prompt, value, issued, None) {
            return Err(STALE);
        }
        if !value
            .strip_suffix('!')
            .is_some_and(|id| id.len() == 32 && notify.is_none_or(|map| !map.contains_key(id)))
        {
            found.push(value.to_owned());
        }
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
    run: Option<&String>,
) -> bool {
    let Some((id, _)) = target(marker) else {
        return false;
    };
    if config.sessions.contains_key(id) {
        config
            .available_at(id, issued, true)
            .is_ok_and(|s| run.is_none_or(|key| key == &s.run_id))
    } else {
        peer::outgoing(config, owner, prompt, marker)
            .is_some_and(|grant| run.is_none_or(|key| key == grant.run()))
    }
}

fn references(db: &Connection, config: &Config, owner: &str) -> Result<References> {
    let mut allowed = References::default();
    allowed.threads.insert(owner.to_owned());
    let mut stmt = db.prepare(
        "SELECT id,json_extract(body,'$.references') FROM items
        WHERE session=?1 AND parent IS NULL AND body LIKE '{\"kind\":\"user\"%'
        AND instr(body,',\"references\":[')>0",
    )?;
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
            if suffix == "!" {
                continue;
            }
            if !config.sessions.contains_key(id) {
                if let Some(grant) = peer::outgoing(config, owner, &prompt, &value) {
                    allowed.remote.insert(value, grant);
                }
                continue;
            }
            if config.available_session(id, true).is_err() {
                continue;
            }
            if let Some(key) = suffix.strip_prefix('#') {
                allowed.messages.insert((id.into(), key.into()));
            } else if let Some(version) = suffix.strip_prefix('~') {
                allowed.versions.insert((id.into(), version.parse()?));
            } else {
                allowed.threads.insert(id.to_owned());
            }
        }
    }
    Ok(allowed)
}

fn answer(db: &Connection, config: &Config, owner: &str, command: Command) -> Result<Value> {
    let scope = config
        .available_session(owner, true)
        .map_err(anyhow::Error::msg)?;
    let allowed = |thread: Option<String>, message: Option<&str>| -> Result<String> {
        let id = thread.unwrap_or_else(|| owner.into());
        if id != owner {
            let links = references(db, config, owner)?;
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
            let links = references(db, config, owner)?;
            for id in links.threads {
                let s = &config.sessions[&id];
                let title: Option<String> = db
                    .query_row(
                        "SELECT substr(title,1,512) FROM sessions WHERE id=?1",
                        [&id],
                        |row| row.get(0),
                    )
                    .optional()?;
                out.push(json!({"id": id, "current": id == owner, "project": s.root,
                    "directory": s.cwd, "branch": s.worktree, "title": if s.title.is_empty() {
                        title.as_deref().unwrap_or("")
                    } else { &s.title }}));
            }
            for (marker, grant) in links.remote {
                let (id, scope) = target(&marker).context("invalid marker")?;
                out.push(json!({"id":id, "machine":grant.machine(), "read":scope.is_empty(), "marker":marker}));
            }
            Ok(Value::Array(out))
        }
        Command::Notes | Command::Note { .. } => {
            let references = references(db, config, owner)?;
            let mut notes = notebook::list(db)?;
            notes.retain(|n| {
                config.available_session(&n.thread, true).is_ok()
                    && (references.threads.contains(&n.thread)
                        || n.projects.contains(&scope.project_id))
            });
            if let Command::Note { thread, version } = command {
                let target = thread.as_deref().unwrap_or(owner);
                ensure!(
                    notes.iter().any(|n| n.thread == target)
                        || version
                            .is_some_and(|n| references.versions.contains(&(target.into(), n))),
                    "no accessible note"
                );
                let note = notebook::read(db, target, version)?;
                return Ok(json!({"version":note.version, "text":note.text}));
            }
            Ok(json!(notes
                .iter()
                .map(|n| json!({"thread":n.thread, "title":n.title, "version":n.version}))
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
