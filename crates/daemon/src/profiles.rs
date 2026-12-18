//! Machine-local provider credentials and preset environment overrides.
//! The hub and the client cache only the opaque ids of new profiles.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use anyhow::{bail, ensure, Context};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use weft_common::new_id;
use weft_proto::{DaemonToHub, Preset, ProfileAction, Provider, ProviderInfo, Reply};

use crate::{archive::FileId, session::Config};

static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const FILE: &str = "profiles.enc";
const STAGED: &str = "profiles.restore.enc";

#[derive(Serialize, Deserialize)]
pub(crate) struct Restoration {
    pub id: String,
    pub root: PathBuf,
    pub projects: PathBuf,
    pub stage: PathBuf,
    stage_id: FileId,
    projects_id: FileId,
}

impl Restoration {
    fn begin(dir: &Path, root: &Path, existing: bool) -> anyhow::Result<Self> {
        ensure!(
            !dir.join(STAGED).try_exists()?,
            "restart to finish restore cleanup"
        );
        let id = new_id();
        let prepare = |parent: &Path| -> anyhow::Result<_> {
            let mut builder = tempfile::Builder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(fs::Permissions::from_mode(0o700));
            }
            let temp = builder.prefix(".weft-restore-").tempdir_in(parent)?;
            File::create_new(temp.path().join(format!(".weft-restore-{id}")))?.sync_all()?;
            Ok(temp)
        };
        let stage = prepare(&dir.canonicalize()?)?;
        let projects = if existing {
            prepare(&dir.canonicalize()?)?
        } else {
            prepare(root.parent().context("missing destination parent")?)?
        };
        let identity = |d: &tempfile::TempDir| FileId::read(&d.path().symlink_metadata()?);
        let journal = Self {
            id,
            root: root.to_owned(),
            projects: projects.path().to_owned(),
            stage: stage.path().to_owned(),
            stage_id: identity(&stage)?,
            projects_id: identity(&projects)?,
        };
        crate::sealed::write(dir, STAGED, &journal)?;
        #[cfg(unix)]
        File::open(dir)?.sync_all()?;
        let _ = stage.keep();
        let _ = projects.keep();
        Ok(journal)
    }

    pub fn write_profiles(&self, dir: &Path, data: &Contents) -> anyhow::Result<()> {
        #[derive(Serialize)]
        struct Restored<'a> {
            restoration: &'a str,
            #[serde(flatten)]
            data: &'a Contents,
        }
        ensure!(
            !dir.join(FILE).try_exists()?,
            "restore requires an empty machine"
        );
        crate::sealed::write(
            dir,
            FILE,
            &Restored {
                restoration: &self.id,
                data,
            },
        )
    }

    fn clean_directory(&self, path: &Path, committed: bool) -> anyhow::Result<()> {
        if !path.try_exists()? || path.canonicalize()? != path {
            return Ok(());
        }
        let meta = path.symlink_metadata()?;
        let expected = if path == self.stage {
            &self.stage_id
        } else {
            &self.projects_id
        };
        if !meta.is_dir() || *expected != FileId::read(&meta)? {
            return Ok(());
        }
        let owner = path.join(format!(".weft-restore-{}", self.id));
        if !owner.try_exists()? || !owner.symlink_metadata()?.is_file() {
            if path != self.root && fs::read_dir(path)?.next().transpose()?.is_none() {
                fs::remove_dir(path)?;
            }
            return Ok(());
        }
        if path == self.root {
            // Once visible the tree can contain someone else's changes. A
            // failed commit frees the original name but never deletes it.
            if !committed {
                let parent = path.parent().context("missing destination parent")?;
                let saved = parent.join(format!("weft-recovered-{}", self.id));
                crate::transfer::snapshot::publish(path, &saved, parent, &|| Ok(()))?;
                tracing::warn!("interrupted restore preserved at {}", saved.display());
                fs::remove_file(saved.join(owner.file_name().unwrap()))?;
            } else {
                fs::remove_file(owner)?;
            }
            return Ok(());
        }
        if !committed && path == self.stage {
            crate::archive::rollback(path)?;
        }
        // Keep the marker until the last child is gone, even on retry.
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                fs::remove_dir_all(entry.path())?;
            } else if entry.path() != owner {
                fs::remove_file(entry.path())?;
            }
        }
        fs::remove_file(owner)?;
        fs::remove_dir(path)?;
        Ok(())
    }

    fn finish(&self, dir: &Path, committed: bool) -> anyhow::Result<()> {
        let mut cleanup = Ok(());
        for path in [&self.root, &self.projects, &self.stage] {
            cleanup = cleanup.and(self.clean_directory(path, committed));
        }
        if !committed {
            #[derive(Deserialize)]
            struct Owner {
                restoration: Option<String>,
            }
            if crate::sealed::read::<Owner>(dir, FILE)?
                .and_then(|p| p.restoration)
                .as_ref()
                == Some(&self.id)
            {
                fs::remove_file(dir.join(FILE))?;
            }
        }
        cleanup?;
        fs::remove_file(dir.join(STAGED))?;
        if committed {
            #[cfg(unix)]
            File::open(dir)?.sync_all()?;
            crate::archive::release(dir, &self.id)?;
        }
        Ok(())
    }
}

