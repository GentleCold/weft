//! Validate the mapping the destination will sign against the data that
//! was installed. The Hub never receives the source archive or its proof.
use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use weft_proto::{Cli, HistoryLink, Reply, SpaceIndex, Transfer, TransferPreset};

use crate::{access, archive, session::Config};

const INVALID: &str = "index does not match the installation";

pub(super) fn project(
    target: &str,
    raw: &str,
    hash: &str,
    links: &[HistoryLink],
) -> Result<SpaceIndex> {
    ensure!(
        weft_common::relay::hex(&Sha256::digest(raw)) == hash,
        INVALID
    );
    let space: SpaceIndex = serde_json::from_str(raw)?;
    let [project] = &space.projects[..] else {
        anyhow::bail!(INVALID)
    };
    ensure!(
        space.machine_id == target
            && project.machine_id == target
            && space.presets.is_empty()
            && space.order.is_empty()
            && space.pin_order.is_none()
            && space.thread_only == links.first().and_then(|l| l.thread_only)
            && (space.thread_only.is_none() || space.thread_only == Some(true) && links.len() == 1)
            && space.sessions.len() == links.len(),
        INVALID
    );
    let mut incoming: HashMap<_, _> = links
        .iter()
        .map(|link| (link.target.as_str(), link))
        .collect();
    for session in &space.sessions {
        let link = incoming.remove(session.id.as_str()).context(INVALID)?;
        ensure!(
            session.project_id == project.id
                && session.provider_id.is_none()
                && session.cwd == project.cwd
                && session.worktree == link.worktree
                && session.run_id == link.run_id
                && session.project_id == link.project_id
                && session.preset_id == link.preset_id,
            INVALID
        );
    }
    Ok(space)
}

pub(crate) struct Backup {
    space: SpaceIndex,
    roots: Vec<String>,
    pub sessions: HashMap<String, (Cli, String)>,
}

impl Backup {
    pub fn parse(raw: &str, hash: &str) -> Result<Self> {
        ensure!(STANDARD.encode(Sha256::digest(raw)) == hash, INVALID);
        let space: SpaceIndex = serde_json::from_str(raw)?;
        ensure!(space.thread_only.is_none(), INVALID);
        let mut seen = HashMap::new();
        let mut roots = Vec::new();
        let mut directories = HashSet::new();
        let mut presets = HashMap::new();
        let mut sessions = HashMap::new();
        for preset in &space.presets {
            ensure!(
                preset.machine_id == space.machine_id
                    && presets.insert(&preset.id, preset.cli).is_none(),
                INVALID
            );
        }
        for project in &space.projects {
            ensure!(
                project.machine_id == space.machine_id && directories.insert(&project.id),
                INVALID
            );
            seen.entry(&project.cwd).or_insert_with(|| {
                roots.push(project.cwd.clone());
                roots.len()
            });
        }
        for session in &space.sessions {
            let cli = *presets.get(&session.preset_id).context(INVALID)?;
            seen.entry(&session.cwd).or_insert_with(|| {
                roots.push(session.cwd.clone());
                roots.len()
            });
            ensure!(
                directories.contains(&session.project_id)
                    && sessions
                        .insert(session.id.clone(), (cli, session.cwd.clone()))
                        .is_none(),
                INVALID
            );
        }
        if let Some(order) = &space.pin_order {
            let mut pins: HashSet<_> = space
                .sessions
                .iter()
                .filter(|s| s.pinned && s.archived.is_none())
                .map(|s| &s.id)
                .collect();
            ensure!(
                pins.len() == order.len() && order.iter().all(|id| pins.remove(id)),
                INVALID
            );
        }
        if space.projects.iter().any(|p| p.thread_order.is_some()) {
            let mut owners: HashMap<_, _> = space
                .sessions
                .iter()
                .map(|s| (&s.id, &s.project_id))
                .collect();
            for project in &space.projects {
                if let Some(order) = &project.thread_order {
                    ensure!(
                        order
                            .iter()
                            .all(|id| owners.remove(id) == Some(&project.id)),
                        INVALID
                    );
                }
            }
        }
        ensure!(roots.len() <= 1024, INVALID);
        Ok(Self {
            space,
            roots,
            sessions,
        })
    }

    pub fn complete(&self, layout: &archive::Layout) -> bool {
        self.roots.iter().all(|name| layout.at(name).is_ok())
    }

    pub(super) fn prepare(self, config: &Config) -> Result<Transfer> {
        ensure!(
            self.space.machine_id == access::identity(&config.data_dir)?.machine_id,
            INVALID
        );
        for s in &self.space.sessions {
            let live = config.sessions.get(&s.id).context(INVALID)?;
            ensure!(
                s.run_id == live.run_id
                    && s.model == live.model
                    && s.project_id == live.project_id
                    && s.worktree == live.worktree,
                INVALID
            );
        }
        Ok(Transfer::Prepare {
            roots: self.roots,
            expected: self
                .space
                .sessions
                .into_iter()
                .map(|s| (s.id, s.preset_id, s.provider_id, s.cwd))
                .collect(),
            presets: self
                .space
                .presets
                .into_iter()
                .map(|b| TransferPreset {
                    id: b.id,
                    cli: b.cli,
                    env_id: b.env_id,
                })
                .collect(),
        })
    }

