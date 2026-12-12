//! Sessions: how one is created, forked, changed by its machine's reports
//! and deleted.

use std::sync::Arc;

use weft_common::new_id;
use weft_proto::{now, HubToClient, HubToDaemon, Session, SessionState};

use super::{Hub, Inner, Reply};
use crate::store::SESSIONS;

/// A session a client asked for that is created once its machine has done
/// its part: made the worktree, or copied the session this one forks.
pub(super) struct Waiting {
    machine_id: String,
    /// The session as it will be. The directory of a worktree comes with
    /// the machine's answer.
    session: Session,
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
                .and_then(|s| inner.bots.get(&s.bot_id))
                .map(|b| b.machine_id.as_str());
            if owner != Some(machine_id) {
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
            if let Some(title) = title {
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
            Ok(_) if !inner.bots.contains_key(&waiting.session.bot_id) => {
                Err("unknown bot".to_string())
            }
            Ok(cwd) => {
                if let Some(cwd) = cwd {
                    waiting.session.cwd = cwd;
                }
                Ok(self.add_session(&mut inner, waiting.session))
            }
            Err(problem) => Err(problem),
        };
        answer(&waiting.reply, waiting.request_id, made);
    }

    /// Creates an empty session for a bot and answers `reply` with its id.
    /// It works in `cwd`, or in the bot's directory. With `worktree`, the
    /// bot's machine first checks that branch out in a worktree of its own,
    /// and the session is created when the machine has answered.
    pub(super) fn create_session(
        &self,
        request_id: String,
        bot_id: String,
        cwd: Option<String>,
        worktree: Option<String>,
        reply: &Reply,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let Some(bot) = inner.bots.get(&bot_id) else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let machine_id = bot.machine_id.clone();
        let cwd = cwd
            .map(|cwd| cwd.trim().to_string())
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or_else(|| bot.cwd.clone());
        let Some(branch) = worktree.map(|branch| branch.trim().to_string()) else {
            let id = self.add_session(&mut inner, new_session(bot_id, cwd, None));
            return answer(reply, request_id, Ok(id));
        };
        let Some((_, daemon)) = inner.daemons.get(&machine_id) else {
            let problem = "the machine is offline; it has to be online to make a worktree";
            return answer(reply, request_id, Err(problem.to_string()));
        };
        let asked = new_id();
        let _ = daemon.send(HubToDaemon::MakeWorktree {
            request_id: asked.clone(),
            cwd: cwd.clone(),
            branch: branch.clone(),
        });
        inner.waiting.insert(
            asked,
            Waiting {
                machine_id,
                session: new_session(bot_id, cwd, Some(branch)),
                request_id,
                reply: reply.clone(),
            },
        );
    }

    /// Forks session `id` and answers `reply` with the id of the fork: a
    /// session of the same bot in the same directory, under the same title.
    /// It is created when the machine has copied the conversation, which
    /// the machine refuses in the middle of a turn.
    pub(super) fn fork_session(&self, request_id: String, id: &str, reply: &Reply) {
        let mut inner = self.inner.lock().unwrap();
        let Some(source) = inner.sessions.get(id).cloned() else {
            return answer(reply, request_id, Err("unknown session".to_string()));
        };
        let Some(machine_id) = inner.bots.get(&source.bot_id).map(|b| b.machine_id.clone()) else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let Some((_, daemon)) = inner.daemons.get(&machine_id) else {
            let problem = "the machine is offline; it has to be online to fork a session";
            return answer(reply, request_id, Err(problem.to_string()));
        };
        // A fork in a worktree shares it: the last of the two to be deleted
        // takes the worktree with it.
        let session = Session {
            forked_from: Some(source.id),
            title: source.title,
            ..new_session(source.bot_id, source.cwd, source.worktree)
        };
        let asked = new_id();
        let _ = daemon.send(HubToDaemon::CopySession {
            request_id: asked.clone(),
            source: id.to_string(),
            target: session.id.clone(),
        });
        inner.waiting.insert(
            asked,
            Waiting {
                machine_id,
                session,
                request_id,
                reply: reply.clone(),
            },
        );
    }

    /// Adds a session and tells its machine and every client.
    fn add_session(&self, inner: &mut Inner, session: Session) -> String {
        let machine_id = inner.bots[&session.bot_id].machine_id.clone();
        let id = session.id.clone();
        self.store.put(SESSIONS, &id, &session);
        inner.sessions.insert(id.clone(), session.clone());
        self.push_config(inner, &machine_id);
        self.emit(HubToClient::SessionChanged { session });
        id
    }

    pub(super) fn delete_session(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.remove(id) else {
            return;
        };
        inner.last_event.remove(id);
        self.store.delete(SESSIONS, id);
        if let Some(machine_id) = inner
            .bots
            .get(&session.bot_id)
            .map(|b| b.machine_id.clone())
        {
            self.push_config(&inner, &machine_id);
        }
        self.emit(HubToClient::SessionDeleted { id: id.to_string() });
    }

    pub(super) fn update_session(&self, id: &str, change: impl FnOnce(&mut Session)) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.get_mut(id) else {
            return;
        };
        let before = (
            session.title.clone(),
            session.state,
            session.unread,
            session.updated_at,
        );
        change(session);
        let after = (
            session.title.clone(),
            session.state,
            session.unread,
            session.updated_at,
        );
        if before == after {
            return;
        }
        let session = session.clone();
        self.store.put(SESSIONS, &session.id, &session);
        self.emit(HubToClient::SessionChanged { session });
    }
}

/// A session that has not had a turn.
fn new_session(bot_id: String, cwd: String, worktree: Option<String>) -> Session {
    Session {
        id: new_id(),
        bot_id,
        cwd,
        worktree,
        forked_from: None,
        title: String::new(),
        state: SessionState::Idle,
        unread: false,
        created_at: now(),
        updated_at: now(),
    }
}

/// Answers a client's `CreateSession` or `ForkSession`.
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