type Env = BTreeMap<String, String>;

// Command applies environment pairs in sorted order. Windows folds key
// case; use that same final value for launch, lookup, exclusion and restore.
fn normalize_env(env: &mut Env) {
    if cfg!(windows) {
        *env = std::mem::take(env)
            .into_iter()
            .map(|(key, value)| (key.to_ascii_uppercase(), value))
            .collect();
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Entry {
    name: String,
    revision: String,
    provider: Provider,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Contents {
    providers: BTreeMap<String, Entry>,
    pub(crate) environments: BTreeMap<String, Env>,
    /// Relative CLI homes from different projects must stay separate.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) relocated: BTreeMap<String, BTreeMap<PathBuf, Env>>,
    /// Restored bases that represent a project-relative override, including
    /// projects with no exported session and directories created later.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub(crate) relative: BTreeSet<String>,
}

/// Disk writes are serialized separately. Launching a preset only takes a
/// snapshot, even while a slow filesystem is committing a change.
#[derive(Default, Clone)]
pub struct Profiles {
    data: Arc<RwLock<Arc<Contents>>>,
    updates: watch::Sender<Option<DaemonToHub>>,
    checked: watch::Sender<(String, bool)>,
}

pub fn destination(provider: &Provider) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(provider.root().as_bytes()))
}

// The OS account is shared with login and history discovery. Only
// explicit CLI directories can be relocated on restore.
fn check_home(env: &Env) -> Result<(), String> {
    if env.keys().any(|key| {
        matches!(
            key.to_ascii_uppercase().as_str(),
            "HOME" | "USERPROFILE" | "HOMEDRIVE" | "HOMEPATH"
        )
    }) {
        return Err(
            "Use CODEX_HOME or CLAUDE_CONFIG_DIR instead of overriding the system home.".into(),
        );
    }
    for key in ["CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
        let Some(value) = env.get(key) else { continue };
        let mut depth = 0usize;
        for part in Path::new(value).components() {
            match part {
                std::path::Component::Normal(_) => depth += 1,
                std::path::Component::ParentDir => depth = depth.saturating_sub(1),
                _ => (),
            }
        }
        if value.trim().is_empty() || depth == 0 {
            return Err(
                "Choose a separate CLI home, not the project directory or its parent.".into(),
            );
        }
    }
    Ok(())
}

impl Profiles {
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        if let Some(restoration) = crate::sealed::read::<Restoration>(dir, STAGED)? {
            let committed = crate::archive::committed(dir, &restoration.id)?;
            restoration.finish(dir, committed)?;
        }
        let mut data: Contents = crate::sealed::read(dir, FILE)?.unwrap_or_default();
        data.normalize();
        let profiles = Self::default();
        profiles.install(data);
        Ok(profiles)
    }

    fn publish(&self, data: &Contents, removing: Option<String>) -> String {
        let request_id = new_id();
        self.updates.send_replace(Some(DaemonToHub::ProviderIndex {
            request_id: request_id.clone(),
            ids: data.providers.keys().cloned().collect(),
            removing,
        }));
        request_id
    }

    pub fn updates(&self) -> watch::Receiver<Option<DaemonToHub>> {
        self.updates.subscribe()
    }

    pub fn checked(&self, request_id: String, ok: bool) {
        self.checked.send_replace((request_id, ok));
    }

    fn install(&self, data: Contents) -> String {
        let data = Arc::new(data);
        *self.data.write().unwrap() = data.clone();
        self.publish(&data, None)
    }

    async fn accepted(&self, id: &str) -> anyhow::Result<()> {
        let mut replies = self.checked.subscribe();
        let reply = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            replies.wait_for(|(request, _)| request == id),
        )
        .await
        .context("wait for the Hub to reconnect")??;
        ensure!(reply.1, "a thread is using this provider");
        Ok(())
    }

    pub fn snapshot(&self) -> Arc<Contents> {
        self.data.read().unwrap().clone()
    }

    pub(crate) fn backup(&self, config: &Config) -> anyhow::Result<Contents> {
        let mut copy = self.snapshot().as_ref().clone();
        copy.validate(
            config.presets.values(),
            config
                .sessions
                .values()
                .filter_map(|s| s.provider_id.as_ref()),
        )?;
        let used: std::collections::HashSet<_> = config
            .presets
            .values()
            .filter_map(|preset| preset.env_id.as_ref())
            .collect();
        copy.environments.retain(|id, _| used.contains(id));
        // Provider keys belong in the encrypted provider records. CLI
        // sign-in tokens are tied to the original machine and user.
        for env in copy.environments.values_mut() {
            env.retain(|key, _| !login_key(key));
        }
        let mut relative = BTreeSet::new();
        for env in copy.environments.values() {
            for key in ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] {
                if let Some(value) = env.get(key) {
                    if Path::new(value).is_relative() || copy.relative.contains(value) {
                        relative.insert(value.clone());
                    }
                }
            }
        }
        copy.relative = relative;
        copy.relocated.clear();
        Ok(copy)
    }

    pub fn restore(
        &self,
        dir: &Path,
        history: bool,
        root: &Path,
        existing: bool,
        unpack: impl FnOnce(&Restoration) -> anyhow::Result<Option<Contents>>,
    ) -> anyhow::Result<()> {
        let _guard = (!history).then(|| WRITER.blocking_lock());
        ensure!(
            history || !dir.join(FILE).try_exists()?,
            "restore requires an empty machine"
        );
        let journal = Restoration::begin(dir, root, existing)?;
        match unpack(&journal) {
            Ok(Some(data)) => {
                self.install(data);
            }
            Ok(None) => (),
            Err(error) => {
                let committed = crate::archive::committed(dir, &journal.id)?;
                journal
                    .finish(dir, committed)
                    .context("restore cleanup failed; restart to retry")?;
                if !committed {
                    let saved = journal
                        .root
                        .with_file_name(format!("weft-recovered-{}", journal.id));
                    if saved.is_dir() {
                        return Err(error.context(format!(
                            "interrupted restore preserved at {}",
                            saved.display()
                        )));
                    }
                }
                return Err(error);
            }
        }
        if let Err(error) = journal.finish(dir, true) {
            tracing::warn!("restore committed; cleanup failed: {error}");
        }
        Ok(())
    }

    pub fn resolve_provider(&self, name: &str) -> anyhow::Result<String> {
        let saved = self.data.read().unwrap();
        let mut ids = saved
            .providers
            .iter()
            .filter(|(id, p)| id.as_str() == name || p.name == name);
        let (id, _) = ids
            .next()
            .context("unknown provider on the selected machine")?;
        ensure!(ids.next().is_none(), "ambiguous provider, use its ID");
        Ok(id.clone())
    }

    pub fn provider(&self, id: &str) -> Result<Provider, String> {
        self.data
            .read()
            .unwrap()
            .providers
            .get(id)
            .map(|entry| entry.provider.clone())
            .ok_or_else(|| "select an available provider on this machine".to_string())
    }

    pub fn approved_root(&self, target: &str) -> Option<String> {
        self.data
            .read()
            .unwrap()
            .providers
            .values()
            .find(|entry| destination(&entry.provider) == target)
            .map(|entry| entry.provider.root().to_owned())
    }

    pub fn env(&self, id: &str) -> Result<Env, String> {
        self.data
            .read()
            .unwrap()
            .environments
            .get(id)
            .cloned()
            .ok_or_else(|| "restore this preset's environment on this machine".to_string())
    }

    pub fn env_at(&self, id: Option<&str>, cwd: &Path) -> Result<Env, String> {
        let mut env = id.map(|key| self.env(key)).transpose()?.unwrap_or_default();
        check_home(&env)?;
        let data = self.data.read().unwrap();
        let dirs = data.relocated.get(id.unwrap_or_default());
        if dirs.is_some() || !data.relative.is_empty() {
            let canonical = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
            for key in ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] {
                if let Some(value) = env.get_mut(key).filter(|v| data.relative.contains(*v)) {
                    let project = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
                    value.push('-');
                    value.push_str(&weft_common::relay::hex(&project));
                }
            }
            if let Some(extras) = dirs.and_then(|dirs| dirs.get(&canonical)) {
                env.extend(extras.clone());
            }
        }
        Ok(env)
    }

    pub async fn apply(&self, config: Arc<Config>, action: ProfileAction) -> anyhow::Result<Reply> {
        ensure!(
            !config.data_dir.as_os_str().is_empty(),
            "wait for machine registration"
        );
        match action {
            ProfileAction::Models { ref id } => {
                let mut provider = self.provider(id).map_err(anyhow::Error::msg)?;
                if config.via {
                    provider.base_url = format!("{}/to/{}", config.door, destination(&provider));
                }
                let models = weft_common::models::list(&provider).await.map_err(|_| {
                    anyhow::anyhow!("check provider address, key and exit settings")
                })?;
                Ok(Reply::ProviderModels { models })
            }
            ProfileAction::NativeModels {
                preset_id,
                project_id,
            } => {
                let project = config
                    .projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .context("unknown project")?;
                let launch = crate::session::preset_launch(&config, &preset_id, &project.cwd, None)
                    .map_err(anyhow::Error::msg)?;
                Ok(Reply::ProviderModels {
                    models: crate::agent::native_models(&launch).await,
                })
            }
            ProfileAction::List => Ok(self.data.read().unwrap().list(None)),
            _ => {
                let store = self.clone();
                // Finish the decision even if the requesting client disconnects.
                tokio::spawn(async move {
                    let _guard = WRITER.lock().await;
                    let before = store.snapshot();
                    let mut data = before.as_ref().clone();
                    let removing = match &action {
                        ProfileAction::Delete { id, .. } => Some(id.clone()),
                        _ => None,
                    };
                    let reply = data.change(&config, action)?;
                    if removing.is_some() {
                        let id = store.publish(&data, removing);
                        if let Err(error) = store.accepted(&id).await {
                            store.publish(&before, None);
                            return Err(error);
                        }
                    }
                    let written = tokio::task::spawn_blocking(move || {
                        crate::sealed::write(&config.data_dir, FILE, &data)?;
                        Ok::<_, anyhow::Error>(data)
                    })
                    .await?;
                    let data = written.inspect_err(|_| {
                        store.publish(&before, None);
                    })?;
                    let added = data.providers.len() > before.providers.len();
                    let id = store.install(data);
                    // A quick creation immediately after saving must see the new ID.
                    if added {
                        let _ = store.accepted(&id).await;
                    }
                    Ok(reply)
                })
                .await?
            }
        }
    }
}

