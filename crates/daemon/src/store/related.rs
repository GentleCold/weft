//! Older rows a panel needs outside the reader's window. Index candidates
//! while the body is in hand, then seek them in descending ordinal order.

use anyhow::{bail, ensure, Context, Result};
use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag};
use rusqlite::{Connection, OptionalExtension};
use weft_proto::{HistorySection, Item, ItemBody, Reply, ToolStatus};

use super::{json_field, text, Store};

// Bits 1, 2 and 4 are deliberately sparse. 8 identifies recallable prompts.
// Match the cheap prefilter in handovers() before parsing Markdown.
// One GLOB finds a ']' followed by '(' or ':' in a serialized body.
pub(super) const PARTS: &str = "CASE category
    WHEN 'agent' THEN CASE WHEN body GLOB '*][(:]*' OR body LIKE '%mermaid%'
        OR body GLOB '*<file://*' THEN 1 ELSE 0 END
    WHEN 'tool' THEN CASE WHEN json_extract(body,'$.status')='done'
        AND json_array_length(body,'$.diffs') > 0 THEN 2 ELSE 0 END
    WHEN 'user' THEN (coalesce(body->'$.attachments','[]')!='[]') +
        CASE WHEN parent IS NULL AND json_extract(body,'$.route.source') IS NULL
            AND json_extract(body,'$.route.wake_at') IS NULL
            THEN 8 + CASE WHEN instr(body,' · ') AND instr(body,'```') THEN 4 ELSE 0 END ELSE 0 END
    ELSE 0 END";

const READ_BYTES: usize = 2 << 20;
const PAGE_BYTES: usize = 256 << 10;
const ROWS: usize = 512;
const PROMPTS: usize = 10;

const POSITION_PAGE: usize = 4096;

fn prompt_positions(db: &Connection, id: &str, before: u64) -> Result<Reply> {
    ensure!(!super::pending_history(db, id)?, "incomplete thread");
    let mut query = db.prepare(
        "SELECT ord FROM item_outline INDEXED BY prompt_items
         WHERE session=?1 AND ord<?2 AND parts & 8 != 0 ORDER BY ord DESC LIMIT ?3",
    )?;
    let mut positions = query
        .query_map((id, upper(before), (POSITION_PAGE + 1) as i64), |row| {
            row.get::<_, i64>(0).map(|ord| ord as u64)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = positions.len() > POSITION_PAGE;
    positions.truncate(POSITION_PAGE);
    positions.reverse();
    Ok(Reply::PromptPositions { positions, more })
}

impl Store {
    pub async fn prompt_positions(&self, id: String, before: u64) -> Result<Reply> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            prompt_positions(&conn, &id, before)
        })
        .await
    }

    pub async fn related(&self, id: String, section: HistorySection, before: u64) -> Result<Reply> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            query(&conn, &id, section, before, || request.check())
        })
        .await
    }
}

#[cfg(test)]
fn read(conn: &Connection, id: &str, section: HistorySection, before: u64) -> Result<Reply> {
    query(conn, id, section, before, || Ok(()))
}

fn upper(before: u64) -> i64 {
    before.min(i64::MAX as u64) as i64
}

fn candidates(conn: &Connection, section: HistorySection) -> Result<rusqlite::Statement<'_>> {
    let mask = match section {
        HistorySection::Remote => {
            // Seek the reserved ID prefix without rebuilding existing outlines.
            return Ok(conn.prepare(
                "SELECT id,ord,seq,at,parent,octets
                 FROM item_outline INDEXED BY message_position
                 WHERE session=?1 AND id GLOB 'weft-remote-*' AND ord<?2 ORDER BY ord DESC",
            )?);
        }
        HistorySection::Files => 1,
        HistorySection::Edits => 2,
        HistorySection::Comments => 4,
        HistorySection::Prompts => 8,
    };
    let candidates = if mask == 8 {
        "INDEXED BY prompt_items WHERE h.parts & 8 != 0"
    } else {
        "INDEXED BY related_items WHERE h.parts & 7 != 0"
    };
    // Look ahead on the outline so "more" never loads a second patch or prompt.
    let stmt = conn.prepare(&format!(
        "SELECT id,ord,seq,at,parent,octets
         FROM item_outline h {candidates} AND h.session=?1 AND h.ord<?2 AND h.parts & {mask} != 0
         ORDER BY h.ord DESC"
    ))?;
    Ok(stmt)
}

