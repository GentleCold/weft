//! The file list is an index into completed replies. Changing it never
//! edits a transcript, resolves a path or releases an upload.
use std::sync::Arc;

use weft_proto::{FileSelection, ItemBody, Reply};

use super::Session;

// Keep even a full list small enough to fit a single bounded command.
const MAX_REMOVED: usize = 32_768;

impl Session {
    pub(super) async fn change_files(
        &mut self,
        selection: FileSelection,
        restore: bool,
    ) -> Result<Reply, String> {
        let current = self.meta.timeline.hidden_files.clone();
        if current.revision != selection.revision || selection.slots.is_empty() {
            return Err("The file list has changed.".into());
        }
        if selection.slots.len() > MAX_REMOVED {
            return Err("Too many file entries.".into());
        }
        let mut missing = Vec::new();
        let mut slots = current.slots.clone();
        for entry @ (ord, seq, _) in selection.slots {
            let valid = self.items.get(ord as usize).map_or_else(
                || {
                    missing.push((ord, seq));
                    true
                },
                |item| item.seq == seq && matches!(item.body, ItemBody::Agent { done: true, .. }),
            );
            if !valid
                || !(if restore {
                    slots.remove(&entry)
                } else {
                    slots.insert(entry)
                })
            {
                return Err("The selected reply has changed.".into());
            }
        }
        if !missing.is_empty() {
            if !self
                .shared
                .store
                .completed(self.id.clone(), missing)
                .await
                .unwrap_or(false)
            {
                return Err("The selected reply has changed.".into());
            }
            self.writable()?;
        }
        if slots.len() > MAX_REMOVED {
            return Err("Too many file entries.".into());
        }
        let revision = weft_common::new_id();
        self.meta.timeline.hidden_files = Arc::new(FileSelection {
            revision: revision.clone(),
            slots,
        });
        self.save_meta();
        if !self.persist().await {
            return Err("Could not save the file list.".into());
        }
        self.notify_attention();
        Ok(Reply::FilesChanged { revision })
    }
}
