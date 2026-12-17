//! Ordinary v3 sessions fit in their original record. Longer sessions keep
//! the same metadata and carry consecutive batches in the same gzip stream.
use std::collections::BTreeMap;
use std::io::{Read, Write};

use anyhow::{ensure, Result};
use rusqlite::{Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use weft_proto::{Attachment, Item, ItemBody};

use super::{
    attachments, item_attachments, links, read, store, thread, write, Meta, Points, Record,
    UploadAliases,
};

const ROWS: usize = 512;
const BYTES: usize = 2 << 20;

#[cfg(test)]
mod tests;

fn validate_meta(meta: &Meta, length: u64) -> Result<()> {
    ensure!(
        crate::session::version_reservation(meta.seq, length).is_some()
            && u32::try_from(length).is_ok()
            && [meta.usage.input, meta.usage.output, meta.usage.cached]
                .into_iter()
                .all(|value| value < 1 << 53),
        "session counters exceed the supported range"
    );
    Ok(())
}

fn check_point(body: &ItemBody, nested: bool) -> Result<()> {
    ensure!(
        !nested && body.starts_turn(),
        "checkpoint must belong to a turn-start prompt"
    );
    Ok(())
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Batch {
    pub items: Vec<Item>,
    pub points: Points,
    pub upload_ids: BTreeMap<u64, Vec<String>>,
}

pub(super) struct Source<'a> {
    db: &'a Connection,
    id: &'a str,
    pub length: usize,
}

impl<'a> Source<'a> {
    pub fn new(db: &'a Connection, id: &'a str, meta: &mut Meta) -> Result<Self> {
        let (length, seq) = db.query_row(
            "SELECT (SELECT coalesce(max(ord)+1,0) FROM items WHERE session=?1),
                    (SELECT coalesce(max(seq),0) FROM items WHERE session=?1)",
            [id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )?;
        meta.seq = meta.seq.max(seq.try_into()?);
        validate_meta(meta, length.try_into()?)?;
        let length = length.try_into()?;
        Ok(Self { db, id, length })
    }

    // Native files and the omission notice depend on every run, even
    // when a secret question and the next fresh prompt are pages apart.
    pub fn checkpoints(
        &self,
        start: u64,
        end: u64,
        private: &mut bool,
        skipped: &mut bool,
    ) -> Result<Points> {
        let mut stmt = self.db.prepare_cached(
            "SELECT ord,point,body,parent IS NOT NULL FROM items WHERE session=?1 AND ord>=?2 AND ord<?3
             AND (point IS NOT NULL OR json_extract(body,'$.kind')='question') ORDER BY ord",
        )?;
        let mut rows = stmt.query((self.id, i64::try_from(start)?, i64::try_from(end)?))?;
        let mut marks = Points::new();
        while let Some(row) = rows.next()? {
            let point = row
                .get_ref(1)?
                .as_str_or_null()?
                .map(serde_json::from_str)
                .transpose()?;
            let body = store::json_field(row, 2)?;
            if point.is_some() {
                check_point(&body, row.get(3)?)?;
            }
            match body {
                ItemBody::User { .. } if point == Some(None) => *private = false,
                ItemBody::Question { questions, .. } if questions.iter().any(|q| q.secret) => {
                    *private = true
                }
                _ => {}
            }
            if let Some(point) = point {
                if *private {
                    *skipped = true;
                } else {
                    marks.insert(row.get::<_, i64>(0)?.try_into()?, point);
                }
            }
        }
        Ok(marks)
    }

    pub fn pack(
        &self,
        out: &mut impl Write,
        mut points: Points,
        copies: &thread::Copies,
        aliases: &mut UploadAliases,
        mut relocate: impl FnMut(&mut Attachment) -> Result<()>,
        header: impl FnOnce(Option<u64>, Batch) -> Record,
    ) -> Result<()> {
        let mut stmt = self.db.prepare(
            "SELECT ord,id,seq,at,parent,body,upload_ids FROM items WHERE session=?1 ORDER BY ord",
        )?;
        let mut rows = stmt.query([self.id])?;
        let mut batch = Batch::default();
        let mut bytes = 0;
        let mut next = 0;
        let mut header = Some(header);
        while let Some(row) = rows.next()? {
            let mut item = Item {
                ord: row.get::<_, i64>(0)?.try_into()?,
                id: row.get(1)?,
                seq: row.get::<_, i64>(2)?.try_into()?,
                at: row.get::<_, i64>(3)?.try_into()?,
                parent: row.get(4)?,
                source_bytes: None,
                body: store::json_field(row, 5)?,
            };
            ensure!(item.ord == next, "invalid item order");
            ensure!(item.seq > 0 && item.at < 1 << 53, "invalid item counters");
            ensure!(
                !matches!(item.body, ItemBody::User { active: true, .. }),
                "Wait for the active turn in session {} to finish.",
                self.id
            );
            crate::session::detach_copy(&mut item);
            let slice = std::slice::from_mut(&mut item);
            item_attachments(slice, |file| {
                relocate(file)?;
                aliases.current(&file.path, &file.path)
            })?;
            if !copies.is_empty() {
                thread::retarget_items(copies, slice);
            }
            let ids: Option<Vec<String>> = match row.get_ref(6)?.as_str_or_null()? {
                Some(raw) => Some(serde_json::from_str(raw)?),
                None => match &item.body {
                    ItemBody::User { attachments, .. } if !attachments.is_empty() => Some(
                        attachments
                            .iter()
                            .map(|file| file.path[..32].to_owned())
                            .collect(),
                    ),
                    _ => None,
                },
            };
            let point = points.remove(&next);
            // The stored body is already JSON. Avoid serializing long prose
            // twice. The exact encoded record limit is enforced by write().
            let size = row.get_ref(5)?.as_bytes()?.len()
                + item.id.len()
                + item.parent.as_ref().map_or(0, String::len)
                + crate::session::json_bytes(&(&point, &ids))
                + 128;
            if !batch.items.is_empty()
                && (batch.items.len() == ROWS || size > BYTES.saturating_sub(bytes))
            {
                if let Some(header) = header.take() {
                    write(out, header(Some(self.length as u64), Batch::default()))?;
                }
                aliases.collect(&batch.items, &batch.upload_ids)?;
                write(
                    out,
                    Record::Rows {
                        id: self.id.into(),
                        batch: std::mem::take(&mut batch),
                    },
                )?;
                bytes = 0;
            }
            if let Some(point) = point {
                batch.points.insert(next, point);
            }
            if let Some(ids) = ids {
                batch.upload_ids.insert(next, ids);
            }
            batch.items.push(item);
            bytes += size;
            next += 1;
        }
        ensure!(
            next == self.length as u64 && points.is_empty(),
            "incomplete session"
        );
        aliases.collect(&batch.items, &batch.upload_ids)?;
        if let Some(header) = header {
            if bytes <= BYTES {
                return write(out, header(None, batch));
            }
            write(out, header(Some(self.length as u64), Batch::default()))?;
        }
        write(
            out,
            Record::Rows {
                id: self.id.into(),
                batch,
            },
        )
    }
}

pub(super) struct Restore<'a> {
    pub source: &'a str,
    pub id: &'a str,
    pub tx: &'a Transaction<'a>,
    pub length: Option<u64>,
}

impl Restore<'_> {
    pub fn install(
        &self,
        input: &mut impl Read,
        first: Batch,
        meta: &mut Meta,
        aliases: &mut UploadAliases,
        redirect: &mut links::Links,
        mut relocate: impl FnMut(&mut Attachment) -> Result<String>,
    ) -> Result<(usize, Points)> {
        let length = self.length.unwrap_or(first.items.len() as u64);
        validate_meta(meta, length)?;
        if self.length.is_some() {
            ensure!(
                length > 0
                    && first.items.is_empty()
                    && first.points.is_empty()
                    && first.upload_ids.is_empty(),
                "invalid streamed session"
            );
        }
        let mut visit = |file: &mut Attachment, aliases: &mut UploadAliases| {
            let stable = relocate(file)?;
            aliases.current(&stable, &file.path)
        };
        attachments(meta, |file| visit(file, aliases))?;
        let mut points = Points::new();
        let mut next = 0;
        let mut batch = first;
        loop {
            let end = next + batch.items.len() as u64;
            ensure!(end <= length, "invalid batch length");
            item_attachments(&mut batch.items, |file| visit(file, aliases))?;
            aliases.collect(&batch.items, &batch.upload_ids)?;
            for item in &mut batch.items {
                ensure!(
                    item.ord == next
                        && (1..=meta.seq).contains(&item.seq)
                        && item.at < 1 << 53
                        && item.source_bytes.is_none()
                        && !matches!(item.body, ItemBody::User { active: true, .. }),
                    "invalid item"
                );
                crate::session::detach_copy(item);
                store::put_item(self.tx, self.id, item)?;
                if let Some(point) = batch.points.remove(&next) {
                    check_point(&item.body, item.parent.is_some())?;
                    store::put_point(self.tx, self.id, next, &point)?;
                    if point.is_some() {
                        points.insert(next, point);
                    }
                }
                if let Some(ids) = batch.upload_ids.remove(&next) {
                    self.tx
                        .prepare_cached(
                            "UPDATE items SET upload_ids=?3 WHERE session=?1 AND ord=?2",
                        )?
                        .execute((self.id, i64::try_from(next)?, serde_json::to_string(&ids)?))?;
                }
                next += 1;
            }
            ensure!(batch.upload_ids.is_empty(), "unexpected upload references");
            ensure!(batch.points.is_empty(), "invalid thread checkpoint");
            if next == length {
                break;
            }
            drop(batch.items);
            let Record::Rows { id, batch: more } = read(input)? else {
                anyhow::bail!("incomplete session")
            };
            ensure!(
                id == self.source && !more.items.is_empty() && more.items.len() <= ROWS,
                "invalid session batch"
            );
            batch = more;
        }
        redirect.reset(std::mem::take(&mut aliases.resolved));
        redirect.transcript(meta);
        self.rewrite_links(redirect)?;
        Ok((length.try_into()?, points))
    }

    // A link may name an upload in a later batch. Resolve it only after
    // every attachment is known. Seek past each updated staging row.
    fn rewrite_links(&self, redirect: &links::Links) -> Result<()> {
        let mut find = self.tx.prepare(
            "SELECT ord,body FROM items WHERE session=?1 AND ord>=?2
             AND (instr(body,'](')>0 OR instr(body,']:')>0 OR instr(body,'<file://')>0
                  OR instr(body,'\"diffs\":[{')>0) ORDER BY ord LIMIT 1",
        )?;
        let mut update = self
            .tx
            .prepare("UPDATE items SET body=?3 WHERE session=?1 AND ord=?2")?;
        let mut next = 0;
        while let Some((ord, mut body)) = find
            .query_row((self.id, next), |r| {
                Ok((r.get::<_, i64>(0)?, store::json_field(r, 1)?))
            })
            .optional()?
        {
            redirect.body(&mut body);
            update.execute((self.id, ord, serde_json::to_string(&body)?))?;
            next = ord + 1;
        }
        Ok(())
    }
}
