//! Exceptionally long replies must not monopolize a connection or make a
//! thread impossible to reopen. Only the original row is durable. A page
//! request can address just that row, at the same immutable version.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::io::{Read as _, Write};
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use rusqlite::{Connection, OptionalExtension};
use serde_json::value::RawValue;
use tokio::sync::{Mutex, Semaphore};
use weft_proto::{Item, ItemBody, NoticeLevel, Reply};

use super::messages::{Role, BYTES};
use super::{history, pending_history, Read, Store};

pub(super) const INLINE: usize = 8 << 20;
const PAGE: usize = 128 << 10;

// A restore can reuse every public identifier, including the byte count.
// Stamp the original even when the writer has already primed its outline.
pub(super) fn revisions(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS text_revisions (
            session TEXT NOT NULL, ord INTEGER NOT NULL, nonce BLOB NOT NULL,
            PRIMARY KEY(session,ord)
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS text_delete AFTER DELETE ON items BEGIN
            DELETE FROM text_revisions WHERE session=old.session AND ord=old.ord;
         END;",
    )?;
    for (name, event) in [("insert", "INSERT"), ("update", "UPDATE OF body")] {
        db.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS text_{name} AFTER {event} ON items
             WHEN octet_length(new.body)>{INLINE} BEGIN
                INSERT INTO text_revisions VALUES(new.session,new.ord,randomblob(16))
                ON CONFLICT(session,ord) DO UPDATE SET nonce=excluded.nonce;
             END;"
        ))?;
    }
    Ok(())
}

// The native text reader stamps rows above INLINE. Extend the same
// invalidation to smaller top-level rows that can span remote pages.
// A missing nonce identifies the original, pre-trigger value. The first
// write replaces it, including after a delete and reinsertion.
pub(super) fn track_messages(db: &Connection) -> rusqlite::Result<()> {
    for (name, event) in [("insert", "INSERT"), ("update", "UPDATE OF body")] {
        db.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS message_{name} AFTER {event} ON items
             WHEN new.parent IS NULL AND octet_length(new.body)>{BYTES} AND octet_length(new.body)<={INLINE} BEGIN
                INSERT INTO text_revisions VALUES(new.session,new.ord,randomblob(16))
                ON CONFLICT(session,ord) DO UPDATE SET nonce=excluded.nonce;
             END;"
        ))?;
    }
    Ok(())
}

fn prose(body: &ItemBody) -> Option<&str> {
    match body {
        ItemBody::Agent { text, .. }
        | ItemBody::Thought { text, .. }
        | ItemBody::Notice { text, .. } => Some(text),
        _ => None,
    }
}

// For a streaming row only count JSON escapes once per appended chunk.
// Never publish a suffix that cannot be appended to an on-disk excerpt.
// Flushing a large stream creates a new, durable excerpt version.
const SMALL: usize = (INLINE - 128) / 6;
#[derive(Default)]
pub(crate) struct Streams(HashMap<usize, usize>);

impl Streams {
    pub fn defer(&mut self, item: &Item, delta: &str) -> bool {
        let Some(text) = prose(&item.body).filter(|s| s.len() > SMALL) else {
            return false;
        };
        let at = item.ord as usize;
        if text.len() > INLINE {
            self.0.insert(at, usize::MAX);
            return true;
        }
        let size = self
            .0
            .entry(at)
            .and_modify(|n| {
                *n = n.saturating_add(crate::session::json_bytes(&delta) - 2);
            })
            .or_insert_with(|| crate::session::json_bytes(&item.body));
        *size > INLINE
    }

    pub fn replace(&mut self, at: usize) {
        self.0.remove(&at);
    }

    pub fn deferred(&self) -> impl Iterator<Item = usize> + '_ {
        self.0
            .iter()
            .filter_map(|(&at, &size)| (size > INLINE).then_some(at))
    }
}

