//! The newest release: the hub asks which one it is and tells the clients.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;
use weft_common::{release, VERSION};
use weft_proto::{HubToClient, Release};

use super::Hub;

/// How long the hub takes the newest release it knows of for the newest.
const RELEASE_LEASE: Duration = Duration::from_secs(24 * 3600);
/// A question GitHub did not answer is asked again after this long.
const RELEASE_RETRY: Duration = Duration::from_secs(3600);

impl Hub {
    /// The newest release, for a client that has just got its snapshot;
    /// none while the hub knows of none.
    pub fn release(&self) -> Option<HubToClient> {
        let inner = self.inner.lock().unwrap();
        (inner.release.as_deref()).map(|version| HubToClient::Release(release_of(version)))
    }

    /// What a peer that is turned away is told: why, and the newest release
    /// the hub knows of or else the one it runs. An app that is too old for
    /// this hub updates itself to it.
    pub fn rejected(&self, reason: String) -> HubToClient {
        let inner = self.inner.lock().unwrap();
        let release = release_of(inner.release.as_deref().unwrap_or(VERSION));
        HubToClient::Rejected {
            reason,
            release: Some(release),
        }
    }

    /// Asks which release is the newest, unless it is too early to ask
    /// again, and tells every client when the answer is new.
    /// Called when a device connects or says someone is at it, so a hub
    /// nobody uses asks nothing.
    pub fn look_for_release(self: &Arc<Self>) {
        {
            let mut inner = self.inner.lock().unwrap();
            let now = Instant::now();
            if inner.release_due.is_some_and(|due| now < due) {
                return;
            }
            inner.release_due = Some(now + RELEASE_LEASE);
        }
        let hub = self.clone();
        tokio::spawn(async move {
            let version = match release::latest().await {
                Ok(version) => version,
                Err(err) => {
                    tracing::debug!("cannot learn the newest release: {err:#}");
                    let retry = Instant::now() + RELEASE_RETRY;
                    hub.inner.lock().unwrap().release_due = Some(retry);
                    return;
                }
            };
            let mut inner = hub.inner.lock().unwrap();
            if inner.release.as_deref() == Some(version.as_str()) {
                return;
            }
            if release::newer(&version, VERSION) {
                tracing::info!(
                    "Weft {version} is out; run `weft-hub update` and restart to use it"
                );
            }
            hub.emit(HubToClient::Release(release_of(&version)));
            inner.release = Some(version);
        });
    }
}

/// The release `version`, with where it is found.
fn release_of(version: &str) -> Release {
    Release {
        version: version.to_string(),
        page: release::page(version),
        apk: release::apk(version),
    }
}
