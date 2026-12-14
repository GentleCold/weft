use std::collections::HashSet;

use weft_proto::{now_ms, HubToClient, Session, SessionState};

use super::{Hub, Inner};
use crate::store::{BOTS, MACHINES, PROJECTS, SESSIONS};

pub(super) enum Action {
    Recycle,
    Restore,
    Purge(u64),
}

impl Inner {
    pub(super) fn hidden(&self, machine: &str, ids: &[&str]) -> bool {
        self.machines
            .get(machine)
            .is_some_and(|machine| ids.iter().any(|id| machine.trash.contains_key(*id)))
    }

    pub(super) fn recycled(&self, session: &Session) -> bool {
        self.bots.get(&session.bot_id).is_some_and(|bot| {
            self.hidden(
                &bot.machine_id,
                &[&session.id, &session.bot_id, &session.project_id],
            )
        })
    }
}

impl Hub {
    pub(super) fn order_projects(
        &self,
        machine_id: &str,
        ids: Vec<String>,
        reply: &super::Reply,
    ) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let mut expected: HashSet<_> = inner
            .projects
            .values()
            .filter(|project| {
                project.machine_id == machine_id && !inner.hidden(machine_id, &[&project.id])
            })
            .map(|project| &project.id)
            .collect();
        if ids.len() != expected.len() || !ids.iter().all(|id| expected.remove(id)) {
            if let Some(machine) = inner.machines.get(machine_id) {
                let _ = reply.send(HubToClient::MachineChanged {
                    machine: machine.clone(),
                });
            }
            return Err("the directory list changed; try reordering again");
        }
        let machine = inner
            .machines
            .get_mut(machine_id)
            .ok_or("unknown machine")?;
        machine.project_order = ids;
        self.store.put(MACHINES, machine_id, machine);
        self.emit(HubToClient::MachineChanged {
            machine: machine.clone(),
        });
        Ok(())
    }

    pub(super) fn recycle(&self, id: &str, action: Action) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let owner = inner
            .projects
            .get(id)
            .map(|project| project.machine_id.clone())
            .or_else(|| inner.machine_of(id))
            .or_else(|| {
                inner
                    .sessions
                    .get(id)
                    .and_then(|session| inner.machine_of(&session.bot_id))
            })
            .ok_or("unknown item")?;
        let mut machine = inner.machines.get(&owner).ok_or("unknown machine")?.clone();
        let affected = |session: &Session| {
            session.id == id || session.bot_id == id || session.project_id == id
        };
        if !matches!(action, Action::Restore)
            && (inner.sessions.values().any(|session| {
                affected(session)
                    && matches!(
                        session.state,
                        SessionState::Running | SessionState::NeedsInput
                    )
            }) || inner.waiting.values().any(|pending| {
                affected(&pending.session) || pending.session.forked_from.as_deref() == Some(id)
            }))
        {
            return Err("stop running sessions before deleting");
        }
        match action {
            Action::Recycle => {
                machine.trash.entry(id.to_owned()).or_insert_with(now_ms);
            }
            Action::Restore => {
                machine.trash.remove(id);
            }
            Action::Purge(at) => {
                if machine.trash.remove(id) != Some(at) {
                    return Err("this item changed in the recycle bin; check before deleting");
                }
                let mut records = Vec::new();
                let sessions: Vec<_> = inner
                    .sessions
                    .values()
                    .filter(|session| affected(session))
                    .map(|session| session.id.clone())
                    .collect();
                for session in &sessions {
                    machine.trash.remove(session);
                    records.push((SESSIONS, session.clone()));
                }
                machine.purged.extend(sessions.iter().cloned());
                if inner.projects.contains_key(id) {
                    records.push((PROJECTS, id.to_owned()));
                    machine.project_order.retain(|project| project != id);
                }
                if inner.bots.contains_key(id) {
                    records.push((BOTS, id.to_owned()));
                }
                self.store.purge(&machine, records)?;
                for session in sessions {
                    inner.sessions.remove(&session);
                    inner.last_event.remove(&session);
                    self.emit(HubToClient::SessionDeleted { id: session });
                }
                if inner.projects.remove(id).is_some() {
                    self.emit(HubToClient::ProjectDeleted { id: id.to_owned() });
                }
                if inner.bots.remove(id).is_some() {
                    self.emit(HubToClient::BotDeleted { id: id.to_owned() });
                }
            }
        }
        if !matches!(action, Action::Purge(_)) {
            self.store.commit(MACHINES, &owner, &machine)?;
        }
        inner.machines.insert(owner.clone(), machine.clone());
        self.push_config(&inner, &owner);
        self.emit(HubToClient::MachineChanged { machine });
        Ok(())
    }
}
