//! Auxiliary thread records are streamed after their owner.
use std::collections::HashMap;
use std::io::Write;

use anyhow::{ensure, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use weft_proto::{HistoryLink, Item, ItemBody, SideNote};

use super::{write, Record};
use crate::store;

pub(super) type Copies<'a> = HashMap<&'a str, &'a HistoryLink>;

#[derive(Serialize, Deserialize)]
pub(super) enum Entry {
    Withdrawn(String),
    Aside(SideNote),
    // Read past a retired v3 entry without retaining or re-emitting its payload.
    #[serde(skip_serializing)]
    Revision(serde::de::IgnoredAny),
}

impl Entry {
    pub fn install(self, db: &Connection, id: &str) -> Result<()> {
        match self {
            Self::Withdrawn(key) => {
                ensure!(
                    !key.is_empty() && key.len() <= 4096,
                    "invalid prompt receipt"
                );
                db.execute("INSERT INTO withdrawn VALUES(?1,?2)", [id, &key])?;
            }
            Self::Aside(note) => store::save_aside(db, id, &note)?,
            Self::Revision(_) => {}
        }
        Ok(())
    }
}

// Only remap the fixed-width thread ID in references. Leave historical
// suffixes and arbitrary hexadecimal text in code intact.
pub(super) fn links(text: &mut String, copies: &Copies) {
    if copies.is_empty() {
        return;
    }
    let mut offset = 0;
    while let Some(i) = text[offset..].find("@{") {
        offset += i + 2;
        let Some((id, suffix)) = text[offset..].split_at_checked(32) else {
            continue;
        };
        if suffix.starts_with(['}', '#', '~', '!']) {
            if let Some(link) = copies.get(id) {
                text.replace_range(offset..offset + 32, &link.target);
                offset += 32;
            }
        }
    }
}

fn side(note: &mut SideNote, copies: &Copies) {
    links(&mut note.question, copies);
    if let Some(answer) = &mut note.answer {
        links(answer, copies);
    }
}

fn remap(copies: &Copies, id: &mut String) {
    if let Some(link) = copies.get(id.as_str()) {
        id.clone_from(&link.target);
    }
}

pub(super) fn retarget(copies: &Copies, meta: &mut store::Meta) {
    // An unmapped sender remains external. Never convert an incoming
    // notification into an instruction from the local user.
    links(&mut meta.draft, copies);
    for wake in &mut meta.wakes {
        links(&mut wake.text, copies);
    }
    for queued in &mut meta.queue {
        // A transfer cannot re-authorize a pending send on the new machine.
        queued.notify = None;
        if let Some(sender) = queued.route.as_mut().and_then(|r| r.source.as_mut()) {
            remap(copies, sender);
        }
        links(&mut queued.text, copies);
    }
    if let Some(note) = &mut meta.side {
        side(note, copies);
    }
}

pub(super) fn retarget_items(copies: &Copies, items: &mut [Item]) {
    for item in items {
        match &mut item.body {
            ItemBody::Dispatch {
                sender,
                thread,
                text,
                ..
            } => {
                remap(copies, sender);
                remap(copies, thread);
                links(text, copies);
            }
            ItemBody::User {
                route: Some(route), ..
            } => {
                if let Some(sender) = &mut route.source {
                    remap(copies, sender);
                }
            }
            _ => {}
        }
        if let ItemBody::User {
            references: Some(references),
            ..
        } = &mut item.body
        {
            references.retain_mut(|value| {
                let Some(link) = value.get(..32).and_then(|id| copies.get(id)) else {
                    return false;
                };
                value.replace_range(..32, &link.target);
                true
            });
        }
        if let ItemBody::User { text, .. } | ItemBody::Agent { text, .. } = &mut item.body {
            links(text, copies);
        }
    }
}

pub(super) fn pack(db: &Connection, out: &mut impl Write, id: &str, copies: &Copies) -> Result<()> {
    let mut send = |entry| write(out, Record::Thread(entry));
    let mut keys = db.prepare_cached("SELECT id FROM withdrawn WHERE session=?1 ORDER BY id")?;
    for key in keys.query_map([id], |r| r.get(0))? {
        send(Entry::Withdrawn(key?))?;
    }
    let mut past =
        db.prepare_cached("SELECT exchange FROM asides WHERE session=?1 ORDER BY series,number")?;
    for row in past.query_map([id], |row| store::json_field(row, 0))? {
        let mut note = row?;
        side(&mut note, copies);
        send(Entry::Aside(note))?;
    }
    Ok(())
}

#[test]
fn old_revisions_are_skipped_without_losing_adjacent_thread_records() -> Result<()> {
    let db = Connection::open_in_memory()?;
    store::schema(&db)?;
    let mut archive = Vec::new();
    let receipt = |id: &str| Record::Thread(Entry::Withdrawn(id.into()));
    write(&mut archive, receipt("a"))?;
    let old = br#"{"Thread":{"Revision":{"at":1,"edit":{"base":0,"start":0,"remove":0,"insert":"retired"}}}}"#;
    archive.extend_from_slice(&(old.len() as u64).to_be_bytes());
    archive.extend_from_slice(old);
    write(&mut archive, receipt("b"))?;
    let mut input = archive.as_slice();
    while !input.is_empty() {
        let Record::Thread(entry) = super::read(&mut input)? else {
            panic!("expected thread record")
        };
        entry.install(&db, "thread")?;
    }
    assert!(!db.table_exists(None, "notes")? && !db.table_exists(None, "note_edits")?);
    let mut actual = Vec::new();
    pack(&db, &mut actual, "thread", &Copies::new())?;
    let mut expected = Vec::new();
    write(&mut expected, receipt("a"))?;
    write(&mut expected, receipt("b"))?;
    assert_eq!(actual, expected);
    assert!(serde_json::from_str::<Record>(r#"{"Thread":{"Unknown":{}}}"#).is_err());
    Ok(())
}
