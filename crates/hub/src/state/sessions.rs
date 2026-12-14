//! Sessions: how one is created, forked, taken over from a CLI, changed by
//! its machine's reports and deleted.

use std::sync::Arc;

use weft_common::new_id;
use weft_proto::{now, Effort, HubToClient, HubToDaemon, Session, SessionState};

use super::{Hub, Inner, Reply};
use crate::store::SESSIONS;

/// A session a client asked for that is created once its machine has done
/// its part: made the worktree, or copied the conversation it begins with.
pub(super) struct Waiting {
    machine_id: String,
    /// The session as it will be. The directory of a worktree comes with
    /// the machine's answer.
    pub(super) session: Session,
    /// The client's own id for its request, and where the answer goes.
    request_id: String,
    reply: Reply,
}

impl Hub {
    /// Applies a status report from a daemon.
    pub fn session_status(
        self: &Arc<Self>,
        machine_id: &str,
        id: &str,
        state: SessionState,
        title: Option<String>,
    ) {
        {
            let inner = self.inner.lock().unwrap();
            let owner = inner
                .sessions
                .get(id)
                .and_then(|s| inner.machine_of(&s.bot_id));
            if owner.as_deref() != Some(machine_id) {
                return;
            }
        }
        let (mut moved, mut wants_look) = (false, false);
        self.update_session(id, |s| {
            if s.state != state {
                moved = true;
                // A turn that ends, fails or stops to ask is worth a look. A
                // daemon that reconnects and reports idle is not.
                let was_busy = matches!(s.state, SessionState::Running | SessionState::NeedsInput);
                let needs_look = matches!(state, SessionState::NeedsInput | SessionState::Error);
                if needs_look || (was_busy && state == SessionState::Idle) {
                    s.unread = true;
                    wants_look = true;
                }
                s.state = state;
                s.updated_at = now();
            }
            if let (Some(title), false) = (title, s.named) {
                s.title = title;
            }
        });
        if !moved {
            return;
        }
        let event = {
            let mut inner = self.inner.lock().unwrap();
            inner.events += 1;
            let event = inner.events;
            inner.last_event.insert(id.to_string(), event);
            event
        };
        if wants_look {
            self.notify_later(id, event);
        }
    }

    /// A machine's answer about the worktree a new session waits for.
    pub fn worktree_made(
        &self,
        machine_id: &str,
        request_id: &str,
        cwd: Option<String>,
        error: Option<String>,
    ) {
        let made = cwd.ok_or_else(|| error.unwrap_or_else(|| "no worktree was made".to_string()));
        self.machine_answered(machine_id, request_id, made.map(Some));
    }

    /// A machine's answer about the copy a fork waits for.
    pub fn session_copied(&self, machine_id: &str, request_id: &str, error: Option<String>) {
        self.machine_answered(machine_id, request_id, error.map_or(Ok(None), Err));
    }

    /// Creates the session that waited for a machine's answer to
    /// `request_id`, or tells the client why there is none. `done` carries
    /// the directory the machine put the session in, if it chose one.
    fn machine_answered(
        &self,
        machine_id: &str,
        request_id: &str,
        done: Result<Option<String>, String>,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let asked = inner
            .waiting
            .get(request_id)
            .is_some_and(|waiting| waiting.machine_id == machine_id);
        if !asked {
            return;
        }
        let Some(mut waiting) = inner.waiting.remove(request_id) else {
            return;
        };
        let made = match done {
            // The bot may have been deleted while the machine worked.
            Ok(_)
                if !inner.bots.contains_key(&waiting.session.bot_id)
                    || !inner.projects.contains_key(&waiting.session.project_id) =>
            {
                Err("unknown bot".to_string())
            }
            Ok(cwd) => {
                if let Some(cwd) = cwd {
                    if waiting.session.cwd == cwd {
                        waiting.session.worktree = None;
                    }
                    waiting.session.cwd = cwd;
                }
                self.add_session(&mut inner, waiting.session)
            }
            Err(problem) => Err(problem),
        };
        answer(&waiting.reply, waiting.request_id, made);
    }