/// Keep the transition at exactly the same encoded size on a live stream
/// and on a cold open. Never clone the large text to shorten it.
pub(crate) fn long_excerpt(item: &Item) -> Option<Item> {
    let text = prose(&item.body)?;
    // Up to six JSON bytes per input byte plus the fixed envelope.
    if text.len() <= SMALL {
        return None;
    }
    let body = |text| match item.body {
        ItemBody::Agent { done, .. } => ItemBody::Agent { text, done },
        ItemBody::Thought { done, .. } => ItemBody::Thought { text, done },
        ItemBody::Notice { level, .. } => ItemBody::Notice { text, level },
        _ => unreachable!(),
    };
    // Measure the envelope once. Each bounded string fits even a 32-bit
    // JSON counter. Omit its two quotes, already counted in the envelope.
    let mut bytes = crate::session::json_bytes(&body(String::new()));
    let mut rest = text;
    while !rest.is_empty() {
        let (part, next) = rest.split_at(rest.floor_char_boundary(INLINE.min(rest.len())));
        bytes = bytes.saturating_add(crate::session::json_bytes(&part) - 2);
        rest = next;
    }
    if bytes <= INLINE {
        return None;
    }
    let body = body(crate::agent::clip(text, 1400));
    Some(Item {
        source_bytes: Some(u32::try_from(bytes).unwrap_or(u32::MAX)),
        id: item.id.clone(),
        parent: item.parent.clone(),
        at: item.at,
        ord: item.ord,
        seq: item.seq,
        body,
    })
}

// Top-level prose already has an indexed excerpt. Even a 100 MiB final
// response takes only a handful of SQLite pages to open. The remaining
// cases (nested replies and thoughts) have no sidebar preview.
pub(super) fn excerpt(
    db: &Connection,
    session: &str,
    ord: i64,
    bytes: usize,
) -> Result<Option<Item>> {
    if let Some(short) = indexed(db, session, ord, bytes)? {
        return Ok(Some(short));
    }
    let mut stmt = db.prepare_cached(
        "SELECT id,ord,seq,at,parent,body FROM items WHERE session=?1 AND ord=?2",
    )?;
    let mut rows = stmt.query((session, ord))?;
    let row = rows.next()?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    from_row(row, bytes)
}

pub(super) fn indexed(
    db: &Connection,
    session: &str,
    ord: i64,
    bytes: usize,
) -> Result<Option<Item>> {
    let key = (session, ord);
    let mut result = db
        .prepare_cached(
            "SELECT id,ord,seq,at,parent,preview FROM item_outline
             WHERE session=?1 AND ord=?2 AND preview!='' AND octet_length(preview)<=65536",
        )?
        .query_row(key, history::item)
        .optional()?;
    if let Some(item) = &mut result {
        item.source_bytes = Some(bytes.try_into()?);
    }
    Ok(result)
}

// Borrow the original once and unescape only its first block. SQLite's
// json_set/json_extract would build additional full-size copies.
pub(super) fn from_row(row: &rusqlite::Row<'_>, bytes: usize) -> Result<Option<Item>> {
    let body = row.get_ref(5)?.as_str()?;
    let Ok(source) = serde_json::from_str::<Source>(body) else {
        return Ok(None);
    };
    if !matches!(source.kind, "agent" | "thought" | "notice") {
        return Ok(None);
    }
    let encoded = source.encoded(false)?;
    let part = decode(&encoded[..split(encoded)], &mut String::new())?;
    let text = crate::agent::clip(&part, 1400);
    let body = match (source.kind, source.done, source.level) {
        ("agent", Some(done), _) => ItemBody::Agent { text, done },
        ("thought", Some(done), _) => ItemBody::Thought { text, done },
        ("notice", _, Some(level)) => ItemBody::Notice { text, level },
        _ => anyhow::bail!("invalid message metadata"),
    };
    let mut item = history::with_body(row, body)?;
    item.source_bytes = Some(bytes.try_into()?);
    Ok(Some(item))
}

