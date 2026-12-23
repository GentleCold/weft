//! The daemon's signed control connection to the Worker:
//! announces this machine, receives its configuration and reports session
//! status. Reconnects forever.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use weft_common::relay::{self, Meeting};
use weft_common::VERSION;
use weft_proto::{Cli, DaemonToHub, HubToDaemon, SessionState, PROTOCOL_VERSION};

use crate::node::Node;
use crate::session::Status;
use crate::store::Target;

const PING_EVERY: Duration = Duration::from_secs(20);
/// The hub answers every ping, so this much silence means the link is dead.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(30);

/// What this machine tells the hub about itself, and where it finds it.
pub struct Identity {
    pub meeting: Meeting,
    pub access: crate::access::Access,
    pub token: String,
    pub machine_id: String,
    pub name: String,
    pub clis: Vec<Cli>,
    pub workspace: String,
}

// Long operations finish independently of a particular control socket.
// The Hub deduplicates results by its random request id.
type Activity = tokio::sync::RwLockReadGuard<'static, ()>;
type Answer = (DaemonToHub, Option<Activity>);

fn destination(result: Result<(String, bool), String>) -> (Option<String>, Option<bool>) {
    match result {
        Ok((cwd, restored)) => (Some(cwd), restored.then_some(true)),
        Err(_) => (None, None),
    }
}

// Acquire before spawning. An updater that has committed to a restart
// cannot run a new checkout or copy, even if it is still connected.
fn prepare<F: Future<Output = DaemonToHub> + Send + 'static>(
    answers: &mpsc::UnboundedSender<Answer>,
    request_id: String,
    operation: impl FnOnce(String) -> F + Send + 'static,
) {
    let Ok(active) = weft_common::release::ACTIVITY.try_read() else {
        let _ = answers.send((DaemonToHub::Updating { request_id }, None));
        return;
    };
    let answers = answers.clone();
    tokio::spawn(async move {
        let result = operation(request_id).await;
        let _ = answers.send((result, Some(active)));
    });
}

struct Answers {
    send: mpsc::UnboundedSender<Answer>,
    receive: mpsc::UnboundedReceiver<Answer>,
    recent: VecDeque<(Instant, String)>,
    // Hold through a disconnect until the most recent result was sent.
    pending: Option<Activity>,
    // A lost decision keeps only its writer parked until a fresh Hub
    // configuration resolves the outcome. Never replay an idle acknowledgment.
    archives: HashMap<String, (Instant, oneshot::Sender<()>)>,
}

/// Runs until the process ends.
pub async fn run(
    identity: Identity,
    node: Arc<Node>,
    mut status: mpsc::UnboundedReceiver<Status>,
    local: String,
) {
    // The last status of every session that reported one, replayed on each
    // connect because the hub may have missed changes or restarted.
    node.start_cleanup(identity.meeting.room.clone());
    // An unopened thread has no writer yet. Replay its saved cursors until
    // the first live status replaces them.
    let mut outcomes = node.store().outcomes().await.unwrap_or_else(|error| {
        tracing::warn!(%error, "cannot load thread event cursors");
        Default::default()
    });
    let mut last: HashMap<String, Status> = HashMap::new();
    let (send, receive) = mpsc::unbounded_channel();
    let mut answers = Answers {
        send,
        receive,
        recent: VecDeque::new(),
        pending: None,
        archives: HashMap::new(),
    };
    let mut retry = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        if let Err(err) = connection(
            &identity,
            &node,
            &mut status,
            &mut last,
            &mut outcomes,
            &mut answers,
            &local,
        )
        .await
        {
            tracing::warn!("hub link lost: {err:#}");
        }
        node.clock.online.send_replace(false);
        identity.access.drop_cloud();
        // A connection that held for a while earns a quick retry.
        if started.elapsed() > RETRY_MAX {
            retry = Duration::from_secs(1);
        }
        let wake = Instant::now() + retry;
        retry = (retry * 2).min(RETRY_MAX);
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(wake) => break,
                Some(report) = status.recv() => {
                    last.insert(report.id.clone(), report);
                }
            }
        }
    }
}