    /// Creates an empty session for a bot and answers `reply` with its id.
    /// It works in the directory of the bot's project. With `worktree`, the
    /// project's machine first checks that branch out in a worktree of its
    /// own, and the session is created when the machine has answered.
    pub(super) fn create_session(
        &self,
        request_id: String,
        bot_id: String,
        project_id: String,
        worktree: Option<String>,
        reply: &Reply,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let project = inner.projects.get(&project_id).filter(|project| {
            !inner.hidden(&project.machine_id, &[&project_id, &bot_id])
                && inner
                    .bots
                    .get(&bot_id)
                    .is_some_and(|bot| bot.machine_id == project.machine_id)
        });
        let Some(project) = project else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let (machine_id, cwd) = (project.machine_id.clone(), project.cwd.clone());
        let automatic = worktree.is_none();
        let branch = worktree.unwrap_or_else(|| format!("weft/{}", new_id()));
        let waiting = Waiting {
            machine_id,
            session: new_session(bot_id, project_id, cwd.clone(), Some(branch.clone())),
            request_id,
            reply: reply.clone(),
        };
        ask_machine(&mut inner, waiting, "make a worktree", |request_id| {
            HubToDaemon::MakeWorktree {
                automatic,
                request_id,
                cwd,
                branch,
            }
        });
    }

    /// Forks session `id` and answers `reply` with the id of the fork: a
    /// session of the same bot in the same directory, under the same title.
    /// It is created when the machine has copied the conversation, which
    /// the machine refuses in the middle of a turn.
    pub(super) fn fork_session(&self, request_id: String, id: &str, reply: &Reply) {
        let mut inner = self.inner.lock().unwrap();
        let Some(source) = inner
            .sessions
            .get(id)
            .filter(|session| !inner.recycled(session))
            .cloned()
        else {
            return answer(reply, request_id, Err("unknown session".to_string()));
        };
        let Some(machine_id) = inner.machine_of(&source.bot_id) else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        // A fork in a worktree shares it: the last of the two to be deleted
        // takes the worktree with it.
        let session = Session {
            needs_access: source.needs_access,
            forked_from: Some(source.id),
            title: source.title,
            named: source.named,
            model: source.model,
            effort: source.effort,
            ..new_session(
                source.bot_id,
                source.project_id,
                source.cwd,
                source.worktree,
            )
        };
        let (source, target) = (id.to_string(), session.id.clone());
        let waiting = Waiting {
            machine_id,
            session,
            request_id,
            reply: reply.clone(),
        };
        ask_machine(&mut inner, waiting, "fork a session", |request_id| {
            HubToDaemon::CopySession {
                request_id,
                source,
                target,
            }
        });
    }

    /// Creates a session of bot `bot_id` that goes on with `cli_session`,
    /// a conversation the bot's CLI keeps on the machine by itself, and
    /// answers `reply` with its id. It is created when the machine has
    /// stored what was said in it.
    pub(super) fn import_session(
        &self,
        request_id: String,
        bot_id: String,
        project_id: String,
        cli_session: String,
        title: String,
        reply: &Reply,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let project = inner.projects.get(&project_id).filter(|project| {
            !inner.hidden(&project.machine_id, &[&project_id, &bot_id])
                && inner
                    .bots
                    .get(&bot_id)
                    .is_some_and(|bot| bot.machine_id == project.machine_id)
        });
        let Some(project) = project else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let (machine_id, cwd) = (project.machine_id.clone(), project.cwd.clone());
        let title = title.trim().to_string();
        let mut session = new_session(bot_id.clone(), project_id, cwd.clone(), None);
        session.title = title.clone();
        session.worktree = Some(format!("weft/{}", session.id));
        let target = session.id.clone();
        let waiting = Waiting {
            machine_id,
            session,
            request_id,
            reply: reply.clone(),
        };
        ask_machine(
            &mut inner,
            waiting,
            "open its CLI's sessions",
            |request_id| HubToDaemon::ImportSession {
                request_id,
                bot_id,
                cwd,
                cli_session,
                target,
                title,
            },
        );
    }

