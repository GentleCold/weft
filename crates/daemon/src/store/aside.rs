//! Read only the parts of parked items used by a side question.
use std::borrow::Cow;

use anyhow::Context;
use rusqlite::params;
use weft_proto::MessageRoute;

use super::Store;

// Skip patches, tool activity and attachments without allocating them.
#[derive(serde::Deserialize)]
struct Fields<'a> {
    kind: &'a str,
    route: Option<MessageRoute>,
    #[serde(default, borrow)]
    text: Cow<'a, str>,
    #[serde(default, borrow)]
    diffs: Vec<Diff<'a>>,
}

#[derive(serde::Deserialize)]
struct Diff<'a> {
    #[serde(borrow)]
    path: Cow<'a, str>,
}

impl Store {
    /// Consume the live lines in place. Only missing lines need a lookup,
    /// and reading stops as soon as the combined context is full.
    pub(crate) async fn side_progress(
        &self,
        session: String,
        items: Vec<(u64, u64, String, Option<String>)>,
        render: fn(&str, &str, Option<&MessageRoute>, &[&str]) -> Option<String>,
        limit: usize,
        mut remaining: usize,
    ) -> anyhow::Result<(Option<String>, Vec<String>)> {
        self.read(move |db| {
            anyhow::ensure!(!super::pending_history(&db, &session)?, "incomplete thread");
            let mut query = db.prepare(
                "SELECT ord,seq,id,body FROM items WHERE session=?1 AND parent IS NULL
                 AND ord IN (SELECT value FROM json_each(?2)) ORDER BY ord DESC",
            )?;
            let ords: Vec<_> = items
                .iter()
                .filter(|(_, _, _, line)| line.is_none())
                .map(|(ord, ..)| *ord)
                .collect();
            let mut rows = query.query(params![session, serde_json::to_string(&ords)?])?;
            let mut lines = Vec::new();
            let mut source = None;
            for (ord, seq, id, live) in items {
                let line = if let Some(line) = live {
                    line
                } else {
                    let row = rows.next()?.context("missing side context")?;
                    anyhow::ensure!(
                        row.get::<_, i64>(0)? as u64 == ord
                            && row.get::<_, i64>(1)? as u64 == seq
                            && row.get_ref(2)?.as_str()? == id,
                        "side context changed"
                    );
                    let fields: Fields<'_> = serde_json::from_slice(row.get_ref(3)?.as_bytes()?)?;
                    let paths: Vec<_> = fields
                        .diffs
                        .iter()
                        .take(10)
                        .map(|d| d.path.as_ref())
                        .collect();
                    let Some(line) =
                        render(fields.kind, &fields.text, fields.route.as_ref(), &paths)
                    else {
                        continue;
                    };
                    line
                };
                source.get_or_insert(id);
                remaining = remaining.saturating_sub(line.len());
                lines.push(line);
                if remaining == 0 || lines.len() == limit {
                    break;
                }
            }
            Ok((source, lines))
        })
        .await
    }
}
