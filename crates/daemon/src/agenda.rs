//! One timer and one small index for a machine. The session writer alone
//! accepts a wake or finalizes a registration. A disconnect pauses
//! delivery until the Hub confirms the live machine and its current routes.
use std::collections::{BTreeMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use futures_util::{stream, StreamExt};
use jiff::{tz::TimeZone, Timestamp};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use tokio::sync::{oneshot, watch};
use weft_proto::{
    now_ms, Deadline, EventMarks, EventWatch, NextWake, Recurrence, Registration, SendStatus, Wake,
    WakeEvent,
};

use crate::node::Node;
use crate::session::{Cmd, Config};
use crate::store::{json_field, Meta, Store};

pub const MAX_WAKES: usize = 16;
pub(crate) type Index = BTreeMap<String, NextWake>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Creation {
    #[serde(default)]
    pub issued: u64,
    pub enrollment: String,
    pub registration: Registration,
    // Preserve a pending instruction saved before an upgrade for manual
    // review only. New registrations never store or execute one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prompt: String,
    pub directory: crate::worktree::Identity,
    pub root: String,
}

// Registration belongs to one source run and archive revision. A purge
// can arrive without the intervening archive ever reaching this daemon.
pub(crate) fn hold(request: &Registration, config: &Config) -> bool {
    if request.retire {
        return config.sessions.contains_key(&request.id);
    }
    config.purged.contains(&request.source)
        || config.sessions.get(&request.source).is_some_and(|source| {
            source.archived
                || source.archive_revision != request.archive_seen
                || source.run_id != request.run_id
        })
}

impl Creation {
    pub fn held_instruction(&self) -> Option<weft_proto::Queued> {
        if self.prompt.is_empty() {
            return None;
        }
        use weft_proto::{MessageRoute, Queued, SendMode, SendStatus};
        let request = &self.registration;
        Some(Queued {
            revision: weft_common::new_id(),
            id: receipt_id(&request.id),
            text: self.prompt.clone(),
            attachments: vec![],
            route: Some(MessageRoute {
                source: Some(request.source.clone()),
                mode: SendMode::Queue,
                wake_at: None,
            }),
            notify: None,
            delivery: Some(SendStatus::Review),
            effort: None,
            reply: None,
        })
    }
}

pub fn check_text(text: &str) -> Result<()> {
    ensure!(
        !text.trim().is_empty() && text.len() <= 6144 && !text.contains('\0'),
        "provide an instruction of at most 6144 bytes"
    );
    Ok(())
}

pub fn recurrence(cron: String, zone: Option<String>) -> Result<Recurrence> {
    let zone = match zone {
        Some(zone) => zone,
        None => TimeZone::try_system()?
            .iana_name()
            .context("specify an IANA time zone")?
            .to_owned(),
    };
    ensure!(
        cron.len() <= 128
            && zone.len() <= 80
            && cron.split_ascii_whitespace().count() == 5
            && cron
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || b" */,-".contains(&ch)),
        "expected five cron fields and an IANA time zone"
    );
    Ok(Recurrence { cron, zone })
}

pub fn next(repeat: &Recurrence, after: u64) -> Result<u64> {
    let cursor = Timestamp::from_millisecond(after.try_into()?)?.in_tz(&repeat.zone)?;
    let cron = repeat.cron.parse::<croner::Cron>()?;
    let date = cron.find_next_occurrence(&cursor, false)?;
    let at = date.timestamp().as_millisecond().try_into()?;
    ensure!(at > after, "expected a future occurrence");
    Ok(at)
}

pub fn deadline(at: u64, repeat: Option<Recurrence>) -> Result<Deadline> {
    let now = now_ms();
    let at = match &repeat {
        Some(pattern) => {
            recurrence(pattern.cron.clone(), Some(pattern.zone.clone()))?;
            next(pattern, now)?
        }
        None => {
            ensure!(
                at > now && at <= 253_402_300_799_999,
                "choose a future date"
            );
            at
        }
    };
    Ok(Deadline { at, repeat })
}

