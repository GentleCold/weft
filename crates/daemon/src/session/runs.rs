//! Switching execution context keeps the thread's history and local links.
//! The Hub commits the new route only after the session has saved its
//! checkpoint. On reconnect, the run id decides which side to resume.
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use weft_proto::{FileSelection, Preset, RunLocation, SessionSpec};

use super::{preset_launch, Origin, Session};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Part {
    pub location: RunLocation,
    pub env_id: Option<String>,
    pub native: Option<String>,
    pub origin: Option<Origin>,
    pub mark: Option<String>,
    pub checkpoint: Option<String>,
    // A private historical CLI home restored without the source credentials.
    pub history: Option<String>,
}

impl Part {
    fn detach(&mut self) {
        self.native = None;
        self.origin = None;
        self.mark = None;
        self.checkpoint = None;
        self.history = None;
    }

    // A visible fork starts a fresh CLI. Never export or resume a live native log.
    pub(super) fn visible(
        end: usize,
        spec: &SessionSpec,
        preset: &Preset,
        model: Option<String>,
    ) -> Self {
        Self {
            location: RunLocation {
                end: end as u64,
                cli: preset.cli,
                model: spec.model.clone().or(model),
                root: spec.root.clone(),
                cwd: spec.cwd.clone(),
                worktree: spec.worktree.clone(),
            },
            env_id: preset.env_id.clone(),
            native: None,
            origin: None,
            mark: None,
            checkpoint: None,
            history: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Switch {
    id: String,
    checkout: Option<(String, String)>,
    restart: bool,
    part: Part,
}

/// Registration and the first peer message can be separated by a restart.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) enum FirstDelivery {
    Manual,
    Check(crate::worktree::Identity),
}

impl FirstDelivery {
    pub(super) async fn allowed(&self, spec: &SessionSpec) -> bool {
        let Self::Check(directory) = self else {
            return false;
        };
        spec.id == spec.run_id && Session::verify_directory(spec, directory).await.is_ok()
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Timeline {
    pub parts: Vec<Part>,
    /// An idle Claude writer has not confirmed its final transcript.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) verify_claude: bool,
    /// Attribution only. The live Hub route is the sole collaboration grant.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) creator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) first_delivery: Option<FirstDelivery>,
    /// Coalesced outcomes, committed with their rows even while offline.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) events: Option<weft_proto::EventMarks>,
    /// Valid for local copies only. A transfer may rewrite paths or IDs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) inherited: Option<weft_proto::ForkPrefix>,
    pub(super) hidden_files: Arc<FileSelection>,
    /// Durable alongside pending messages, grants and schedules.
    pub(super) archive_seen: u64,
    // The last accepted context switch, even if it did not add any items.
    #[serde(skip_serializing_if = "Option::is_none")]
    active: Option<String>,
    /// Physical checkouts for active plans and queued occurrences. These
    /// identities never travel to a different installation.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub(crate) wake_paths: std::collections::BTreeMap<String, crate::worktree::Identity>,
    /// A normal end committed with a scheduled prompt at the head of
    /// the queue. Only that occurrence can resume on reconnect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ready_wake: Option<String>,
    // Even a checkout left before its first turn has an owner until purge.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) empty: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending: Option<Switch>,
}

impl Timeline {
    pub fn locations(&self) -> impl Iterator<Item = (&str, Option<&str>)> {
        self.parts
            .iter()
            .chain(self.pending.iter().map(|switch| &switch.part))
            .map(|p| (p.location.cwd.as_str(), p.location.worktree.as_deref()))
            .filter(|(cwd, _)| !cwd.is_empty())
            .chain(
                self.empty
                    .iter()
                    .map(|(cwd, branch)| (cwd.as_str(), Some(branch.as_str()))),
            )
    }

    fn remember(&mut self, tree: (String, String)) {
        if !self.empty.contains(&tree) {
            self.empty.push(tree);
        }
    }

    pub fn ready(&self) -> Result<(), String> {
        if self.pending.is_some() {
            return Err("waiting for the workspace change".into());
        }
        Ok(())
    }

    pub fn historical(&self, at: u64) -> bool {
        self.parts.last().is_some_and(|p| at < p.location.end)
    }

    pub(super) fn files_before(&self, end: u64) -> Arc<FileSelection> {
        let files = &self.hidden_files;
        if files
            .slots
            .last()
            .is_none_or(|&(ord, ..)| u64::from(ord) < end)
        {
            return files.clone();
        }
        Arc::new(FileSelection {
            revision: weft_common::new_id(),
            slots: files
                .slots
                .iter()
                .copied()
                .take_while(|&(ord, ..)| u64::from(ord) < end)
                .collect(),
        })
    }

    pub(crate) fn detach_prefix(&mut self, fork: u64) {
        let end = self.inherited.as_ref().map_or(fork, |p| fork.max(p.len));
        for part in &mut self.parts {
            if part.location.end <= end {
                part.detach();
            }
        }
    }

    pub fn prefix(&self, end: u64) -> Self {
        let mut copy = Self {
            hidden_files: self.files_before(end),
            ..Self::default()
        };
        for part in &self.parts {
            let mut part = part.clone();
            // Even a complete run can share a native log with a later
            // part after a model change. The fork owns neither log.
            part.detach();
            part.location.end = part.location.end.min(end);
            let done = part.location.end == end;
            copy.parts.push(part);
            if done {
                break;
            }
        }
        copy
    }
}

impl Session {
    pub(super) fn run_id(&self) -> String {
        self.shared
            .config
            .borrow()
            .sessions
            .get(&self.id)
            .map(|spec| spec.run_id.clone())
            .unwrap_or_default()
    }

    pub(super) async fn prepare_run(
        &mut self,
        current: &str,
        next: SessionSpec,
        checkout: bool,
        selected: Option<crate::worktree::Selection>,
        ticket: Option<String>,
    ) -> Result<String, String> {
        self.meta.timeline.ready()?;
        if self.in_turn()
            || self.background()
            || !self.open.is_empty()
            || !self.questions.is_empty()
            || !self.submitting.is_empty()
            || !self.meta.queue.is_empty()
            || self.meta.timeline.parts.len() >= 4096
        {
            return Err("finish the turn, questions and queue before switching".into());
        }
        if !tokio::fs::metadata(crate::workspace::expand_home(&next.cwd))
            .await
            .is_ok_and(|m| m.is_dir())
        {
            return Err("the selected directory is unavailable".into());
        }
        let config = self.shared.config.borrow().clone();
        let old = config.available_at(&self.id, self.issued, true)?;
        if current != old.run_id
            || next.archived
            || next.id != self.id
            || next.run_id == current
            || !config.preparing.lock().unwrap().contains(&next.run_id)
        {
            return Err("the thread has changed".into());
        }
        if self.meta.creation.is_some() {
            return Err("Thread registration is still pending.".into());
        }
        if let Some(ticket) = ticket {
            let location = self
                .location
                .as_ref()
                .ok_or("The requesting turn expired.")?;
            let request = &location.request;
            if request.ticket != ticket
                || request.run_id != current
                || request.archive_seen != old.archive_revision
                || request.project_id != next.project_id
                || request.worktree != next.worktree
            {
                return Err("The requested location changed.".into());
            }
            if let Some(checkout) = &selected {
                if checkout.directory != location.directory || checkout.restored() {
                    return Err("The selected checkout changed.".into());
                }
            } else {
                if next.worktree.is_some()
                    || crate::worktree::identity(&next.cwd).await? != location.directory
                {
                    return Err("The selected directory changed.".into());
                }
                self.writable()?;
            }
            self.location = None;
        }
        if let Some(checkout) = selected {
            checkout
                .confirm(
                    &next.root,
                    &next.cwd,
                    next.worktree.as_deref().ok_or("missing branch")?,
                )
                .await?;
            self.writable()?;
        }
        let preset = config
            .presets
            .get(&old.preset_id)
            .ok_or("unknown configuration")?;
        let selected = config
            .presets
            .get(&next.preset_id)
            .ok_or("unknown configuration")?;
        preset_launch(
            &config,
            &next.preset_id,
            &next.cwd,
            next.provider_id.as_deref(),
        )?;
        // A continuation at the same settings is an explicit request to
        // start over in this thread. Effort alone is tuned outside a run switch.
        let fresh = old.preset_id == next.preset_id
            && old.project_id == next.project_id
            && old.model == next.model
            && old.worktree == next.worktree;
        let restart = fresh
            || preset.cli != selected.cli
            || old.provider_id != next.provider_id
            || old.cwd != next.cwd
            || preset.env_id != selected.env_id;
        let part = Part {
            native: self.meta.cli_session.clone(),
            mark: self.meta.mark.clone(),
            checkpoint: self.meta.checkpoint.clone(),
            origin: self.meta.origin.clone(),
            ..Part::visible(
                self.items.len(),
                old,
                preset,
                self.meta.default_model.clone(),
            )
        };
        self.meta.timeline.pending = Some(Switch {
            id: next.run_id,
            checkout: next
                .worktree
                .filter(|_| checkout)
                .map(|branch| (next.cwd.clone(), branch)),
            restart,
            part,
        });
        self.save_meta();
        if !self.persist().await {
            return Err("could not save the previous run".into());
        }
        self.writable()?;
        Ok(next.cwd)
    }

    pub(super) fn apply_run(&mut self) {
        let Some(pending) = &self.meta.timeline.pending else {
            return;
        };
        let approved = {
            let config = self.shared.config.borrow();
            if config.preparing.lock().unwrap().contains(&pending.id) {
                return;
            }
            let Ok(current) = config.available_session(&self.id, false) else {
                return;
            };
            current.run_id == pending.id
        };
        let change = self.meta.timeline.pending.take().unwrap();
        self.save_meta();
        if !approved {
            if let Some(tree) = change.checkout {
                self.meta.timeline.remember(tree);
            }
            return;
        }
        self.meta.timeline.active = Some(change.id);
        if change.part.location.end
            > self
                .meta
                .timeline
                .parts
                .last()
                .map_or(0, |p| p.location.end)
        {
            self.meta.timeline.parts.push(change.part);
        } else if let Some(branch) = change.part.location.worktree {
            self.meta
                .timeline
                .remember((change.part.location.cwd, branch));
        }
        self.match_agent(None);
        self.meta.default_model = None;
        self.effort_levels = None;
        if change.restart {
            self.meta.timeline.verify_claude = false;
            self.meta.cli_session = None;
            self.meta.origin = None;
            self.meta.mark = None;
            self.meta.checkpoint = None;
            self.meta.usage = Default::default();
        }
        self.notify_attention();
    }
}

#[tokio::test]
async fn first_peer_delivery_rechecks_the_registered_directory_after_restart() {
    use crate::worktree::identity;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("project");
    std::fs::create_dir(&path).unwrap();
    let spec: SessionSpec = serde_json::from_value(serde_json::json!({
        "id": "t", "run_id": "t", "archived": false, "project_id": "p",
        "preset_id": "h", "root": path, "cwd": path,
    }))
    .unwrap();
    let restart = |first| {
        let state = Timeline {
            first_delivery: Some(first),
            ..Timeline::default()
        };
        serde_json::from_value::<Timeline>(serde_json::to_value(state).unwrap())
            .unwrap()
            .first_delivery
            .unwrap()
    };
    assert!(!restart(FirstDelivery::Manual).allowed(&spec).await);
    let first = restart(FirstDelivery::Check(identity(&spec.cwd).await.unwrap()));
    assert!(first.allowed(&spec).await);
    std::fs::rename(&path, tmp.path().join("moved")).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(!first.allowed(&spec).await);
}
