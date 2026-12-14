//! Who is told that a session wants a look: the devices someone is at, or
//! every device and the push address when the user is at none.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;
use weft_proto::HubToClient;

use super::{Client, Hub, Reply};
use crate::push::{self, Notice};
use crate::store::SETTINGS;

/// A device says it is in use every 20 seconds; one that has not for this
/// long is taken as left.
const PRESENCE_LEASE: Duration = Duration::from_secs(50);
/// How long a session that wants a look waits before anyone is told: a
/// device that shows it reads it in this time, and a turn that only ended to
/// start the next queued prompt has moved on.
const NOTIFY_GRACE: Duration = Duration::from_millis(1500);

impl Client {
    fn present(&self, now: Instant) -> bool {
        self.present_until.is_some_and(|until| until > now)
    }
}

impl Hub {
    /// Notes whether someone is at the device behind `client`.
    pub(super) fn presence(self: &Arc<Self>, client: u64, present: bool) {
        if let Some(client) = self.inner.lock().unwrap().clients.get_mut(&client) {
            client.present_until = present.then(|| Instant::now() + PRESENCE_LEASE);
        }
        if present {
            self.look_for_release();
        }
    }

    /// Tells the user about the state session `id` reached with `event`
    /// once it has had `NOTIFY_GRACE` to be read or to move on.
    pub(super) fn notify_later(self: &Arc<Self>, id: &str, event: u64) {
        let (hub, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            tokio::time::sleep(NOTIFY_GRACE).await;
            hub.notify(&id, event);
        });
    }

    /// Tells the user about the state a session reached with `event`,
    /// unless the session was read or has moved on since. The devices the
    /// user is at are told; when there is none, every device is, and the
    /// notice goes to the push address.
    fn notify(&self, id: &str, event: u64) {
        let inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.get(id) else {
            return;
        };
        if inner.recycled(session) || !session.unread || inner.last_event.get(id) != Some(&event) {
            return;
        }
        let state = session.state;
        let bot = inner.bots.get(&session.bot_id);
        let bot = bot.map(|bot| bot.name.as_str()).unwrap_or_default();
        let Some(notice) = Notice::about(&session.title, bot, state) else {
            return;
        };
        let now = Instant::now();
        let anyone = inner.clients.values().any(|client| client.present(now));
        let push = (!anyone).then(|| inner.push.clone()).flatten();
        for client in inner
            .clients
            .values()
            .filter(|client| !anyone || client.present(now))
        {
            let _ = client.reply.send(HubToClient::Notify {
                session_id: id.to_string(),
                title: notice.title.clone(),
                text: notice.text.clone(),
                pushed: push.is_some(),
            });
        }
        if let Some(url) = push {
            tokio::spawn(async move {
                if let Err(problem) = push::post(&url, &notice).await {
                    tracing::warn!("push failed: {problem}");
                }
            });
        }
    }

    /// Sets the push address. An empty one turns the push off.
    pub(super) fn set_push(&self, url: String) -> Result<(), &'static str> {
        let url = url.trim().to_string();
        if !url.is_empty() && !push::is_address(&url) {
            return Err("the push address has to start with http:// or https://");
        }
        let mut inner = self.inner.lock().unwrap();
        inner.push = (!url.is_empty()).then_some(url.clone());
        match &inner.push {
            Some(url) => self.store.put(SETTINGS, "push", url),
            None => self.store.delete(SETTINGS, "push"),
        }
        self.emit(HubToClient::PushChanged { push: url });
        Ok(())
    }

    /// Posts a test notice to the push address and answers `reply` with how
    /// it went.
    pub(super) fn test_push(&self, request_id: String, reply: Reply) {
        let url = self.inner.lock().unwrap().push.clone();
        tokio::spawn(async move {
            let error = match url {
                None => Some("no push address is set".to_string()),
                Some(url) => push::post(&url, &Notice::test()).await.err(),
            };
            let _ = reply.send(HubToClient::PushTested { request_id, error });
        });
    }
}