/// A restored archive or a new enrollment must never inherit the power
/// to run code on a schedule. Retain instructions for individual review.
pub fn disarm(meta: &mut Meta) {
    meta.timeline.events = None;
    meta.timeline.ready_wake = None;
    meta.timeline.wake_paths.clear();
    for wake in &mut meta.wakes {
        wake.resume = None;
        wake.run_id.clear();
        wake.id = weft_common::new_id();
        wake.revision = weft_common::new_id();
    }
    for entry in &mut meta.queue {
        if entry.route.as_ref().is_some_and(|r| r.wake_at.is_some()) {
            entry.delivery = Some(weft_proto::SendStatus::Review);
            entry.revision = weft_common::new_id();
            entry.notify = None;
        }
    }
}

/// Called only when opening the live database. Establish the new owner
/// and pause earlier instructions in the same transaction, before startup.
pub fn bind(db: &mut rusqlite::Connection, room: &str) -> Result<()> {
    let tx = db.transaction()?;
    if !tx
        .prepare("SELECT 1 FROM schedule_owner WHERE room=?1")?
        .exists([room])?
    {
        let mut rows = tx.prepare(
            "SELECT id,wakes,queue,timeline FROM sessions WHERE wakes != '[]' OR queue != '[]'",
        )?;
        let mut save =
            tx.prepare("UPDATE sessions SET wakes=?2,queue=?3,timeline=?4 WHERE id=?1")?;
        let mut items = rows.query([])?;
        while let Some(row) = items.next()? {
            let mut meta = Meta {
                wakes: json_field(row, 1)?,
                queue: json_field(row, 2)?,
                timeline: json_field(row, 3)?,
                ..Meta::default()
            };
            disarm(&mut meta);
            save.execute(rusqlite::params![
                row.get::<_, String>(0)?,
                serde_json::to_string(&meta.wakes)?,
                serde_json::to_string(&meta.queue)?,
                serde_json::to_string(&meta.timeline)?,
            ])?;
        }
        tx.execute("DELETE FROM schedule_owner", [])?;
        tx.execute("INSERT INTO schedule_owner VALUES (?1)", [room])?;
    }
    tx.commit()?;
    Ok(())
}

// Retain dates and routing only. Full instructions belong to the
// session writer, even when many thousands of plans are present.
#[derive(Deserialize)]
struct Date {
    at: u64,
}

#[derive(Deserialize)]
struct Alarm {
    watch: Option<EventWatch>,
    revision: String,
    run_id: String,
    when: Date,
    problem: Option<String>,
}

struct Entry {
    wakes: Vec<Alarm>,
    ready: Option<String>,
    registration: Option<Registration>,
    linked: bool,
}