/// File overrides can point anywhere inside a project, under any name.
pub(crate) const LOGIN_FILES: [&str; 3] = [
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GHA_CREDS_PATH",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
];

fn login_key(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    key.contains("OAUTH")
        || key.ends_with("_ACCESS_TOKEN")
        || key.ends_with("_REFRESH_TOKEN")
        || key.ends_with("_ID_TOKEN")
        || key.ends_with("_AUTH_TOKEN")
        || LOGIN_FILES.contains(&key.as_str())
        || matches!(
            key.as_str(),
            "OPENAI_SESSION_TOKEN"
                | "CHATGPT_SESSION_TOKEN"
                | "CODEX_AUTH_JSON"
                | "ANTIGRAVITY_CLI_TOKEN"
                | "AGY_TOKEN"
        )
}

impl Contents {
    pub(crate) fn validate<'a>(
        &self,
        presets: impl Iterator<Item = &'a Preset>,
        mut providers: impl Iterator<Item = &'a String>,
    ) -> anyhow::Result<()> {
        ensure!(
            providers.all(|id| self.providers.contains_key(id)),
            "A thread provider is missing. Restore the machine from backup."
        );
        for preset in presets {
            if let Some(id) = &preset.env_id {
                let env = self.environments.get(id).context(
                    "The environment for a preset is missing. Restore the machine from backup.",
                )?;
                check_home(env).map_err(anyhow::Error::msg)?;
            }
        }
        Ok(())
    }

    pub(crate) fn normalize(&mut self) {
        for env in self.environments.values_mut() {
            normalize_env(env);
        }
    }

    fn list(&self, selected: Option<String>) -> Reply {
        let mut providers: Vec<_> = self
            .providers
            .iter()
            .map(|(id, entry)| ProviderInfo {
                id: id.clone(),
                name: entry.name.clone(),
                revision: entry.revision.clone(),
                base_url: entry.provider.base_url.clone(),
                key_set: !entry.provider.api_key.is_empty(),
            })
            .collect();
        providers.sort_by(|a, b| a.name.cmp(&b.name));
        Reply::Profiles {
            providers,
            selected,
        }
    }

    fn change(&mut self, config: &Config, action: ProfileAction) -> anyhow::Result<Reply> {
        match action {
            ProfileAction::Save {
                id,
                revision,
                name,
                base_url,
                api_key,
            } => {
                ensure!(
                    base_url.len() <= 2048 && !base_url.contains(['\\', '\r', '\n']),
                    "invalid provider URL"
                );
                let url = reqwest::Url::parse(base_url.trim()).context("invalid provider URL")?;
                let local = weft_common::models::local(&url);
                ensure!(
                    (url.scheme() == "https" || url.scheme() == "http" && local)
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.query().is_none()
                        && url.fragment().is_none(),
                    "use HTTPS or a local loopback address"
                );
                let mut name = name.trim().to_owned();
                let taken = |value: &str| {
                    self.providers
                        .iter()
                        .any(|(key, entry)| Some(key) != id.as_ref() && entry.name == value)
                };
                if name.is_empty() {
                    let base = url
                        .host_str()
                        .unwrap()
                        .chars()
                        .take(140)
                        .collect::<String>();
                    name = base.clone();
                    let mut number = 1;
                    while taken(&name) {
                        number += 1;
                        name = format!("{base} ({number})");
                    }
                }
                ensure!(
                    name.len() <= 160 && !taken(&name),
                    "choose another provider name"
                );
                let mut provider = Provider {
                    base_url: url.as_str().trim_end_matches('/').to_string(),
                    api_key: api_key.unwrap_or_default(),
                };
                ensure!(
                    provider.api_key.len() <= 16384 && !provider.api_key.contains(['\n', '\r']),
                    "invalid provider key"
                );
                if let Some(id) = &id {
                    let current = self.providers.get(id).context("provider was removed")?;
                    ensure!(
                        revision.as_ref() == Some(&current.revision),
                        "provider changed; reopen it"
                    );
                    if provider.api_key.is_empty() && !current.provider.api_key.is_empty() {
                        ensure!(
                            provider.root() == current.provider.root(),
                            "enter a new key for a new address"
                        );
                        provider.api_key.clone_from(&current.provider.api_key);
                    }
                }
                let id = id.unwrap_or_else(new_id);
                self.providers.insert(
                    id.clone(),
                    Entry {
                        name,
                        revision: new_id(),
                        provider,
                    },
                );
                Ok(self.list(Some(id)))
            }
            ProfileAction::Delete { id, revision } => {
                ensure!(
                    !config
                        .sessions
                        .values()
                        .any(|s| s.provider_id.as_ref() == Some(&id)),
                    "select another provider for the threads using this one first"
                );
                ensure!(
                    self.providers
                        .get(&id)
                        .is_some_and(|entry| entry.revision == revision),
                    "provider changed; reopen it"
                );
                self.providers.remove(&id);
                Ok(self.list(None))
            }
            _ => bail!("invalid profile operation"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unnamed_providers_keep_distinct_ids_and_preserve_keys_only_at_the_same_address() {
        let mut profiles = Contents::default();
        let config = Config::default();
        let save = |existing: Option<(String, String)>, host: &str| ProfileAction::Save {
            api_key: existing.is_none().then(|| "test-value".into()),
            id: existing.as_ref().map(|v| v.0.clone()),
            revision: existing.map(|v| v.1),
            name: String::new(),
            base_url: format!("https://{host}/v1"),
        };
        for _ in 0..2 {
            profiles
                .change(&config, save(None, "provider.example"))
                .unwrap();
        }
        let mut names: Vec<_> = profiles
            .providers
            .values()
            .map(|entry| entry.name.as_str())
            .collect();
        names.sort();
        assert_eq!(names, ["provider.example", "provider.example (2)"]);
        let (id, item) = profiles.providers.first_key_value().unwrap();
        let key = (id.clone(), item.revision.clone());
        assert!(profiles
            .change(&config, save(Some(key.clone()), "other.example"))
            .is_err());
        profiles
            .change(&config, save(Some(key.clone()), "provider.example"))
            .unwrap();
        assert_eq!(profiles.providers[&key.0].provider.api_key, "test-value");
        assert!(profiles
            .change(&config, save(Some(key), "provider.example"))
            .is_err());
    }
}
