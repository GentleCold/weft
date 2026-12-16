//! A single CLI record can produce several synchronous events. Pause the
//! next read if SQLite falls behind, leaving the command side responsive.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use tokio::sync::{mpsc, Notify};

use super::AgentEvent;

const WINDOW: usize = 32;

#[derive(Default)]
struct Window {
    pending: AtomicUsize,
    available: Notify,
}

#[derive(Clone)]
pub(super) struct Events {
    tx: mpsc::UnboundedSender<AgentEvent>,
    window: Arc<Window>,
}

pub(crate) struct Receiver {
    rx: mpsc::UnboundedReceiver<AgentEvent>,
    window: Arc<Window>,
}

pub(super) fn channel() -> (Events, Receiver) {
    let (tx, rx) = mpsc::unbounded_channel();
    let window = Arc::new(Window::default());
    (
        Events {
            tx,
            window: window.clone(),
        },
        Receiver { rx, window },
    )
}

impl Events {
    pub fn send(&self, event: AgentEvent) -> Result<(), ()> {
        self.window.pending.fetch_add(1, Ordering::Relaxed);
        self.tx.send(event).map_err(|_| ())
    }

    pub async fn ready(&self) {
        while self.window.pending.load(Ordering::Acquire) >= WINDOW {
            self.window.available.notified().await;
        }
    }
}

impl Receiver {
    pub async fn recv(&mut self) -> Option<AgentEvent> {
        let event = self.rx.recv().await?;
        if self.window.pending.fetch_sub(1, Ordering::Release) == WINDOW {
            self.window.available.notify_one();
        }
        Some(event)
    }
}