// Borrow the JSON token directly from SQLite. Even a single escaped
// newline would otherwise require serde_json to unescape the entire
// message into scratch space before making an owned String.
#[derive(serde::Deserialize)]
struct Source<'a> {
    kind: &'a str,
    #[serde(borrow)]
    text: &'a RawValue,
    done: Option<bool>,
    level: Option<NoticeLevel>,
    route: Option<weft_proto::MessageRoute>,
}

impl Source<'_> {
    fn encoded(&self, messages: bool) -> Result<&str> {
        ensure!(
            match self.kind {
                "agent" | "thought" => self.done.is_some(),
                "notice" => self.level.is_some(),
                "user" =>
                    messages
                        && self
                            .route
                            .as_ref()
                            .is_none_or(|r| r.source.is_none() && r.wake_at.is_none()),
                _ => false,
            },
            "not a message"
        );
        self.text
            .get()
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .ok_or_else(|| anyhow::anyhow!("invalid message text"))
    }
}

// A split can land inside a Unicode escape, between two surrogate
// escapes, or after a lone backslash. Leave these for the next block.
fn split(text: &str) -> usize {
    if text.len() <= PAGE {
        return text.len();
    }
    let mut end = text.floor_char_boundary(PAGE);
    let bytes = text.as_bytes();
    if let Some(i) = bytes[end - 5..=end].windows(2).rposition(|w| w == b"\\u") {
        end = end - 5 + i;
    }
    if matches!(
        &bytes[end - 6..end],
        [
            b'\\',
            b'u',
            b'd' | b'D',
            b'8' | b'9' | b'a' | b'A' | b'b' | b'B',
            _,
            _
        ]
    ) {
        end -= 6;
    }
    let slashes = bytes[..end]
        .iter()
        .rev()
        .take_while(|&&b| b == b'\\')
        .count();
    end - slashes % 2
}

#[derive(PartialEq)]
struct Version {
    session: String,
    id: String,
    ord: i64,
    seq: i64,
    nonce: Option<[u8; 16]>,
}

fn decode<'a>(block: &'a str, quoted: &mut String) -> Result<Cow<'a, str>> {
    if !block.contains('\\') {
        return Ok(Cow::Borrowed(block));
    }
    quoted.clear();
    quoted.push('"');
    quoted.push_str(block);
    quoted.push('"');
    Ok(Cow::Owned(serde_json::from_str(quoted)?))
}

// Every split is safe to restart at, even between adjacent JSON escapes.
// Include the end so each pair gives both byte ranges. About 13 KiB per
// 100 MiB source, shared by all resident windows of the same version.
struct Offset {
    source: usize,
    decoded: usize,
}

struct Index {
    version: Version,
    octets: usize,
    offsets: Vec<Offset>,
    pages: usize,
    role: Option<Role>,
    stamp: String,
}

impl Index {
    fn blocks(&self, first: usize) -> &[Offset] {
        let start = first * PAGE;
        let end = start + WINDOW * PAGE;
        let lo = self.offsets.partition_point(|o| o.decoded <= start) - 1;
        let hi = self.offsets.partition_point(|o| o.decoded < end);
        &self.offsets[lo..=hi.min(self.offsets.len() - 1)]
    }
}

// Keep four 1 MiB windows per store so jumps between the beginning
// and end can reuse both. Each window starts up to two pages back.
const WINDOW: usize = 8;
const WINDOWS: usize = 4;
// Only a forward miss pays for read-ahead. Limit both retained bytes
// (4 MiB per window including plain text) and work on repetitive input.
const PACKED: usize = 3 << 20;
const AHEAD: usize = (32 << 20) / PAGE;

pub(super) struct Window {
    index: Arc<Index>,
    first: usize,
    base: usize,
    text: String,
    ahead: Vec<Arc<[u8]>>,
}

