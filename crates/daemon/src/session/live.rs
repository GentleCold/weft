//! Subscribers share one bounded tail, regardless of how many devices are
//! reading. A cursor behind the tail catches up from the SQLite version it
//! last delivered. No subscriber can stall the agent or pin an old queue.

use std::collections::VecDeque;
use std::sync::Arc;

use tokio::sync::watch;
use weft_proto::DaemonToClient as Message;

const MAX_BYTES: usize = 2 << 20;
const MAX_EVENTS: usize = 1024;
// Merge *available* updates without waiting to fill a frame. A burst
// over 8 KiB automatically uses the compressed, credit-paced lane.
const BATCH_BYTES: usize = 192 << 10;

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
        // Never cross a cut, a replacement or a different text stream.
        // Check first so an unmergeable neighbour cannot force a copy.
        let mut bytes = *size;
        for (other, size) in tail.events.range(at + 1..) {
            bytes += size;
            if bytes > BATCH_BYTES {
                break;
            }
            match (&*message, &**other) {
                (Message::Upsert { items, .. }, Message::Upsert { items: more, .. })
                    if items
                        .last()
                        .zip(more.first())
                        .is_some_and(|(a, b)| a.ord < b.ord && a.seq < b.seq) =>
                {
                    let Message::Upsert { items, .. } = Arc::make_mut(&mut message) else {
                        unreachable!()
                    };
                    items.extend_from_slice(more);
                }
                (
                    Message::Append { seq, item_id, .. },
                    Message::Append {
                        seq: version,
                        text: delta,
                        item_id: id,
                        ..
                    },
                ) if id == item_id && version > seq => {
                    let Message::Append { text, seq, .. } = Arc::make_mut(&mut message) else {
                        unreachable!()
                    };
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

#[cfg(test)]
mod tests {
    use super::*;
    use weft_proto::{Item, ItemBody};

    fn row(ord: u64, seq: u64) -> Message {
        Message::Upsert {
            session_id: "s".into(),
            items: vec![Item {
                source_bytes: None,
                id: ord.to_string(),
                ord,
                seq,
                at: 0,
                parent: None,
                body: ItemBody::Agent {
                    text: "abc".repeat(80),
                    done: true,
                },
            }],
        }
    }

    #[test]
    fn a_slow_reader_batches_ordered_bursts_without_mutating_the_shared_tail() {
        let live = Live::new();
        let mut fast = live.subscribe();
        let mut slow = live.subscribe();
        for i in 0..100 {
            live.send(row(i, i + 1));
            assert!(
                matches!(&*fast.try_recv().unwrap().unwrap(), Message::Upsert { items, .. } if items.len() == 1)
            );
        }
        live.send(row(99, 101));
        live.send(Message::Cut {
            session_id: "s".into(),
            len: 30,
        });
        live.send(row(30, 102));
        assert!(
            matches!(&*slow.try_recv().unwrap().unwrap(), Message::Upsert { items, .. }
            if items.len() == 100 && items.last().unwrap().seq == 100)
        );
        for reader in [&mut fast, &mut slow] {
            assert!(
                matches!(&*reader.try_recv().unwrap().unwrap(), Message::Upsert { items, .. }
                if items.len() == 1 && items[0].seq == 101)
            );
            assert!(matches!(
                &*reader.try_recv().unwrap().unwrap(),
                Message::Cut { len: 30, .. }
            ));
            assert!(
                matches!(&*reader.try_recv().unwrap().unwrap(), Message::Upsert { items, .. }
                if items[0].ord == 30)
            );
            assert!(reader.try_recv().unwrap().is_none());
        }
    }

    #[test]
    fn append_batches_keep_the_final_version_and_target() {
        let live = Live::new();
        let mut cursor = live.subscribe();
        for (seq, id, text) in [(1, "a", "a"), (2, "a", "b"), (3, "b", "c")] {
            live.send(Message::Append {
                session_id: "s".into(),
                item_id: id.into(),
                seq,
                text: text.into(),
            });
        }
        assert!(
            matches!(&*cursor.try_recv().unwrap().unwrap(), Message::Append { item_id, seq: 2, text, .. }
            if item_id == "a" && text == "ab")
        );
        assert!(
            matches!(&*cursor.try_recv().unwrap().unwrap(), Message::Append { item_id, seq: 3, text, .. }
            if item_id == "b" && text == "c")
        );
    }
}