impl Store {
    pub(crate) async fn outcomes(&self) -> Result<Signals> {
        self.read(|db| {
            let mut stmt = db.prepare(
                "SELECT id,json_extract(timeline,'$.events') FROM sessions
                 WHERE json_type(timeline,'$.events')='object'",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, json_field(row, 1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    async fn pending(&self, ids: Option<Vec<String>>) -> Result<BTreeMap<String, Entry>> {
        let enrollment = self.enrollment.clone();
        self.read(move |db| {
            let mut sql = String::from(
                "SELECT id,wakes,coalesce(json_extract(creation,'$.registration'),'null'),
                    json_extract(timeline,'$.ready_wake'),
                    instr(queue,'@{') OR instr(queue,'\"source\":\"')
                FROM sessions WHERE (wakes != '[]' OR creation IS NOT NULL OR queue != '[]')
                  AND (creation IS NULL OR json_extract(creation,'$.enrollment')=?1)",
            );
            if ids.is_some() {
                sql.push_str(" AND id IN (SELECT value FROM json_each(?2))");
            }
            let filter = ids.map(|ids| serde_json::to_string(&ids)).transpose()?;
            let params = std::iter::once(&*enrollment).chain(filter.as_deref());
            let mut statement = db.prepare(&sql)?;
            let rows = statement.query_map(rusqlite::params_from_iter(params), |row| {
                Ok((
                    row.get(0)?,
                    Entry {
                        wakes: json_field(row, 1)?,
                        registration: json_field(row, 2)?,
                        ready: row.get(3)?,
                        linked: row.get(4)?,
                    },
                ))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub async fn registrations(&self) -> Result<BTreeMap<String, Registration>> {
        let enrollment = self.enrollment.clone();
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT id,json_extract(creation,'$.registration')
                FROM sessions WHERE creation IS NOT NULL AND json_extract(creation,'$.enrollment')=?1",
            )?;
            let rows = stmt.query_map([&*enrollment], |row| Ok((row.get(0)?, json_field(row, 1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub async fn wakes(&self, id: String) -> Result<Vec<Wake>> {
        self.read(move |db| {
            Ok(db
                .query_row("SELECT wakes FROM sessions WHERE id=?1", [id], |row| {
                    json_field(row, 0)
                })
                .optional()?
                .unwrap_or_default())
        })
        .await
    }
}

type Signals = BTreeMap<String, EventMarks>;

fn advanced(watch: &EventWatch, marks: &Signals) -> bool {
    let seq = |m: &EventMarks| match watch.event {
        WakeEvent::Complete => m.complete,
        WakeEvent::Failed => m.failed,
        WakeEvent::Stopped => m.stopped,
        WakeEvent::Input => m.input,
    };
    let mut changed = 0;
    for (id, before) in &watch.sources {
        let Some(after) = marks.get(id) else {
            return false;
        };
        if before.run != after.run || before.archive != after.archive {
            return false;
        }
        changed += usize::from(seq(after) > seq(before));
    }
    changed != 0 && (!watch.all || changed == watch.sources.len())
}

#[test]
fn event_barriers_only_consume_fresh_matching_cursors() {
    let baseline = EventMarks {
        run: "a".into(),
        archive: 1,
        complete: 2,
        failed: 0,
        stopped: 0,
        input: 0,
    };
    let mut marks = Signals::from([("a".into(), baseline.clone()), ("b".into(), baseline)]);
    let mut watch = EventWatch {
        event: WakeEvent::Complete,
        sources: marks.clone(),
        scopes: BTreeMap::new(),
        all: true,
        repeat: true,
    };
    assert!(!advanced(&watch, &marks));
    marks.get_mut("a").unwrap().complete += 1;
    assert!(!advanced(&watch, &marks));
    watch.all = false;
    assert!(advanced(&watch, &marks));
    watch.all = true;
    marks.get_mut("b").unwrap().complete += 1;
    assert!(advanced(&watch, &marks));
    watch.sources.clone_from(&marks);
    assert!(!advanced(&watch, &marks));
    watch.all = false;
    marks.get_mut("a").unwrap().complete += 1;
    marks.get_mut("a").unwrap().archive += 1;
    assert!(!advanced(&watch, &marks));
}

pub(super) fn triggered(watch: &EventWatch, marks: &Signals, config: &Config, owner: &str) -> bool {
    if !advanced(watch, marks) {
        return false;
    }
    watch.sources.iter().all(|(id, source)| {
        watch
            .scopes
            .get(id)
            .is_some_and(|scope| crate::reader::peer::watching(config, owner, id, scope, source))
    })
}

#[derive(Default)]
pub struct Clock {
    pub signals: watch::Sender<Signals>,
    pub online: watch::Sender<bool>,
    pub registrations: watch::Sender<Arc<Vec<Registration>>>,
    pub index: watch::Sender<Arc<Index>>,
}

#[derive(Clone)]
pub enum Due {
    First,
    Resume(String),
    Wake(String),
}

impl Clock {
    // An archived writer ignores Sent. It can stay open across restoration,
    // so loading receipts only at writer startup can miss the outcome.
    async fn restored(node: &Node, previous: &Config, current: &Config) -> Result<()> {
        if current.archive_serial == 0 {
            return Ok(());
        }
        let sources: Vec<_> = current
            .sessions
            .values()
            .filter(|s| {
                !s.archived
                    && s.archive_revision != 0
                    && previous.sessions.get(&s.id).is_none_or(|old| {
                        old.archived || old.archive_revision != s.archive_revision
                    })
            })
            .map(|s| s.id.clone())
            .collect();
        if sources.is_empty() {
            return Ok(());
        }
        for (source, thread, status) in node.store().creation_receipts(sources).await? {
            let listed = current.sessions.contains_key(&thread);
            if (listed && status == SendStatus::Review)
                || (!listed && current.purged.contains(&thread) && status == SendStatus::Failed)
            {
                node.wake_at(
                    &source,
                    current.archive_serial,
                    Cmd::Sent {
                        id: receipt_id(&thread),
                        thread,
                        status,
                    },
                );
            }
        }
        Ok(())
    }

    pub async fn run(node: Arc<Node>, mut config: watch::Receiver<Arc<Config>>) {
        let clock = &node.clock;
        let mut status = clock.online.subscribe();
        let mut signals = clock.signals.subscribe();
        let mut changed = node.store().agenda.subscribe();
        let mut jobs = BTreeMap::new();
        let mut retry = HashSet::new();
        let mut full = true;
        let mut dirty = HashSet::new();
        let mut previous = Arc::new(Config::default());
        loop {
            use tokio::sync::broadcast::error::TryRecvError;
            loop {
                match changed.try_recv() {
                    Ok(Some(id)) => {
                        dirty.insert(id);
                    }
                    Ok(None) | Err(TryRecvError::Lagged(_)) => full = true,
                    Err(_) => break,
                }
            }
            if full || !dirty.is_empty() {
                let changed = (!full).then(|| dirty.iter().cloned().collect());
                match node.store().pending(changed).await {
                    Ok(rows) => {
                        if full {
                            jobs = rows;
                            retry.clear();
                        } else {
                            for id in &dirty {
                                jobs.remove(id);
                                retry.remove(id);
                            }
                            jobs.extend(rows);
                        }
                        full = false;
                        dirty.clear();
                    }
                    Err(error) => {
                        tracing::warn!(%error, "cannot read scheduled work");
                        tokio::time::sleep(Duration::from_secs(10)).await;
                        continue;
                    }
                }
            }
            let current = config.borrow_and_update().clone();
            if !Arc::ptr_eq(&previous, &current) {
                if let Err(error) = Self::restored(&node, &previous, &current).await {
                    tracing::warn!(%error, "cannot check thread creation receipts");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    continue;
                }
                previous = current.clone();
            }
            let online = *status.borrow_and_update();
            signals.mark_unchanged();
            let mut index = Index::new();
            let mut registrations = Vec::new();
            let mut due = Vec::new();
            let now = now_ms();
            let mut until = u64::MAX;
            for (id, job) in &jobs {
                // A closed writer may have durable work. Have that writer
                // disarm it even if nobody opens the thread before restart.
                if current.purged.contains(id) {
                    continue;
                }
                let listed = current.sessions.contains_key(id);
                if job
                    .registration
                    .as_ref()
                    .is_some_and(|request| hold(request, &current))
                    || listed
                        && (job.linked || current.archived_since(id, 0))
                        && node.needs_archive_check(id, current.archive_serial)
                {
                    // Use the same bounded workers and retry delay as wakes.
                    // A local hold needs no network connection.
                    due.push((id, None));
                    continue;
                }
                if let Some(created) = &job.registration {
                    if !listed {
                        // Only the Hub knows whether a previous send committed.
                        // Replay the original revision, never the restored one.
                        if created.remote.is_some()
                            || created.retire
                            || current.available_session(&created.source, true).is_ok()
                        {
                            registrations.push(created.clone());
                        }
                        continue;
                    }
                    if current.available_session(id, true).is_ok() {
                        due.push((id, Some(Due::First)));
                    }
                }
                if let Some(ready) = &job.ready {
                    if current.available_session(id, true).is_ok() {
                        due.push((id, Some(Due::Resume(ready.clone()))));
                    }
                }
                if job.wakes.is_empty() {
                    continue;
                }
                let Ok(spec) = current.available_session(id, false) else {
                    continue;
                };
                let mut active = job
                    .wakes
                    .iter()
                    .filter(|wake| {
                        !spec.needs_access && wake.run_id == spec.run_id && wake.problem.is_none()
                    })
                    .peekable();
                let paused = active.peek().is_none();
                let earliest = active
                    .filter(|wake| {
                        wake.watch
                            .as_ref()
                            .is_none_or(|w| triggered(w, &signals.borrow(), &current, id))
                    })
                    .min_by_key(|wake| wake.when.at);
                let mut digest = DefaultHasher::new();
                for wake in &job.wakes {
                    wake.revision.hash(&mut digest);
                }
                index.insert(
                    id.clone(),
                    NextWake {
                        paused: Some(paused),
                        at: earliest
                            .filter(|w| w.watch.is_none())
                            .map(|wake| wake.when.at),
                        revision: format!("{:x}", digest.finish()),
                        count: job.wakes.len() as u32,
                    },
                );
                if let Some(wake) = earliest {
                    if wake.when.at <= now {
                        due.push((id, Some(Due::Wake(wake.revision.clone()))));
                    } else {
                        until = until.min(wake.when.at);
                    }
                }
            }
            if **clock.index.borrow() != index {
                clock.index.send_replace(Arc::new(index));
            }
            if **clock.registrations.borrow() != registrations {
                clock.registrations.send_replace(Arc::new(registrations));
            }
            if !due.is_empty() {
                let mut ready = Vec::new();
                for (id, action) in due {
                    if !online && action.is_some() {
                        continue;
                    }
                    if retry.contains(id) {
                        until = until.min(now + 15_000);
                    } else {
                        ready.push((id.clone(), action));
                    }
                }
                // One slow writer cannot hold up the other threads. A
                // timeout never retries the same revision within a writer.
                let completed = stream::iter(ready)
                    .map(|(id, action)| async {
                        let work = async {
                            if let Some(action) = action {
                                let (done, result) = oneshot::channel();
                                node.wake(&id, Cmd::Due { action, done });
                                result.await.unwrap_or(false)
                            } else {
                                // A hold at the same cursor signals success through
                                // the store notification. Back off if no write lands.
                                let advance = node.needs_archive_check(&id, current.archive_serial);
                                node.check_archives(&id).await;
                                advance && !node.needs_archive_check(&id, current.archive_serial)
                            }
                        };
                        let ok = tokio::time::timeout(Duration::from_secs(5), work).await;
                        (id, matches!(ok, Ok(true)))
                    })
                    .buffer_unordered(8);
                tokio::pin!(completed);
                while let Some((id, ok)) = completed.next().await {
                    if ok {
                        dirty.insert(id);
                    } else {
                        retry.insert(id);
                        until = until.min(now + 15_000);
                    }
                }
                if !dirty.is_empty() {
                    continue;
                }
            }
            // Re-check wall time after system sleep and clock corrections.
            // With an empty agenda there is no periodic task.
            let wait = Duration::from_millis(until.saturating_sub(now_ms()).min(30_000));
            tokio::select! {
                _ = config.changed() => { retry.clear(); }
                _ = status.changed() => { retry.clear(); }
                _ = signals.changed() => { retry.clear(); }
                change = changed.recv() => match change {
                    Ok(Some(id)) => { dirty.insert(id); }
                    _ => full = true,
                },
                _ = tokio::time::sleep(wait), if (online || !retry.is_empty()) && until != u64::MAX => { retry.clear(); }
            }
        }
    }
}

pub fn receipt_id(id: &str) -> String {
    format!("thread-{id}")
}