impl Window {
    fn read(version: Version, number: usize, body: &str, request: &Read) -> Result<Self> {
        let index = Self::scan(version, number, body, request, false)?;
        Self::seek(index, number, body.as_bytes(), request)
    }

    fn scan(
        version: Version,
        number: usize,
        body: &str,
        request: &Read,
        messages: bool,
    ) -> Result<Arc<Index>> {
        let source: Source = serde_json::from_str(body)?;
        let mut encoded = source.encoded(messages)?;
        ensure!(number < encoded.len().div_ceil(PAGE).max(1), "no such page");
        // RawValue borrows the token from body, including when text is escaped.
        let mut pos = encoded.as_ptr().addr() - body.as_ptr().addr();
        let mut offsets = Vec::with_capacity(encoded.len().div_ceil(PAGE) + 2);
        let mut total = 0;
        let mut quoted = String::new();
        offsets.push(Offset {
            source: pos,
            decoded: 0,
        });
        while !encoded.is_empty() {
            request.check()?;
            let (block, rest) = encoded.split_at(split(encoded));
            encoded = rest;
            total += decode(block, &mut quoted)?.len();
            pos += block.len();
            offsets.push(Offset {
                source: pos,
                decoded: total,
            });
        }
        // Hash a pre-trigger original once, never on each continuation.
        use sha2::{Digest, Sha256};
        let stamp = Sha256::new()
            .chain_update(version.seq.to_le_bytes())
            .chain_update(
                version
                    .nonce
                    .as_ref()
                    .map_or(body.as_bytes(), |nonce| nonce.as_slice()),
            );
        Ok(Arc::new(Index {
            version,
            octets: body.len(),
            offsets,
            pages: total.div_ceil(PAGE).max(1),
            role: match source.kind {
                "agent" => Some(Role::Agent),
                "user" => Some(Role::User),
                _ => None,
            },
            stamp: weft_common::relay::hex(&stamp.finalize()),
        }))
    }

    fn seek(index: Arc<Index>, number: usize, body: &[u8], request: &Read) -> Result<Self> {
        ensure!(number < index.pages, "no such page");
        let first = number.saturating_sub(WINDOW / 4);
        Self::load(index, first, body, request)
    }

    fn load(index: Arc<Index>, first: usize, body: &[u8], request: &Read) -> Result<Self> {
        ensure!(body.len() == index.octets, "message changed");
        let start = first * PAGE;
        let end = start + WINDOW * PAGE;
        let mut base = start;
        let mut text = String::with_capacity((WINDOW * PAGE + 3).min(body.len()));
        let mut quoted = String::new();
        for pair in index.blocks(first).windows(2) {
            request.check()?;
            let block = std::str::from_utf8(&body[pair[0].source..pair[1].source])?;
            let part = decode(block, &mut quoted)?;
            let total = pair[0].decoded;
            ensure!(total + part.len() == pair[1].decoded, "message changed");
            let from = part.floor_char_boundary(start.saturating_sub(total));
            let to = part.floor_char_boundary((end - total).min(part.len()));
            if total <= start {
                base = total + from;
            }
            text.push_str(&part[from..to]);
        }
        Ok(Self {
            index,
            first,
            base,
            text,
            ahead: Vec::new(),
        })
    }

    fn end(&self) -> usize {
        self.first + WINDOW + self.ahead.len()
    }

    // Compress independent UTF-8 pages while SQLite still owns the row.
    // Only one extra plain window is live, even for a very long response.
    fn read_ahead(&mut self, body: &[u8], request: &Read) -> Result<()> {
        let mut left = PACKED;
        let limit = self.index.pages.min(self.end() + AHEAD);
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
        while self.end() < limit {
            let next = Self::load(self.index.clone(), self.end(), body, request)?;
            for n in next.first..next.end().min(limit) {
                request.check()?;
                encoder.write_all(next.slice(n)?.as_bytes())?;
                let packed = encoder.reset(Vec::new())?;
                if packed.len() > left {
                    return Ok(());
                }
                left -= packed.len();
                self.ahead.push(packed.into());
            }
        }
        Ok(())
    }

