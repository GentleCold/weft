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
    let mut legacy = HashMap::new();
    for mut stored in store.load::<Value>(BOTS)? {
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
        let model = stored.get_mut("model").map(Value::take).unwrap_or_default();
        let effort = stored
            .get_mut("effort")
            .map(Value::take)
            .unwrap_or_default();
        let bot: Bot = serde_json::from_value(stored)?;
        {
            let model = serde_json::from_value::<Option<String>>(model)?;
            let effort = serde_json::from_value::<Option<weft_proto::Effort>>(effort)?;
            legacy.insert(bot.id.clone(), (project_id, model, effort));
        }
        inner.bots.insert(bot.id.clone(), bot);
    }
    for session in inner.sessions.values_mut() {
        if let Some(bot) = inner.bots.get(&session.bot_id) {
            let previous = session.effort;
            let inherited = legacy.get(&bot.id);
            if let Some((project_id, model, effort)) = inherited {
                if session.project_id.is_empty() {
                    session.project_id.clone_from(project_id);
                }
                if session.model.is_none() {
                    session.model.clone_from(model);
                }
                session.effort = session.effort.or(*effort);
            }
            session.effort = bot.cli.effort(session.effort);
            if inherited.is_some() || previous != session.effort {
                store.put_now(SESSIONS, &session.id, session)?;
            }
        }
    }
    for id in legacy.keys() {
        store.put_now(BOTS, id, &inner.bots[id])?;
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
                Project {
                    id: new_id(),
                    name: if name.is_empty() { name_of(&cwd) } else { name },
                    machine_id: input.machine_id,
                    cwd,
                    created_at: now(),
                }
            }
        };
        self.store.put(PROJECTS, &project.id, &project);
        inner.projects.insert(project.id.clone(), project.clone());
        self.emit(HubToClient::ProjectChanged {
            project: project.clone(),
        });
        Ok(())
    }

    pub(super) fn delete_project(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let Some(project) = inner.projects.remove(id) else {
            return;
        };
        self.store.delete(PROJECTS, id);
        self.drop_sessions(&mut inner, |session| session.project_id == id);
        self.push_config(&inner, &project.machine_id);
        self.emit(HubToClient::ProjectDeleted { id: id.to_string() });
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
        let bot = Bot {
            id: existing.map(|bot| bot.id.clone()).unwrap_or_else(new_id),
            name: input.name,
            machine_id: machine_id.clone(),
            native_auth: input.native_auth,
            cli: existing.map(|bot| bot.cli).unwrap_or(input.cli),
            env: input.env,
            avatar: existing
                .map(|bot| bot.avatar)
                .unwrap_or_else(|| spare_avatar(inner.bots.values())),
            created_at: existing.map(|bot| bot.created_at).unwrap_or_else(now),
        };
        self.put_bot(&mut inner, bot);
        self.push_config(&inner, &machine_id);
        Ok(())
    }

    /// Deletes a bot and its sessions.
    pub(super) fn delete_bot(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let machine_id = inner.machine_of(id);
        self.drop_bot(&mut inner, id);
        if let Some(machine_id) = machine_id {
            self.push_config(&inner, &machine_id);
        }
    }

    fn put_bot(&self, inner: &mut Inner, bot: Bot) {
        self.store.put(BOTS, &bot.id, &bot);
        inner.bots.insert(bot.id.clone(), bot.clone());
        self.emit(HubToClient::BotChanged { bot });
    }

    /// Takes a bot and its sessions out of the state and the store, and
    /// tells the clients. Its machine is told by the caller.
    fn drop_bot(&self, inner: &mut Inner, id: &str) {
        if inner.bots.remove(id).is_none() {
            return;
        }
        self.store.delete(BOTS, id);
        self.drop_sessions(inner, |session| session.bot_id == id);
        self.emit(HubToClient::BotDeleted { id: id.to_string() });
    }

    fn drop_sessions(&self, inner: &mut Inner, matches: impl Fn(&weft_proto::Session) -> bool) {
        let gone: Vec<String> = inner
            .sessions
            .values()
            .filter(|session| matches(session))
            .map(|session| session.id.clone())
            .collect();
        for session_id in gone {
            inner.sessions.remove(&session_id);
            inner.last_event.remove(&session_id);
            self.store.delete(SESSIONS, &session_id);
            self.emit(HubToClient::SessionDeleted { id: session_id });
        }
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
