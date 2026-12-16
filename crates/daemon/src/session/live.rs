//! Subscribers share one bounded tail, regardless of how many devices are
//! reading. A cursor behind the tail catches up from the SQLite version it
//! last delivered. No subscriber can stall the agent or pin an old queue.

use std::collections::VecDeque;
use std::sync::Arc;

use tokio::sync::watch;
use weft_proto::DaemonToClient as Message;

const MAX_BYTES: usize = 2 << 20;
const MAX_EVENTS: usize = 1024;

#[derive(Default)]
struct Tail {
    next: u64,
    bytes: usize,
    events: VecDeque<(Arc<Message>, usize)>,
}

pub struct Live(watch::Sender<Tail>);

impl Live {
    pub fn new() -> Self {
        Self(watch::Sender::new(Tail::default()))
    }

    pub fn idle(&self) -> bool {
        self.0.receiver_count() == 0
    }

    pub fn subscribe(&self) -> Cursor {
        let tail = self.0.subscribe();
        let next = tail.borrow().next;
        Cursor { tail, next }
    }

    pub fn send(&self, message: Message) {
        if self.idle() {
            return;
        }
        let size = std::mem::size_of::<Message>()
            + match &message {
                Message::Append {
                    item_id,
                    text,
                    session_id,
                    ..
                } => item_id.len() + text.len() + session_id.len(),
                _ => super::json_bytes(&message),
            };
        self.0.send_modify(|tail| {
            while !tail.events.is_empty()
                && (tail.bytes + size > MAX_BYTES || tail.events.len() == MAX_EVENTS)
            {
                tail.bytes -= tail.events.pop_front().unwrap().1;
            }
            tail.next += 1;
            // A single very large version is already on disk. Let a reader
            // fetch it with the same credits and budget as any history page.
            if size > MAX_BYTES
                && matches!(message, Message::Upsert { .. } | Message::Append { .. })
            {
                return;
            }
            tail.bytes += size;
            tail.events.push_back((Arc::new(message), size));
        });
    }
}

pub struct Cursor {
    tail: watch::Receiver<Tail>,
    next: u64,
}

impl Cursor {
    pub async fn recv(&mut self) -> Result<Arc<Message>, ()> {
        loop {
            if let Some(message) = self.try_recv()? {
                return Ok(message);
            }
            self.tail.changed().await.map_err(|_| ())?;
        }
    }

    fn try_recv(&mut self) -> Result<Option<Arc<Message>>, ()> {
        let tail = self.tail.borrow_and_update();
        let pending = (tail.next - self.next) as usize;
        if pending == 0 {
            return Ok(None);
        }
        let at = tail.events.len().checked_sub(pending).ok_or(())?;
        let (first, size) = &tail.events[at];
        self.next += 1;
        let mut message = first.clone();
        // Use only the backlog. One turn can finish hundreds of small
        // steps between two credits on a slow connection. Stay inside the
        // live frame budget and never move past an intervening event.
        let mut bytes = *size;
        for (other, size) in tail.events.range(at + 1..) {
            bytes += size;
            if bytes > 7680 {
                break;
            }
            match (Arc::make_mut(&mut message), &**other) {
                (Message::Upsert { items, .. }, Message::Upsert { items: more, .. })
                    if items
                        .last()
                        .zip(more.first())
                        .is_some_and(|(a, b)| a.ord < b.ord && a.seq < b.seq) =>
                {
                    items.extend_from_slice(more);
                }
                (
                    Message::Append {
                        seq, text, item_id, ..
                    },
                    Message::Append {
                        seq: version,
                        text: delta,
                        item_id: id,
                        ..
                    },
                ) if id == item_id => {
                    text.push_str(delta);
                    *seq = *version;
                }
                _ => break,
            }
            self.next += 1;
        }
        Ok(Some(message))
    }
}