fn query(
    conn: &Connection,
    id: &str,
    section: HistorySection,
    before: u64,
    check: impl Fn() -> Result<()>,
) -> Result<Reply> {
    ensure!(!super::pending_history(conn, id)?, "incomplete thread");
    // Prompt navigation also includes steering and excludes wakes. Only
    // the turn index uses the same boundary as the live conversation.
    let turn = if matches!(section, HistorySection::Edits) {
        conn.query_row(
            &format!(
                "SELECT ord,id FROM item_outline INDEXED BY turn_starts
                 WHERE session=?1 AND ord<?2 AND {} ORDER BY ord DESC LIMIT 1",
                super::outline::TURN
            ),
            (id, upper(before)),
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    } else {
        None
    };
    let mut stmt = candidates(conn, section)?;
    let mut body =
        conn.prepare("SELECT body FROM items WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4")?;
    let mut rows = stmt.query((id, upper(before)))?;
    let mut items = Vec::new();
    let (mut raw, mut size) = (0, 0);
    let mut more = false;
    while !matches!(section, HistorySection::Prompts) || items.len() < PROMPTS {
        check()?;
        let Some(row) = rows.next()? else { break };
        let ord: i64 = row.get(1)?;
        if turn.as_ref().is_some_and(|(start, _)| ord <= *start) {
            break;
        }
        // Always allow one complete item so before=items[0].ord advances.
        let bytes = row.get::<_, u32>(5)? as usize;
        if !items.is_empty()
            && (items.len() >= ROWS || size >= PAGE_BYTES || raw + bytes > READ_BYTES)
        {
            more = true;
            break;
        }
        let key: String = row.get(0)?;
        let seq: i64 = row.get(2)?;
        let at: i64 = row.get(3)?;
        ensure!(
            [ord, seq, at]
                .into_iter()
                .all(|n| (0..1 << 53).contains(&n)),
            "invalid related item position"
        );
        // A math fence or a single huge link may require the entire
        // Markdown document. Use the same original reader as the chat
        // instead of blocking the Files cursor on an unbounded item.
        let source = if matches!(section, HistorySection::Files) && bytes > text::INLINE {
            text::excerpt(conn, id, ord, bytes)?
        } else {
            None
        };
        let item = if let Some(source) = source {
            source
        } else {
            let item = Item {
                source_bytes: None,
                body: body.query_row((id, ord, &key, seq), |row| json_field(row, 0))?,
                id: key,
                ord: ord as u64,
                seq: seq as u64,
                at: at as u64,
                parent: row.get(4)?,
            };
            check()?;
            project(item, section)?
        };
        let encoded = crate::session::json_bytes(&item)
            .checked_add(1)
            .context("invalid related item")?;
        if !items.is_empty() && encoded > PAGE_BYTES - size {
            more = true;
            break;
        }
        raw += bytes;
        size += encoded;
        items.push(item);
    }
    items.reverse();
    Ok(Reply::Related {
        items,
        turn: turn.map(|(_, id)| id),
        more,
        indexing: false,
    })
}

fn project(mut item: Item, section: HistorySection) -> Result<Item> {
    use HistorySection::*;
    match &mut item.body {
        ItemBody::User {
            text,
            attachments,
            stats,
            references,
            route,
            reply_to,
            ..
        } if !matches!(section, Edits) => {
            if matches!(section, Files) {
                ensure!(!attachments.is_empty(), "missing related attachments");
                text.clear();
            } else {
                ensure!(
                    item.parent.is_none()
                        && !route
                            .as_ref()
                            .is_some_and(|r| r.source.is_some() || r.wake_at.is_some()),
                    "invalid related prompt"
                );
                if matches!(section, Comments) {
                    attachments.clear();
                    *text = comments(text);
                }
            }
            *stats = None;
            *references = None;
            *reply_to = None;
            *route = None;
        }
        ItemBody::Agent { text, .. } if matches!(section, Files) => compact(text),
        ItemBody::Tool {
            label,
            agent,
            task,
            status: ToolStatus::Done,
            diffs,
            ..
        } if matches!(section, Edits) => {
            label.clear();
            *agent = None;
            *task = None;
            ensure!(
                diffs.iter().all(|diff| diff.source.is_none()),
                "unexpected stored patch source"
            );
            // Assign the original patch indices before applying threadEdits' path filter.
            item = crate::session::summary(&item, true).context("missing related diffs")?;
            if let ItemBody::Tool { diffs, .. } = &mut item.body {
                diffs.retain(|d| {
                    !d.path.is_empty() && d.path.len() <= 4096 && !d.path.contains('\0')
                });
            }
        }
        ItemBody::Permission {
            proposal: Some(plan),
            ..
        } if matches!(section, Remote)
            && matches!(plan.as_ref(), weft_proto::Proposal::Remote { .. }) => {}
        _ => bail!("related item does not match its section"),
    }
    Ok(item)
}

// BranchReview searches for the first matching location after a blank
// line, followed by a bare fence. Keep every possible range in order,
// including a header at index zero which suppresses later matches.
fn comments(text: &str) -> String {
    let mut lines = text.split('\n').enumerate().peekable();
    let mut out = String::new();
    let mut blank = true;
    while let Some((i, line)) = lines.next() {
        let header = blank && line.contains(" · ");
        blank = line.is_empty();
        let Some((_, fence)) = lines.peek() else {
            break;
        };
        if !header || fence.len() < 3 || !fence.bytes().all(|b| b == b'`') {
            continue;
        }
        if out.is_empty() {
            out.push_str(text.split('\n').next().unwrap_or_default());
        }
        if i > 0 {
            out.push_str("\n\n");
            out.push_str(line);
        }
        out.push('\n');
        out.push_str(fence);
    }
    out
}

// handovers() re-lexes these spans with Marked. Keep source spelling,
// nested images, duplicate links and line references: all affect slots.
// A false positive still supplies a small row for the pagination cursor.
fn compact(text: &mut String) {
    // Marked's block math can consume multiple Markdown blocks.
    if text.len() <= 4096
        || text
            .lines()
            .any(|line| line.starts_with("$$") || line.starts_with("\\["))
    {
        return;
    }
    let parser = Parser::new_ext(text, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH);
    let mut events = parser.into_offset_iter();
    let mut spans = Vec::new();
    let mut block = 0..0;
    let mut keep_block = false;
    let mut heading = None;
    while let Some((event, span)) = events.next() {
        let Event::Start(tag) = event else { continue };
        if span.start >= block.end {
            // The parser starts a fence at its first backtick. Marked
            // uses the preceding indentation to dedent the diagram.
            let start = text[..span.start].rfind('\n').map_or(0, |i| i + 1);
            block = start..span.end;
            let source = &text[block.clone()];
            keep_block = matches!(tag, Tag::List(_) | Tag::BlockQuote(_) | Tag::Table(_))
                || source.contains('$')
                || source.contains("\\(");
        }
        match tag {
            Tag::Heading { .. } => heading = Some(block.clone()),
            Tag::CodeBlock(CodeBlockKind::Fenced(name))
                if name
                    .split_whitespace()
                    .next()
                    .is_some_and(|s| s.eq_ignore_ascii_case("mermaid")) =>
            {
                if let Some(title) = heading.take() {
                    spans.push(title);
                }
                spans.push(block.clone());
            }
            Tag::Link { dest_url, id, .. } | Tag::Image { dest_url, id, .. } => {
                // Let the client classify paths. A web link can still
                // contain a local image, visited in a subsequent event.
                if dest_url.starts_with("https://")
                    || dest_url.starts_with("http://")
                    || dest_url.starts_with("data:image/")
                {
                    continue;
                }
                if let Some(def) = events.reference_definitions().get(&id) {
                    spans.push(def.span.clone());
                }
                spans.push(if keep_block { block.clone() } else { span });
            }
            _ => {}
        }
    }
    spans.sort_unstable_by_key(|span| (span.start, std::cmp::Reverse(span.end)));
    let mut result = String::new();
    let mut end = 0;
    for span in spans {
        if span.start < end {
            continue;
        }
        if !result.is_empty() {
            result.push_str("\n\n");
        }
        end = span.end;
        result.push_str(&text[span]);
    }
    if result.len() < text.len() {
        *text = result;
    }
}

#[cfg(test)]
mod tests;
