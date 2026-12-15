use std::collections::{BTreeMap, HashSet};

use weft_proto::{now_ms, HubToClient, Session, SessionState};

use super::{Hub, Inner};
use crate::store::{BOTS, MACHINES, PROJECTS, SESSIONS};

pub(super) enum Action {
    Recycle,
    Restore,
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

    /// Validate the complete selection under the same lock and commit it
    /// once. A bot and a project can both include the same conversation.
    pub(super) fn purge(
        &self,
        entries: BTreeMap<String, u64>,
        confirmed: Option<Vec<String>>,
    ) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let changed = "the recycle bin changed; check before deleting";
        let current: BTreeMap<_, _> = inner
            .machines
            .values()
            .flat_map(|m| m.trash.clone())
            .collect();
        if entries.is_empty()
            || (confirmed.is_some() && current != entries)
            || entries.iter().any(|(id, at)| current.get(id) != Some(at))
        {
            return Err(changed);
        }
        let affected = |s: &Session| {
            [&s.id, &s.project_id, &s.bot_id]
                .iter()
                .any(|id| entries.contains_key(*id))
        };
        let targets: Vec<_> = inner.sessions.values().filter(|s| affected(s)).collect();
        if let Some(ids) = confirmed {
            let expected: HashSet<_> = ids.into_iter().collect();
            if targets.len() != expected.len() || targets.iter().any(|s| !expected.contains(&s.id))
            {
                return Err(changed);
            }
        }
        if targets
            .iter()
            .any(|s| matches!(s.state, SessionState::Running | SessionState::NeedsInput))
            || inner.waiting.values().any(|job| {
                affected(&job.session)
                    || job
                        .session
                        .forked_from
                        .as_ref()
                        .is_some_and(|id| entries.contains_key(id))
            })
        {
            return Err("stop running sessions before deleting");
        }
        let mut machines: BTreeMap<_, _> = inner
            .machines
            .values()
            .filter(|m| m.trash.keys().any(|id| entries.contains_key(id)))
            .map(|m| (m.id.clone(), m.clone()))
            .collect();
        let mut records = Vec::new();
        for s in targets {
            let owner = inner.machine_of(&s.bot_id).ok_or(changed)?;
            let m = machines.get_mut(&owner).ok_or(changed)?;
            m.trash.remove(&s.id);
            m.purged.push(s.id.clone());
            records.push((SESSIONS, s.id.clone()));
        }
        for m in machines.values_mut() {
            m.trash.retain(|id, _| !entries.contains_key(id));
            m.project_order.retain(|id| !entries.contains_key(id));
        }
        for id in entries.into_keys() {
            if inner.projects.contains_key(&id) {
                records.push((PROJECTS, id));
            } else if inner.bots.contains_key(&id) {
                records.push((BOTS, id));
            }
        }
        self.store
            .purge(machines.values().cloned().collect(), records.clone())?;
        for (kind, id) in records {
            match kind {
                SESSIONS => {
                    inner.sessions.remove(&id);
                    inner.last_event.remove(&id);
                    self.emit(HubToClient::SessionDeleted { id });
                }
                PROJECTS => {
                    inner.projects.remove(&id);
                    self.emit(HubToClient::ProjectDeleted { id });
                }
                BOTS => {
                    inner.bots.remove(&id);
                    self.emit(HubToClient::BotDeleted { id });
                }
                _ => unreachable!(),
            }
        }
        for (id, machine) in machines {
            inner.machines.insert(id.clone(), machine.clone());
            self.push_config(&inner, &id);
            self.emit(HubToClient::MachineChanged { machine });
        }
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
        }
        self.store.commit(MACHINES, &owner, &machine)?;
        inner.machines.insert(owner.clone(), machine.clone());
        self.push_config(&inner, &owner);
        self.emit(HubToClient::MachineChanged { machine });
        Ok(())
    }
}