async fn connection(
    identity: &Identity,
    node: &Arc<Node>,
    status: &mut mpsc::UnboundedReceiver<Status>,
    last: &mut HashMap<String, Status>,
    outcomes: &mut std::collections::BTreeMap<String, weft_proto::EventMarks>,
    answers: &mut Answers,
    local: &str,
) -> anyhow::Result<()> {
    let mut wire = relay::Control::dial(&identity.meeting.relay).await?;
    let hello = DaemonToHub::Hello {
        room: identity.meeting.room.clone(),
        protocol: PROTOCOL_VERSION,
        token: identity.token.clone(),
        machine_id: identity.machine_id.clone(),
        name: identity.name.clone(),
        os: std::env::consts::OS.to_string(),
        clis: identity.clis.clone(),
        workspace: identity.workspace.clone(),
        version: VERSION.to_string(),
        worktree_discovery: Some(true),
    };
    identity.access.identify(&mut wire, frame(&hello)?).await?;

    // Status goes out only after the first configuration: the hub ignores
    // reports for sessions it has not assigned to this machine.
    // The listener belongs to this control connection. Dropping the
    // connection cancels the listener and its retry timer as one unit.
    let (ready, mut listening) = tokio::sync::watch::channel(false);
    let access = identity.access.clone();
    let listener = relay::listen(
        identity.meeting.clone(),
        identity.machine_id.clone(),
        local.to_owned(),
        move || access.keys(),
        ready,
    );
    tokio::pin!(listener);
    let mut providers = node.profiles.updates();
    let initial = providers.borrow_and_update().clone();
    if let Some(index) = initial {
        wire.tx.send(&frame(&index)?).await?;
    }
    let mut remote = identity.access.remote.outgoing.subscribe();
    let mut links = identity.access.updates();
    // Subscribe before reading the outbox so a concurrent cut cannot
    // fall between the replay and live updates.
    let retired = node.store().retired_links().await?;
    if !retired.is_empty() {
        identity.access.retiring(&retired);
        for batch in retired.chunks(128) {
            wire.tx
                .send(&frame(&DaemonToHub::UpdateLinks {
                    action: weft_proto::LinkAction::Retire,
                    scopes: batch.to_vec(),
                })?)
                .await?;
        }
    }
    // A catalog request belongs to one live connection. Do not replay
    // requests from a previous turn or an earlier Worker after reconnect.
    let (registration, mut catalog) = mpsc::channel::<crate::session::proposal::CatalogRequest>(16);
    let mut deletions = HashMap::<String, crate::session::proposal::CatalogLease>::new();
    let mut registrations = node.clock.registrations.subscribe();
    registrations.mark_changed();
    let mut sent = HashSet::new();
    let mut synced = false;
    let (ready, mut archived) = mpsc::unbounded_channel();
    let answer = &answers.send;
    // Never defer revocation or the silence deadline behind a status replay.
    let (messages, mut inbox) = mpsc::channel(32);
    let incoming = async {
        loop {
            let text = tokio::time::timeout(SILENCE_LIMIT, wire.rx.receive()).await??;
            let Some(text) = text.filter(|s| s != r#"{"type":"pong"}"#) else {
                continue;
            };
            match serde_json::from_str::<HubToDaemon>(&text)? {
                HubToDaemon::RemotePeers { machine, machines } => identity.access.remote.peers(machine, machines),
                HubToDaemon::RemoteRoute { ticket, scope, peer } =>
                    identity.access.remote.route(&identity.machine_id, *ticket, scope, peer),
                HubToDaemon::RemoteClaimed { job, challenge } => identity.access.remote.claimed(&job, &challenge),
                HubToDaemon::RemoteClosed { job, reason } => identity.access.remote.close(&job, reason),
                HubToDaemon::LinksRetired { scopes } => {
                    identity.access.retired(&scopes);
                    node.store().forget_links(scopes);
                }
                HubToDaemon::ThreadEvents { marks } => {
                    node.clock.signals.send_if_modified(|current| {
                        let mut modified = false;
                        for (id, mark) in marks {
                            if current.get(&id) != Some(&mark) {
                                current.insert(id, mark);
                                modified = true;
                            }
                        }
                        modified
                    });
                }
                routes @ HubToDaemon::ThreadRoutes { .. } => {
                    if let HubToDaemon::ThreadRoutes { full: true, links, active, .. } = &routes {
                        crate::reader::peer::reconcile(node, identity.access.clone(), &identity.machine_id, links, active);
                    }
                    identity.access.thread_routes(&identity.machine_id, routes);
                    let permits = identity.access.watch_permits();
                    node.clock.signals.send_if_modified(|current| {
                        let permits = permits.borrow();
                        let keep: std::collections::HashSet<_> = permits.partners()
                            .flat_map(|l| [&l.source.id, &l.target.id])
                            .chain(permits.by_scope.values().filter(|p| p.active && !p.incoming)
                                .map(|p| &p.link.target.id)).collect();
                        let old = current.len();
                        current.retain(|id, _| keep.contains(id));
                        old != current.len()
                    });
                }
                HubToDaemon::Access {
                    isolated,
                    peers,
                    clients,
                    callers,
                    exit,
                } => identity
                    .access
                    .update(isolated, peers, clients, callers, exit),
                HubToDaemon::Rejected { reason } => anyhow::bail!(
                    "the hub refused: {reason}; for revoked credentials, stop and pair with a fresh invitation and --replace-pairing"
                ),
                message => messages
                    .try_send(message)
                    .map_err(|_| anyhow::anyhow!("Hub backlog exceeded"))?,
            }
        }
    };
    let mut ping = tokio::time::interval(PING_EVERY);
    let outgoing = async {
        loop {
            tokio::select! {
                _ = &mut listener, if synced => anyhow::bail!("relay listener stopped"),
                Ok(()) = providers.changed() => {
                    let index = providers.borrow_and_update().clone();
                    if let Some(index) = index {
                        wire.tx.send(&frame(&index)?).await?;
                    }
                }
                next = remote.recv(), if synced => {
                    wire.tx.send(&frame(&next?)?).await?;
                }
                next = links.recv(), if synced => {
                    let (action, scopes) = next?;
                    wire.tx.send(&frame(&DaemonToHub::UpdateLinks { action, scopes })?).await?;
                }
                Ok(()) = listening.changed() => {
                    let listening = *listening.borrow_and_update();
                    wire.tx.send(&frame(&DaemonToHub::RelayReady { listening })?).await?;
                }
                Some(message) = inbox.recv() => {
                    match message {
                        HubToDaemon::ProvidersChecked { request_id, ok } => node.profiles.checked(request_id, ok),
                        HubToDaemon::Welcome { version } => {
                            tracing::info!("connected to the hub (weft {version})");
                        }
                        config @ HubToDaemon::Config { .. } => {
                            node.apply_config(config, &registration);
                            if synced {
                                continue;
                            }
                            // Locally committed copies outlive this socket and even
                            // a crash before the original reply reached the Hub.
                            let store = node.store().clone();
                            let replay = answer.clone();
                            tokio::spawn(async move {
                                match store.unlisted().await {
                                    Ok(rows) => for (target, request_id) in rows {
                                        let _ = replay.send((DaemonToHub::SessionCopied {
                                            request_id, target, ok: true,
                                        }, None));
                                    },
                                    Err(error) => tracing::warn!(%error, "cannot replay copy receipts"),
                                }
                            });
                            answers.archives.clear();
                            synced = true;
                            node.clock.online.send_replace(true);
                            answers.recent.retain(|(at, _)| at.elapsed() < Duration::from_secs(900));
                            for (_, text) in &answers.recent {
                                wire.tx.send(text).await?;
                            }
                            answers.pending = None;
                            while let Ok(report) = status.try_recv() {
                                last.insert(report.id.clone(), report);
                            }
                            let ids = node.session_ids();
                            let config = node.config();
                            outcomes.retain(|id, _| config.sessions.contains_key(id) && !last.contains_key(id));
                            last.retain(|id, _| config.sessions.contains_key(id));
                            for id in ids {
                                // A session that has not reported is not running.
                                if let Some(report) = last.get_mut(&id) {
                                    send_status(&mut wire.tx, report).await?;
                                } else {
                                    wire.tx.send(&frame(&DaemonToHub::SessionStatus {
                                        location: None,
                                        events: outcomes.get(&id).cloned(),
                                        id,
                                        state: SessionState::Idle,
                                        background: false,
                                        through: None,
                                        question_seq: None,
                                    })?).await?;
                                }
                            }
                        }
                        HubToDaemon::ConfirmDeletion { request_id, challenge } => {
                            let live = deletions.get(&request_id).is_some_and(|lease| lease.live());
                            wire.tx.send(&frame(&DaemonToHub::DeletionReady { challenge, live })?).await?;
                        }
                        HubToDaemon::ThreadDeletion { request_id, error } => {
                            if let Some(lease) = deletions.remove(&request_id) {
                                let _ = lease.reply.send(error);
                            }
                        }
                        HubToDaemon::PrepareArchive { request_id, id } => {
                            let (hold, release) = oneshot::channel();
                            answers.archives.insert(request_id.clone(), (Instant::now(), hold));
                            if !node.route_message(&id, crate::session::Cmd::PrepareArchive {
                                request_id: request_id.clone(), ready: ready.clone(), release,
                            }) {
                                let _ = ready.send((request_id, false));
                            }
                        }
                        HubToDaemon::ArchiveSettled { request_id } => {
                            answers.archives.remove(&request_id);
                        }
                        HubToDaemon::InspectRemote { job, challenge, project } => {
                            let control = identity.access.remote.clone();
                            let config = node.config();
                            tokio::spawn(async move {
                                let directory = if config.projects.contains(&project) {
                                    crate::worktree::identity(&project.cwd).await.ok()
                                        .and_then(|identity| crate::remote::directory_key(&identity).ok())
                                } else { None };
                                let _ = control.outgoing.send(DaemonToHub::RemoteDirectory { job, challenge, directory });
                            });
                        }
                        HubToDaemon::PrepareRun { request_id, id, run_id, next, checkout, existing, ticket } => {
                            node.config().preparing.lock().unwrap().insert(next.run_id.clone());
                            let node = node.clone();
                            prepare(answer, request_id, move |request_id| async move {
                                let (cwd, restored) = destination(node.prepare_run(&id, &run_id, *next, checkout,
                                    existing, ticket).await);
                                DaemonToHub::RunPrepared { request_id, cwd, restored }
                            });
                        }
                        HubToDaemon::MakeWorktree { request_id, project_id, cwd, branch, existing } => {
                            let node = node.clone();
                            prepare(answer, request_id, move |request_id| async move {
                                let (cwd, restored) = destination(node.make_worktree(project_id.as_deref().unwrap_or_default(),
                                    &cwd, &branch, existing.as_deref()).await);
                                DaemonToHub::WorktreeMade { request_id, cwd, restored }
                            });
                        }
                        HubToDaemon::DiscardCopy { request_id, target } => {
                            if !node.config().sessions.contains_key(&target) {
                                node.store().reject_copy(target, request_id);
                            }
                        }
                        HubToDaemon::CopySession { request_id, source, target, through } => {
                            let node = node.clone();
                            prepare(answer, request_id, move |request_id| async move {
                                let destination = Target::requested(&target, &request_id, node.store());
                                let ok = node.copy(&source, destination, through).await.is_ok();
                                DaemonToHub::SessionCopied { request_id, target, ok }
                            });
                        }
                        HubToDaemon::ImportSession { request_id, preset_id, cwd, cli_session, target, title } => {
                            let node = node.clone();
                            prepare(answer, request_id, move |request_id| async move {
                                let destination = Target::requested(&target, &request_id, node.store());
                                let ok = node.import(&preset_id, &cwd, &cli_session, destination, title).await.is_ok();
                                DaemonToHub::SessionCopied { request_id, target, ok }
                            });
                        }
                        HubToDaemon::Rejected { .. } | HubToDaemon::Access { .. }
                        | HubToDaemon::RemoteClaimed { .. } | HubToDaemon::RemoteRoute { .. }
                        | HubToDaemon::RemoteClosed { .. }
                        | HubToDaemon::RemotePeers { .. } | HubToDaemon::LinksRetired { .. } | HubToDaemon::ThreadEvents { .. } | HubToDaemon::ThreadRoutes { .. } => unreachable!(),
                    }
                }
                Some(request) = catalog.recv(), if synced => {
                    if let Some(message) = request.into_message(&mut deletions) {
                        wire.tx.send(&frame(&message)?).await?;
                    }
                }
                Ok(()) = registrations.changed(), if synced => {
                    let batch = registrations.borrow_and_update().clone();
                    let config = node.config();
                    sent.retain(|(id, _)| !config.sessions.contains_key(id) && !config.purged.contains(id));
                    for registration in batch.iter() {
                        if !config.sessions.contains_key(&registration.id) && !config.purged.contains(&registration.id)
                            && sent.insert((registration.id.clone(), registration.retire)) {
                            wire.tx.send(&frame(&DaemonToHub::RegisterThread { registration: registration.clone() })?).await?;
                        }
                    }
                }
                Some((request_id, idle)) = archived.recv(), if synced => {
                    if answers.archives.contains_key(&request_id) {
                        wire.tx.send(&frame(&DaemonToHub::ArchiveReady { request_id, idle })?).await?;
                    }
                }
                Some((made, active)) = answers.receive.recv(), if synced => {
                    let text = frame(&made)?;
                    if !matches!(made, DaemonToHub::SessionCopied { ok: true, .. }) {
                        if answers.recent.len() == 32 {
                            answers.recent.pop_front();
                        }
                        answers.recent.push_back((Instant::now(), text.clone()));
                    }
                    answers.pending = active;
                    wire.tx.send(&text).await?;
                    answers.pending = None;
                }
                Some(report) = status.recv() => {
                    let mut latest = last.entry(report.id.clone()).insert_entry(report);
                    if synced {
                        send_status(&mut wire.tx, latest.get_mut()).await?;
                    }
                }
                _ = ping.tick() => {
                    if answers.archives.values().any(|(since, _)| since.elapsed() >= PING_EVERY) {
                        anyhow::bail!("archive decision timed out");
                    }
                    wire.tx.send(r#"{"type":"ping"}"#).await?;
                }
            }
        }
    };
    tokio::select! {
        result = incoming => result,
        result = outgoing => result,
    }
}

async fn send_status(tx: &mut relay::ControlWriter, report: &mut Status) -> anyhow::Result<()> {
    let text = frame(&DaemonToHub::SessionStatus {
        location: report.location.as_deref().cloned(),
        id: report.id.clone(),
        events: report.events.clone(),
        state: report.state,
        background: report.background,
        through: Some(report.through),
        question_seq: report.question_seq,
    })?;
    // Reconnect replays this status if the write fails or is cancelled.
    tx.send(&text).await?;
    report.location = None;
    Ok(())
}

fn frame(message: &DaemonToHub) -> anyhow::Result<String> {
    Ok(serde_json::to_string(message)?)
}