    fn slice(&self, number: usize) -> Result<&str> {
        ensure!(
            (self.first..self.first + WINDOW).contains(&number) && number < self.index.pages,
            "no such page"
        );
        let offset = number * PAGE - self.base;
        let start = self.text.floor_char_boundary(offset);
        let end = self
            .text
            .floor_char_boundary((offset + PAGE).min(self.text.len()));
        Ok(&self.text[start..end])
    }

    // Remote readers walk backwards. Reuse the same index and bounded windows
    // as the client, even when the requested suffix straddles two text pages.
    fn suffix(&self, end: Option<usize>) -> Result<Option<Suffix>> {
        let role = self.index.role.context("not a message")?;
        let total = self.index.offsets.last().unwrap().decoded;
        let end = end.unwrap_or(total);
        ensure!(end <= total, "invalid cursor");
        let start = end.saturating_sub(BYTES);
        if start < self.base || end > self.base + self.text.len() {
            return Ok(None);
        }
        let start = self.text.ceil_char_boundary(start - self.base);
        let text = self
            .text
            .get(start..end - self.base)
            .context("invalid cursor")?;
        Ok(Some(Suffix {
            role,
            start: self.base + start,
            text: text.to_owned(),
            stamp: self.index.stamp.clone(),
        }))
    }

    fn page(&self, number: usize) -> Result<Reply> {
        Ok(Reply::TextPage {
            text: self.slice(number)?.into(),
            pages: self.index.pages as u32,
        })
    }
}

pub(super) struct Suffix {
    pub role: Role,
    pub start: usize,
    pub text: String,
    pub stamp: String,
}

// A message scan and its payload lookup share a snapshot. Never hold the
// cache lock across SQLite work, or serve another prose kind from the cache.
pub(super) fn message_suffix(
    db: &Connection,
    cache: &Mutex<VecDeque<Window>>,
    session: &str,
    ord: i64,
    end: Option<usize>,
    request: &Read,
) -> Result<Suffix> {
    let (version, bytes) = db.query_row(
        "SELECT id,seq,octets, (SELECT nonce FROM text_revisions WHERE session=?1 AND ord=?2)
         FROM item_outline WHERE session=?1 AND ord=?2",
        (session, ord),
        |row| {
            Ok((
                Version {
                    session: session.into(),
                    ord,
                    id: row.get(0)?,
                    seq: row.get(1)?,
                    nonce: row.get(3)?,
                },
                row.get::<_, u32>(2)? as usize,
            ))
        },
    )?;
    ensure!(bytes > BYTES, "invalid suffix");
    let mut index = None;
    for window in cache.blocking_lock().iter() {
        if window.index.version == version && window.index.octets == bytes {
            if let Some(part) = window.suffix(end)? {
                return Ok(part);
            }
            index = Some(window.index.clone());
        }
    }
    let mut stmt = db.prepare("SELECT body FROM items WHERE session=?1 AND ord=?2")?;
    let mut rows = stmt.query((session, ord))?;
    let row = rows.next()?.context("missing reply")?;
    let body = row.get_ref(0)?.as_bytes()?;
    ensure!(body.len() == bytes, "message changed");
    let index = match index {
        Some(index) => index,
        None => Window::scan(version, 0, std::str::from_utf8(body)?, request, true)?,
    };
    let total = index.offsets.last().unwrap().decoded;
    let end = end.unwrap_or(total);
    ensure!(end <= total, "invalid cursor");
    let first = end.div_ceil(PAGE).saturating_sub(WINDOW);
    let window = Window::load(index, first, body, request)?;
    let part = window.suffix(Some(end))?.context("invalid cursor")?;
    let mut windows = cache.blocking_lock();
    if windows.len() == WINDOWS {
        windows.pop_front();
    }
    windows.push_back(window);
    Ok(part)
}

