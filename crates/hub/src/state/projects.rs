use std::collections::HashMap;

use serde_json::Value;
use weft_common::new_id;
use weft_proto::{now, Bot, BotInput, HubToClient, Project, ProjectInput, AVATARS};

use super::{Hub, Inner};
use crate::store::{Store, BOTS, PROJECTS, SESSIONS};

impl Inner {
    /// The machine a bot's sessions run on.
    pub(super) fn machine_of(&self, bot_id: &str) -> Option<String> {
        let bot = self.bots.get(bot_id)?;
        Some(bot.machine_id.clone())
    }
}

/// Reads the stored projects and bots. A bot stored before there were
/// projects names its own machine and directory: it is put in a project for
/// that directory, shared with the other bots that work there.
pub(super) fn load(store: &Store, inner: &mut Inner) -> anyhow::Result<()> {
    for project in store.load::<Project>(PROJECTS)? {
        inner.projects.insert(project.id.clone(), project);
    }
    let mut migrate = Vec::new();
    let mut legacy = HashMap::new();
    let mut permissions = HashMap::new();
    for stored in store.load::<Value>(SESSIONS)? {
        let permission = stored["permission"].as_str().map(|mode| mode != "full");
        let mut session: weft_proto::Session = serde_json::from_value(stored)?;
        if session.state != weft_proto::SessionState::Error {
            session.state = weft_proto::SessionState::Idle;
        }
        permissions.insert(session.id.clone(), permission);
        inner.sessions.insert(session.id.clone(), session);
    }
    for mut stored in store.load::<Value>(BOTS)? {
        if stored.get("model").is_none()
            || stored.get("project_id").is_some()
            || stored.get("cwd").is_some()
        {
            migrate.push(stored["id"].as_str().unwrap_or_default().to_string());
        }
        if stored.get("project_id").is_none() && stored.get("cwd").is_none() {
            let bot: Bot = serde_json::from_value(stored)?;
            inner.bots.insert(bot.id.clone(), bot);
            continue;
        }
        if stored.get("project_id").is_none() {
            let field = |name: &str| stored[name].as_str().unwrap_or_default().to_string();
            let (machine_id, cwd) = (field("machine_id"), field("cwd"));
            let home = inner
                .projects
                .values()
                .find(|project| project.machine_id == machine_id && project.cwd == cwd)
                .map(|project| project.id.clone());
            let project_id = match home {
                Some(id) => id,
                None => {
                    let project = Project {
                        id: new_id(),
                        name: name_of(&cwd),
                        machine_id,
                        cwd,
                        created_at: stored["created_at"].as_u64().unwrap_or_else(now),
                    };
                    store.put_now(PROJECTS, &project.id, &project)?;
                    inner.projects.insert(project.id.clone(), project.clone());
                    project.id
                }
            };
            stored["project_id"] = Value::String(project_id);
        }
        let project_id = stored["project_id"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let project = inner
            .projects
            .get(&project_id)
            .ok_or_else(|| anyhow::anyhow!("bot has no project"))?;
        stored["machine_id"] = Value::String(project.machine_id.clone());
        let model = stored["model"].clone();
        let effort = stored
            .get_mut("effort")
            .map(Value::take)
            .unwrap_or_default();
        let restricted = stored["permission"] != "full";
        let bot: Bot = serde_json::from_value(stored)?;
        {
            let model = serde_json::from_value::<Option<String>>(model)?;
            let effort = serde_json::from_value::<Option<weft_proto::Effort>>(effort)?;
            legacy.insert(bot.id.clone(), (project_id, model, effort, restricted));
        }
        inner.bots.insert(bot.id.clone(), bot);
    }
    for session in inner.sessions.values_mut() {
        if let Some(bot) = inner.bots.get(&session.bot_id) {
            let previous = (session.effort, session.pinned);
            session.pinned &= !session.archived;
            let inherited = legacy.get(&bot.id);
            if let Some((project_id, model, effort, restricted)) = inherited {
                session.needs_access |= permissions[&session.id].unwrap_or(*restricted);
                if session.project_id.is_empty() {
                    session.project_id.clone_from(project_id);
                }
                if session.model.is_none() {
                    session.model.clone_from(model);
                }
                session.effort = session.effort.or(*effort);
            }
            session.effort = bot.cli.effort(session.effort);
            if inherited.is_some() || previous != (session.effort, session.pinned) {
                store.put_now(SESSIONS, &session.id, session)?;
            }
        }
    }
    for id in migrate {
        let Some(original) = inner.bots.get(&id).cloned() else {
            continue;
        };
        let mut sessions: Vec<_> = inner
            .sessions
            .values()
            .filter(|s| s.bot_id == id)
            .cloned()
            .collect();
        // The most recent selection keeps the original id and name.
        sessions.sort_by(|a, b| (b.updated_at, &b.id).cmp(&(a.updated_at, &a.id)));
        let mut machine = inner.machines.get_mut(&original.machine_id);
        let mut groups: Vec<Bot> = Vec::new();
        for session in &mut sessions {
            if let Some(bot) = groups.iter().find(|bot| bot.model == session.model) {
                session.bot_id.clone_from(&bot.id);
                continue;
            }
            let mut bot = original.clone();
            bot.model.clone_from(&session.model);
            if !groups.is_empty() {
                bot.id = new_id();
                bot.name = format!(
                    "{} · {}",
                    original.name,
                    bot.model.as_deref().unwrap_or("CLI")
                );
                if let Some(m) = machine.as_deref_mut() {
                    if let Some(deleted) = m.trash.get(&id).copied() {
                        m.trash.insert(bot.id.clone(), deleted);
                    }
                }
            }
            session.bot_id.clone_from(&bot.id);
            groups.push(bot);
        }
        if groups.is_empty() {
            groups.push(original);
        }
        store.migrate_models(&groups, &sessions, machine.as_deref())?;
        for bot in groups {
            inner.bots.insert(bot.id.clone(), bot);
        }
        for session in sessions {
            inner.sessions.insert(session.id.clone(), session);
        }
    }
    Ok(())
}

/// What a project is called when nobody named it: the last part of its
/// directory.
fn name_of(cwd: &str) -> String {
    let last = cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next();
    match last.filter(|part| !part.is_empty()) {
        Some(part) => part.to_string(),
        None => cwd.to_string(),
    }
}

impl Hub {
    pub(super) fn restore_space(
        &self,
        mut space: weft_proto::SpaceIndex,
        project_only: bool,
    ) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let id = &space.machine_id;
        let mut machine = inner
            .machines
            .get(id)
            .filter(|m| m.online)
            .ok_or("machine offline")?
            .clone();
        let invalid = "invalid index or occupied destination";
        if project_only {
            if !machine.project_history
                || space.projects.len() != 1
                || !space.bots.is_empty()
                || !space.trash.is_empty()
                || !space.order.is_empty()
                || space.sessions.is_empty()
                || inner
                    .projects
                    .values()
                    .any(|p| &p.machine_id == id && p.cwd == space.projects[0].cwd)
            {
                return Err(invalid);
            }
        } else if inner.projects.values().any(|p| &p.machine_id == id)
            || inner.bots.values().any(|b| &b.machine_id == id)
        {
            return Err(invalid);
        }
        let mut ids = std::collections::HashSet::new();
        let mut available = |key: &String| {
            key.len() == 32
                && key.bytes().all(|b| b.is_ascii_hexdigit())
                && ids.insert(key.clone())
                && !inner.machines.contains_key(key)
                && !inner.projects.contains_key(key)
                && !inner.bots.contains_key(key)
                && !inner.sessions.contains_key(key)
        };
        for project in &space.projects {
            if &project.machine_id != id || !available(&project.id) || project.cwd.is_empty() {
                return Err(invalid);
            }
        }
        for bot in &space.bots {
            if &bot.machine_id != id || !available(&bot.id) || !bot.env.is_empty() {
                return Err(invalid);
            }
        }
        for session in &mut space.sessions {
            let bot = if project_only {
                if session.cwd != space.projects[0].cwd
                    || session.worktree.is_some()
                    || inner.hidden(id, &[&session.bot_id])
                {
                    return Err(invalid);
                }
                inner
                    .bots
                    .get(&session.bot_id)
                    .filter(|b| &b.machine_id == id)
            } else {
                space.bots.iter().find(|b| b.id == session.bot_id)
            }
            .ok_or(invalid)?;
            if !available(&session.id) || !space.projects.iter().any(|p| p.id == session.project_id)
            {
                return Err(invalid);
            }
            session.state = weft_proto::SessionState::Idle;
            session.needs_access = true;
            session.model.clone_from(&bot.model);
            session.effort = bot.cli.effort(session.effort);
        }
        if space.trash.keys().any(|k| !ids.contains(k))
            || space
                .order
                .iter()
                .any(|k| !space.projects.iter().any(|p| p.id == *k))
        {
            return Err(invalid);
        }
        if project_only {
            if machine.purged.iter().any(|key| ids.contains(key)) {
                return Err(invalid);
            }
            machine.project_order.push(space.projects[0].id.clone());
        } else {
            machine.trash.clone_from(&space.trash);
            machine.project_order.clone_from(&space.order);
        }
        machine.purged.retain(|k| !ids.contains(k));
        self.store.restore_space(space.clone(), machine.clone())?;
        inner.machines.insert(id.clone(), machine.clone());
        self.emit(HubToClient::MachineChanged { machine });
        for project in space.projects {
            inner.projects.insert(project.id.clone(), project.clone());
            self.emit(HubToClient::ProjectChanged { project });
        }
        for bot in space.bots {
            inner.bots.insert(bot.id.clone(), bot.clone());
            self.emit(HubToClient::BotChanged { bot });
        }
        for session in space.sessions {
            inner.sessions.insert(session.id.clone(), session.clone());
            self.emit(HubToClient::SessionChanged { session });
        }
        self.push_config(&inner, id);
        Ok(())
    }

    pub(super) fn save_project(&self, input: ProjectInput) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let name = input.name.trim().to_string();
        let project = match input.id.as_ref().map(|id| inner.projects.get(id)) {
            Some(None) => return Err("unknown project"),
            Some(Some(existing)) => Project {
                name: if name.is_empty() {
                    name_of(&existing.cwd)
                } else {
                    name
                },
                ..existing.clone()
            },
            None => {
                let cwd = input.cwd.trim().to_string();
                if !inner.machines.contains_key(&input.machine_id) {
                    return Err("unknown machine");
                }
                if cwd.is_empty() {
                    return Err("a project needs a directory");
                }
                if inner.projects.values().any(|existing| {
                    existing.machine_id == input.machine_id
                        && existing.cwd == cwd
                        && !inner.hidden(&input.machine_id, &[&existing.id])
                }) {
                    return Ok(());
                }
                Project {
                    id: new_id(),
                    name: if name.is_empty() { name_of(&cwd) } else { name },
                    machine_id: input.machine_id,
                    cwd,
                    created_at: now(),
                }
            }
        };
        self.store.commit(PROJECTS, &project.id, &project)?;
        inner.projects.insert(project.id.clone(), project.clone());
        self.emit(HubToClient::ProjectChanged {
            project: project.clone(),
        });
        Ok(())
    }

    /// Creates a bot, or changes the one `input.id` names.
    pub(super) fn save_bot(&self, input: BotInput) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let existing = match input.id.as_ref().map(|id| inner.bots.get(id)) {
            Some(None) => return Err("unknown bot"),
            Some(found) => found,
            None => None,
        };
        let machine_id = existing
            .map(|bot| bot.machine_id.clone())
            .unwrap_or(input.machine_id);
        if !inner.machines.contains_key(&machine_id) {
            return Err("unknown machine");
        }
        let legacy = existing.filter(|_| input.model.is_none());
        if input.provider_id.is_some() && input.native_auth
            || input.env_id.is_some() && !input.env.is_empty()
        {
            return Err("conflicting bot settings");
        }
        let bot = Bot {
            id: existing.map(|bot| bot.id.clone()).unwrap_or_else(new_id),
            name: input.name,
            machine_id: machine_id.clone(),
            native_auth: input.native_auth,
            model: input
                .model
                .unwrap_or_else(|| legacy.and_then(|bot| bot.model.clone()))
                .map(|name| name.trim().to_owned())
                .filter(|name| !name.is_empty()),
            last_effort: existing.and_then(|bot| bot.last_effort),
            provider_id: if input.native_auth {
                None
            } else {
                legacy.map_or(input.provider_id, |bot| bot.provider_id.clone())
            },
            env_id: legacy.map_or(input.env_id, |bot| bot.env_id.clone()),
            cli: existing.map(|bot| bot.cli).unwrap_or(input.cli),
            env: if legacy.is_some_and(|bot| bot.env_id.is_some()) {
                Default::default()
            } else {
                input.env
            },
            avatar: existing
                .map(|bot| bot.avatar)
                .unwrap_or_else(|| spare_avatar(inner.bots.values())),
            created_at: existing.map(|bot| bot.created_at).unwrap_or_else(now),
        };
        let mut changed: Vec<_> = inner
            .sessions
            .values()
            .filter(|s| s.bot_id == bot.id && s.model != bot.model)
            .cloned()
            .collect();
        for session in &mut changed {
            session.model.clone_from(&bot.model);
        }
        self.store.save_bot(&bot, &changed)?;
        inner.bots.insert(bot.id.clone(), bot.clone());
        self.emit(HubToClient::BotChanged { bot });
        for session in changed {
            inner.sessions.insert(session.id.clone(), session.clone());
            self.emit(HubToClient::SessionChanged { session });
        }
        self.push_config(&inner, &machine_id);
        Ok(())
    }
}

/// An avatar for a new bot: one of those the fewest bots wear, picked at
/// random, so bots stay easy to tell apart.
fn spare_avatar<'a>(bots: impl Iterator<Item = &'a Bot>) -> u8 {
    let mut worn = [0usize; AVATARS as usize];
    for bot in bots {
        worn[usize::from(bot.avatar % AVATARS)] += 1;
    }
    let least = worn.iter().copied().min().unwrap_or(0);
    let spare: Vec<u8> = (0..AVATARS)
        .filter(|avatar| worn[usize::from(*avatar)] == least)
        .collect();
    let roll = usize::from_str_radix(&new_id()[..8], 16).unwrap_or(0);
    spare[roll % spare.len()]
}