    /// Adds a session and tells its machine and every client.
    fn add_session(&self, inner: &mut Inner, mut session: Session) -> Result<String, String> {
        if let Some(bot) = inner.bots.get(&session.bot_id) {
            session.effort = bot.cli.effort(session.effort);
        }
        let id = session.id.clone();
        self.store.commit(SESSIONS, &id, &session)?;
        inner.sessions.insert(id.clone(), session.clone());
        if let Some(machine_id) = inner.machine_of(&session.bot_id) {
            self.push_config(inner, &machine_id);
        }
        self.emit(HubToClient::SessionChanged { session });
        Ok(id)
    }

    pub(super) fn confirm_access(&self, id: &str) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let mut session = inner.sessions.get(id).ok_or("unknown session")?.clone();
        let machine = inner.machine_of(&session.bot_id).ok_or("unknown bot")?;
        session.needs_access = false;
        self.store.commit(SESSIONS, id, &session)?;
        inner.sessions.insert(id.to_owned(), session.clone());
        self.push_config(&inner, &machine);
        self.emit(HubToClient::SessionChanged { session });
        Ok(())
    }

    /// Sets the model and effort of a session's next turns and
    /// tells its machine.
    pub(super) fn tune_session(&self, id: &str, model: Option<String>, effort: Option<Effort>) {
        let model = model
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let effort = {
            let inner = self.inner.lock().unwrap();
            inner
                .sessions
                .get(id)
                .and_then(|session| inner.bots.get(&session.bot_id))
                .and_then(|bot| bot.cli.effort(effort))
        };
        self.update_session(id, |session| {
            session.model = model;
            session.effort = effort;
        });
        let inner = self.inner.lock().unwrap();
        let machine_id = inner
            .sessions
            .get(id)
            .and_then(|session| inner.machine_of(&session.bot_id));
        if let Some(machine_id) = machine_id {
            self.push_config(&inner, &machine_id);
        }
    }

    pub(super) fn update_session(&self, id: &str, change: impl FnOnce(&mut Session)) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.get_mut(id) else {
            return;
        };
        let before = session.clone();
        change(session);
        if *session == before {
            return;
        }
        let session = session.clone();
        self.store.put(SESSIONS, &session.id, &session);
        self.emit(HubToClient::SessionChanged { session });
    }
}

/// A session that has not had a turn.
fn new_session(
    bot_id: String,
    project_id: String,
    cwd: String,
    worktree: Option<String>,
) -> Session {
    Session {
        needs_access: false,
        id: new_id(),
        project_id,
        bot_id,
        cwd,
        worktree,
        forked_from: None,
        title: String::new(),
        named: false,
        pinned: false,
        archived: false,
        model: None,
        effort: None,
        state: SessionState::Idle,
        unread: false,
        created_at: now(),
        updated_at: now(),
    }
}

/// Answers a client's `CreateSession`, `ForkSession` or `ImportSession`.
fn answer(reply: &Reply, request_id: String, made: Result<String, String>) {
    let (session_id, error) = match made {
        Ok(id) => (Some(id), None),
        Err(error) => (None, Some(error)),
    };
    let _ = reply.send(HubToClient::SessionCreated {
        request_id,
        session_id,
        error,
    });
}

fn ask_machine(
    inner: &mut Inner,
    waiting: Waiting,
    purpose: &str,
    ask: impl FnOnce(String) -> HubToDaemon,
) {
    let Some((_, daemon)) = inner.daemons.get(&waiting.machine_id) else {
        let problem = format!("the machine is offline; it has to be online to {purpose}");
        return answer(&waiting.reply, waiting.request_id, Err(problem));
    };
    let asked = new_id();
    if daemon.send(ask(asked.clone())).is_err() {
        return answer(
            &waiting.reply,
            waiting.request_id,
            Err("the machine went offline".to_string()),
        );
    }
    inner.waiting.insert(asked, waiting);
}

/// Fails the sessions that wait for a machine whose connection is gone: its
/// answer cannot arrive any more.
pub(super) fn abandon(inner: &mut Inner, machine_id: &str) {
    let lost: Vec<String> = inner
        .waiting
        .iter()
        .filter(|(_, waiting)| waiting.machine_id == machine_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in lost {
        if let Some(waiting) = inner.waiting.remove(&id) {
            let problem = "the machine went offline before it answered";
            answer(&waiting.reply, waiting.request_id, Err(problem.to_string()));
        }
    }
}