    // Only the installed layout can collapse aliases and expand linked
    // checkouts. Preflight reserves space without claiming a destination.
    pub(super) fn destination(
        mut self,
        target: &str,
        base: Option<&Path>,
        layout: Option<&archive::Layout>,
    ) -> Result<(Box<SpaceIndex>, Vec<String>)> {
        let paths = if let Some(base) = base {
            let rows = self.space.projects.len() + self.space.sessions.len();
            let root = base.to_str().context(INVALID)?;
            ensure!(
                rows.saturating_mul(root.len()) <= 4 << 20,
                "restored index too large"
            );
            let mut paths = vec![root.to_owned()];
            let slots = match layout {
                Some(ready) => ready.paths(base, false)?,
                None => (1..=self.roots.len())
                    .map(|i| base.join(format!("project-{i}")))
                    .collect(),
            };
            paths.extend(slots.iter().map(|p| p.to_string_lossy().into_owned()));
            let mut relocated = HashMap::new();
            for (i, path) in self.roots.into_iter().enumerate() {
                let pos = if let Some(ready) = layout {
                    ready.at(&path)?
                } else {
                    i
                };
                relocated.insert(path, paths[pos + 1].clone());
            }
            for project in &mut self.space.projects {
                project.cwd = relocated[&project.cwd].clone();
            }
            for session in &mut self.space.sessions {
                session.cwd = relocated[&session.cwd].clone();
                session.needs_access = true;
            }
            paths
        } else {
            self.roots
        };
        target.clone_into(&mut self.space.machine_id);
        for preset in &mut self.space.presets {
            target.clone_into(&mut preset.machine_id);
        }
        for project in &mut self.space.projects {
            target.clone_into(&mut project.machine_id);
        }
        Ok((Box::new(self.space), paths))
    }

    pub(crate) fn validate_profiles(&self, profiles: &crate::profiles::Contents) -> Result<()> {
        profiles.validate(
            self.space.presets.iter(),
            self.space
                .sessions
                .iter()
                .filter_map(|s| s.provider_id.as_ref()),
        )
    }

    pub(super) fn verify(
        self,
        config: &Config,
        digest: &str,
        root: Option<String>,
        proof: Option<String>,
        replaces: Option<String>,
    ) -> Result<Reply> {
        ensure!(
            root.is_some() != proof.is_some()
                && replaces
                    .as_ref()
                    .is_none_or(|id| id == &self.space.machine_id),
            INVALID
        );
        let data = &config.data_dir;
        self.validate_profiles(&config.profiles.snapshot())?;
        let device = access::identity(data)?;
        let base = root
            .as_deref()
            .map(|path| super::destination(data, path))
            .transpose()?;
        let layout = base
            .as_deref()
            .map(|path| archive::installed(data, digest, path))
            .transpose()?;
        let (space, paths) =
            self.destination(&device.machine_id, base.as_deref(), layout.as_ref())?;
        let receipt = archive::receipt(digest, &archive::directories(&paths)?, None)?;
        ensure!(archive::matches(data, &receipt, proof.as_deref())?, INVALID);
        let bytes = serde_json::to_vec(&space)?;
        let kind = if proof.is_some() { "index" } else { "restore" };
        let receipt =
            access::installation(&device, kind, replaces.as_deref().unwrap_or(""), &bytes)?;
        Ok(Reply::ArchiveStatus { space, receipt })
    }
}

#[test]
fn backup_preserves_thread_bindings_and_rejects_unsupported_presets() -> Result<()> {
    let mut index = serde_json::json!({
        "machine_id":"m","order":[],
        "presets":[
            {"id":"b","machine_id":"m","cli":"codex","created_at":1},
            {"id":"a","machine_id":"m","cli":"codex","created_at":1}
        ],
        "projects":[{"id":"p","machine_id":"m","name":"test","cwd":".","created_at":1}],
        "sessions":[{"id":"s","project_id":"p","preset_id":"b","provider_id":"remote","run_id":"r",
            "cwd":".","state":"idle","title":"","avatar":0,"unread":false,"created_at":1,"updated_at":1}]
    });
    let raw = serde_json::to_string_pretty(&index)?;
    let digest = STANDARD.encode(Sha256::digest(&raw));
    assert!(Backup::parse(&format!("{raw} "), &digest).is_err());
    let space = Backup::parse(&raw, &digest)?.space;
    assert_eq!(space.presets.len(), 2);
    assert_eq!(space.sessions[0].preset_id, "b");
    assert_eq!(space.sessions[0].provider_id.as_deref(), Some("remote"));
    index["sessions"][0]["pinned"] = true.into();
    index["pin_order"] = serde_json::json!(["s"]);
    index["projects"][0]["thread_order"] = serde_json::json!(["s"]);
    let raw = index.to_string();
    let saved = Backup::parse(&raw, &STANDARD.encode(Sha256::digest(&raw)))?;
    assert_eq!(saved.space.pin_order.unwrap(), ["s"]);
    assert_eq!(
        saved.space.projects[0].thread_order.as_ref().unwrap(),
        &["s"]
    );
    for order in [serde_json::json!(["s", "s"]), serde_json::json!(["other"])] {
        let mut invalid = index.clone();
        invalid["projects"][0]["thread_order"] = order;
        let raw = invalid.to_string();
        assert!(Backup::parse(&raw, &STANDARD.encode(Sha256::digest(&raw))).is_err());
    }
    for order in [
        serde_json::json!([]),
        serde_json::json!(["s", "s"]),
        serde_json::json!(["other"]),
    ] {
        let mut invalid = index.clone();
        invalid["pin_order"] = order;
        let raw = invalid.to_string();
        assert!(Backup::parse(&raw, &STANDARD.encode(Sha256::digest(&raw))).is_err());
    }
    for field in ["provider_id", "native_auth"] {
        index["presets"][0][field] = serde_json::Value::Null;
        let raw = index.to_string();
        assert!(Backup::parse(&raw, &STANDARD.encode(Sha256::digest(&raw))).is_err());
        index["presets"][0].as_object_mut().unwrap().remove(field);
    }
    Ok(())
}
