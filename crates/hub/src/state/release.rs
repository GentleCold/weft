//! The newest release: the hub asks which one it is and tells the clients.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;
use weft_common::{release, VERSION};
use weft_proto::HubToClient;

use super::Hub;

/// How long the hub takes the newest release it knows of for the newest.
const RELEASE_LEASE: Duration = Duration::from_secs(3600);

impl Hub {
    /// The newest release, for a client that has just got its snapshot;
    /// none while the hub knows of none.
    pub fn release(&self) -> Option<HubToClient> {
        let inner = self.inner.lock().unwrap();
        inner.release.as_deref().map(release_notice)
    }

    /// Asks which release is the newest, unless it asked within
    /// `RELEASE_LEASE`, and tells every client when the answer is new.
    /// Called when a device connects or says someone is at it, so a hub
    /// nobody uses asks nothing.
    pub fn look_for_release(self: &Arc<Self>) {
        {
            let mut inner = self.inner.lock().unwrap();
            let now = Instant::now();
            if inner
                .release_asked
                .is_some_and(|asked| now.duration_since(asked) < RELEASE_LEASE)
            {
                return;
            }
            inner.release_asked = Some(now);
        }
        let hub = self.clone();
        tokio::spawn(async move {
            let version = match release::latest().await {
                Ok(version) => version,
                Err(err) => return tracing::debug!("cannot learn the newest release: {err:#}"),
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
            hub.emit(release_notice(&version));
            inner.release = Some(version);
        });
    }
}

/// What tells a client that `version` is the newest release.
fn release_notice(version: &str) -> HubToClient {
    HubToClient::Release {
        version: version.to_string(),
        page: release::page(version),
        apk: release::apk(version),
    }
}
