//! Codex and ACP can report usage on either side of a reply. Consume each
//! reading once, within the same main request. Never carry it past a tool,
//! compaction or turn boundary.
use super::{AgentEvent, Events};
use serde_json::Value;
use weft_proto::ContextUsage;

pub(super) fn tokens(value: &Value) -> Option<u32> {
    u32::try_from(value.as_u64()?).ok()
}

pub(super) fn window(value: &Value) -> Option<u32> {
    tokens(value).filter(|&size| size > 0)
}

#[derive(Default)]
pub(super) struct Pending {
    reply: Option<String>,
    reading: Option<ContextUsage>,
    paired: Option<(String, ContextUsage)>,
}

impl Pending {
    pub fn reply(&mut self, events: &Events, id: String) {
        self.reply = Some(id);
        self.pair(events);
    }

    pub fn record(&mut self, events: &Events, reading: ContextUsage) {
        // A repeated final notification isn't a reading for the next reply.
        if self.reply.is_none()
            && self
                .paired
                .as_ref()
                .is_some_and(|(_, last)| *last == reading)
        {
            self.reading = None;
            return;
        }
        self.reading = Some(reading);
        self.pair(events);
    }

    fn pair(&mut self, events: &Events) {
        let Some(reading) = self.reading else { return };
        let Some(id) = self.reply.take() else { return };
        self.reading = None;
        self.paired = Some((id.clone(), reading));
        let _ = events.send(AgentEvent::Context { id, reading });
    }

    // A final correction can follow a provisional reading. Once this
    // request closes it cannot belong to a subsequent reply.
    pub fn finish(&mut self, events: &Events) {
        if let (Some((id, _)), Some(reading)) = (self.paired.take(), self.reading.take()) {
            let _ = events.send(AgentEvent::Context { id, reading });
        }
        self.reply = None;
    }
}