fn read_page(
    db: &Connection,
    cache: &Mutex<VecDeque<Window>>,
    mut version: Version,
    number: usize,
    request: &Read,
) -> Result<Reply> {
    ensure!(!pending_history(db, &version.session)?, "incomplete thread");
    let key = (&version.session, version.ord, &version.id, version.seq);
    // This narrow row changes with the original in the same transaction.
    let (octets, nonce): (u32, _) = db.query_row(
        "SELECT octets, (SELECT nonce FROM text_revisions WHERE session=?1 AND ord=?2)
         FROM item_outline WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4",
        key,
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    version.nonce = nonce;
    request.check()?;
    let bytes = octets as usize;
    ensure!(
        bytes > INLINE && number < bytes.div_ceil(PAGE),
        "no such page"
    );
    let mut index = None;
    let mut forward = false;
    let windows = cache.blocking_lock();
    for window in windows.iter() {
        if window.index.version == version && bytes == window.index.octets {
            ensure!(
                !matches!(window.index.role, Some(Role::User)),
                "not a native text page"
            );
            ensure!(number < window.index.pages, "no such page");
            if (window.first..window.first + WINDOW).contains(&number) {
                return window.page(number);
            }
            if (window.first + WINDOW..window.end()).contains(&number) {
                let packed = window.ahead[number - window.first - WINDOW].clone();
                let pages = window.index.pages as u32;
                drop(windows);
                let mut text = String::with_capacity(PAGE + 3);
                DeflateDecoder::new(&*packed).read_to_string(&mut text)?;
                return Ok(Reply::TextPage { text, pages });
            }
            forward |= number == window.end();
            index = Some(window.index.clone());
        }
    }
    drop(windows);
    // WITHOUT ROWID rules out incremental blob I/O. Even substr on a BLOB
    // materializes the row. Borrow it and validate UTF-8 only where needed.
    let mut stmt =
        db.prepare("SELECT body FROM items WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4")?;
    let mut rows = stmt.query(key)?;
    let row = rows.next()?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    request.check()?;
    let body = row.get_ref(0)?.as_bytes()?;
    ensure!(bytes == body.len(), "message changed");
    ensure!(body.len() > INLINE, "no such page");
    let mut window = match index {
        Some(index) => Window::seek(index, number, body, request)?,
        None => Window::read(version, number, std::str::from_utf8(body)?, request)?,
    };
    if forward {
        window.read_ahead(body, request)?;
    }
    request.check()?;
    let reply = window.page(number)?;
    let mut cache = cache.blocking_lock();
    if cache.iter().any(|w| {
        w.index.version == window.index.version
            && w.index.octets == window.index.octets
            && (w.first..w.end()).contains(&number)
    }) {
        return Ok(reply);
    }
    if cache.len() == WINDOWS {
        cache.pop_front();
    }
    cache.push_back(window);
    Ok(reply)
}

// Both the client and the remote reader can materialize a large SQLite row.
pub(super) static READERS: Semaphore = Semaphore::const_new(2);

impl Store {
    pub async fn text_page(
        &self,
        session: String,
        id: String,
        ord: u64,
        seq: u64,
        number: u32,
    ) -> Result<Reply> {
        let version = Version {
            session,
            id,
            ord: ord.try_into()?,
            seq: seq.try_into()?,
            nonce: None,
        };
        let number = number as usize;
        // Limit outstanding SQLite row buffers, including cancelled workers.
        // A second reader can serve other pages during a cold scan.
        let permit = READERS.acquire().await?;
        let cache = self.text_pages.clone();
        self.read_with_cancel(move |mut db, request| {
            let _permit = permit;
            request.interrupt_on_cancel(&mut db)?;
            read_page(&db, &cache, version, number, request)
        })
        .await
    }
}

#[cfg(test)]
mod tests;
