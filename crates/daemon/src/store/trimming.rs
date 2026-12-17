//! Make a cut durable with its draft and reopened questions. The affected
//! thread stays private until the last page commits. Other threads keep
//! writing, including while a large deletion is being recovered.

use anyhow::{ensure, Result};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::{maintenance::page_end, receipts};

pub(super) struct Trim {
    target: String,
    token: String,
}

impl Trim {
    /// A small suffix needs only the caller's original transaction.
    pub fn begin(tx: &Transaction<'_>, target: &str, keep: Option<u64>) -> Result<Option<Self>> {
        if page(tx, target, keep)? {
            return Ok(None);
        }
        let token = weft_common::new_id();
        let operation = if keep.is_some() { "rewind" } else { "purge" };
        tx.execute(
            "INSERT INTO pending_history(target,token,operation,boundary) VALUES(?1,?2,?3,?4)",
            (
                target,
                &token,
                operation,
                keep.map(i64::try_from).transpose()?,
            ),
        )?;
        Ok(Some(Self {
            target: target.to_owned(),
            token,
        }))
    }

    pub fn advance(&self, db: &mut Connection, streaming: &mut bool) -> Result<bool> {
        super::writer::sync_mode(db, streaming, false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = &self.target;
        // A later purge can supersede a rewind. Never touch a reused ID.
        let keep = tx
            .prepare_cached(
                "SELECT boundary FROM pending_history WHERE target=?1 AND token=?2
                AND operation IN ('rewind','purge')",
            )?
            .query_row((id, &self.token), |r| r.get::<_, Option<i64>>(0))
            .optional()?;
        let Some(keep) = keep else {
            anyhow::bail!("Thread removed during cleanup.")
        };
        let complete = page(&tx, id, keep.map(u64::try_from).transpose()?)?;
        if complete {
            tx.execute("DELETE FROM pending_history WHERE target=?1", [id])?;
        }
        tx.commit()?;
        Ok(complete)
    }
}

fn page(tx: &Transaction<'_>, id: &str, keep: Option<u64>) -> Result<bool> {
    let start = keep.unwrap_or(0);
    let Some(end) = page_end(tx, id, start)? else {
        return Ok(true);
    };
    if keep.is_some() {
        receipts::retire_cut(tx, id, start, end)?;
    } else {
        super::upload_refs::release(tx, id, start as i64, end as i64)?;
    }
    tx.prepare_cached("DELETE FROM items WHERE session=?1 AND ord>=?2 AND ord<?3")?
        .execute((id, start as i64, end as i64))?;
    Ok(!tx
        .prepare_cached("SELECT 1 FROM items WHERE session=?1 AND ord>=?2")?
        .exists((id, start as i64))?)
}

pub(super) fn recover(db: &mut Connection) -> Result<()> {
    while let Some(job) = db.query_row(
        "SELECT target,token FROM pending_history WHERE operation IN ('rewind','purge') LIMIT 1", [],
        |r| Ok(Trim { target:r.get(0)?, token:r.get(1)? })
    ).optional()? {
        ensure!(db.prepare(
            "SELECT 1 FROM pending_history WHERE target=?1 AND
                ((operation='rewind' AND boundary IS NOT NULL AND EXISTS(SELECT 1 FROM sessions WHERE id=?1))
                 OR (operation='purge' AND boundary IS NULL AND NOT EXISTS(SELECT 1 FROM sessions WHERE id=?1)))"
        )?.exists([&job.target])?, "inconsistent thread cleanup");
        while !job.advance(db, &mut false)? {}
    }
    Ok(())
}

#[cfg(test)]
mod tests;
