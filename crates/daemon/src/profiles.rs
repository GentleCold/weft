//! Machine-local provider credentials and bot environment overrides.
//! The hub and the client cache only the opaque ids of new profiles.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, RwLock};

use anyhow::{bail, ensure, Context};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use weft_common::new_id;
use weft_proto::{ProfileAction, Provider, ProviderInfo, Reply};

use crate::session::Config;

static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const FILE: &str = "profiles.enc";
const STAGED: &str = "profiles.restore.enc";

type Env = BTreeMap<String, String>;

#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    name: String,
    revision: String,
    provider: Provider,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Contents {
    providers: BTreeMap<String, Entry>,
    pub(crate) environments: BTreeMap<String, Env>,
}

/// Disk writes are serialized separately. Launching a bot only takes a
/// snapshot, even while a slow filesystem is committing a change.
#[derive(Default, Clone)]
pub struct Profiles(Arc<RwLock<Arc<Contents>>>);

pub fn destination(provider: &Provider) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(provider.root().as_bytes()))
}

impl Profiles {
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        // A crash after writing profiles but before SQLite commits must
        // not leave an apparently occupied target. A staged marker belongs
        // only to an initially empty destination.
        if let Some(restoration) = crate::sealed::read::<String>(dir, STAGED)? {
            if !crate::archive::committed(dir, &restoration)? && dir.join(FILE).try_exists()? {
                std::fs::remove_file(dir.join(FILE))?;
            }
            std::fs::remove_file(dir.join(STAGED))?;
        }
        let data: Contents = crate::sealed::read(dir, FILE)?.unwrap_or_default();
        Ok(Self(Arc::new(RwLock::new(Arc::new(data)))))
    }

    pub fn archive(&self, config: &Config) -> Contents {
        let mut data = self.0.read().unwrap().as_ref().clone();
        for bot in config.bots.values() {
            if !bot.env.is_empty() && bot.env_id.is_none() {
                data.environments.insert(bot.id.clone(), bot.env.clone());
            }
            if !bot.native_auth && bot.provider_id.is_none() {
                if let Some(provider) = config.provider.as_ref() {
                    data.providers
                        .entry(bot.machine_id.clone())
                        .or_insert_with(|| Entry {
                            name: "Imported provider".into(),
                            provider: provider.clone(),
                            revision: new_id(),
                        });
                }
            }
        }
        data
    }

    pub fn restore(
        &self,
        dir: &Path,
        data: Contents,
        restoration: &str,
        commit: impl FnOnce() -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let _guard = WRITER.blocking_lock();
        ensure!(
            !dir.join(FILE).try_exists()?,
            "restore requires an empty machine"
        );
        crate::sealed::write(dir, STAGED, &restoration)?;
        if let Err(error) = crate::sealed::write(dir, FILE, &data).and_then(|()| commit()) {
            let _ = std::fs::remove_file(dir.join(FILE));
            let _ = std::fs::remove_file(dir.join(STAGED));
            return Err(error);
        }
        let _ = std::fs::remove_file(dir.join(STAGED));
        *self.0.write().unwrap() = Arc::new(data);
        Ok(())
    }

    pub fn provider(&self, id: &str) -> Result<Provider, String> {
        self.0
            .read()
            .unwrap()
            .providers
            .get(id)
            .map(|entry| entry.provider.clone())
            .ok_or_else(|| "select an available provider on this machine".to_string())
    }

    pub fn approved_root(&self, target: &str) -> Option<String> {
        self.0
            .read()
            .unwrap()
            .providers
            .values()
            .find(|entry| destination(&entry.provider) == target)
            .map(|entry| entry.provider.root().to_owned())
    }

    pub fn env(&self, id: &str) -> Result<Env, String> {
        self.0
            .read()
            .unwrap()
            .environments
            .get(id)
            .cloned()
            .ok_or_else(|| "restore this bot's environment on this machine".to_string())
    }

    pub async fn apply(&self, config: Arc<Config>, action: ProfileAction) -> anyhow::Result<Reply> {
        ensure!(
            !config.data_dir.as_os_str().is_empty(),
            "wait for machine registration"
        );
        match action {
            ProfileAction::Models { ref id } => {
                let mut provider = self.provider(id).map_err(anyhow::Error::msg)?;
                if config.via.is_some() {
                    provider.base_url = format!("{}/to/{}", config.door, destination(&provider));
                }
                let models = weft_common::models::list(&provider).await.map_err(|_| {
                    anyhow::anyhow!("check provider address, key and exit settings")
                })?;
                Ok(Reply::ProviderModels { models })
            }
            ProfileAction::ReadEnv { id } => {
                ensure!(
                    config
                        .bots
                        .values()
                        .any(|bot| bot.env_id.as_ref() == Some(&id)),
                    "unknown environment"
                );
                let env = self.env(&id).map_err(anyhow::Error::msg)?;
                Ok(Reply::Environment { id, env })
            }
            ProfileAction::List => Ok(self.0.read().unwrap().list(None)),
            _ => {
                let guard = WRITER.lock().await;
                let store = self.clone();
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    let mut data = store.0.read().unwrap().as_ref().clone();
                    let reply = data.change(&config, action)?;
                    crate::sealed::write(&config.data_dir, FILE, &data)?;
                    *store.0.write().unwrap() = Arc::new(data);
                    Ok(reply)
                })
                .await?
            }
        }
    }
}

impl Contents {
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
                let name = name.trim().to_string();
                ensure!(
                    !name.is_empty() && name.len() <= 160,
                    "enter a provider name"
                );
                ensure!(
                    !self
                        .providers
                        .iter()
                        .any(|(key, entry)| Some(key) != id.as_ref() && entry.name == name),
                    "choose another provider name"
                );
                ensure!(
                    base_url.len() <= 2048 && !base_url.contains(['\\', '\r', '\n']),
                    "invalid provider URL"
                );
                let url = reqwest::Url::parse(base_url.trim()).context("invalid provider URL")?;
                let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
                ensure!(
                    (url.scheme() == "https" || url.scheme() == "http" && local)
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.query().is_none()
                        && url.fragment().is_none(),
                    "use HTTPS or a local loopback address"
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
                        .bots
                        .values()
                        .any(|bot| bot.provider_id.as_ref() == Some(&id)),
                    "select another provider for the bots using this one first"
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
            ProfileAction::SaveEnv { env } => {
                ensure!(
                    env.len() <= 256
                        && env.iter().all(|(k, v)| !k.is_empty()
                            && !k.contains(['=', '\0'])
                            && !v.contains('\0')
                            && k.len() + v.len() <= 65536),
                    "invalid bot environment"
                );
                let id = self
                    .environments
                    .iter()
                    .find(|(_, value)| **value == env)
                    .map(|(key, _)| key.clone())
                    .unwrap_or_else(new_id);
                self.environments.insert(id.clone(), env.clone());
                Ok(Reply::Environment { id, env })
            }
            _ => bail!("invalid profile operation"),
        }
    }
}
