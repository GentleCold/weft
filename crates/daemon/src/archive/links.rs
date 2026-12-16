//! Rewrite only local Markdown destinations that were actually transferred.
//! Text, example commands and code fences keep their original paths.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::Result;
use percent_encoding::{percent_decode_str, utf8_percent_encode, CONTROLS};
use pulldown_cmark::{Event, LinkType, Parser, Tag};
use weft_proto::{Item, ItemBody, NoteEdit, SideNote};

use super::{thread, Layout, Meta};
use crate::{notebook, transfer::snapshot};

pub(super) struct Links<'a> {
    folders: HashMap<String, &'a Path>,
    attachments: HashMap<String, String>,
    copies: thread::Copies<'a>,
    original: String,
    previous: String,
}

impl<'a> Links<'a> {
    pub fn new(layout: &Layout, paths: &'a [PathBuf], copies: thread::Copies<'a>) -> Self {
        let folders = layout
            .names
            .iter()
            .filter(|(path, _)| !path.is_empty())
            .map(|(path, slot)| (path.replace('\\', "/"), paths[*slot].as_path()))
            .collect();
        Self {
            folders,
            copies,
            attachments: HashMap::new(),
            original: String::new(),
            previous: String::new(),
        }
    }

    pub fn reset(&mut self) {
        self.attachments.clear();
        self.original.clear();
        self.previous.clear();
    }

    pub fn upload(&mut self, source: &str, target: &str) {
        self.attachments
            .insert(source[..32].to_owned(), target.to_owned());
    }

    fn path(&self, name: &str) -> Option<String> {
        if name.len() > 8192 || name.contains(char::is_control) {
            return None;
        }
        let path = name.replace('\\', "/");
        let mut dir = path.as_str();
        if let Some((prefix, file)) = dir.rsplit_once('/') {
            if prefix.ends_with("/uploads") {
                if let Some(local) = file.get(..32).and_then(|key| self.attachments.get(key)) {
                    return Some(local.clone());
                }
            }
        }
        while let Some((prefix, _)) = dir.rsplit_once('/') {
            if let Some(root) = self.folders.get(prefix) {
                let suffix = &path[prefix.len() + 1..];
                if !suffix
                    .split('/')
                    .any(|s| s == ".." || s.is_empty() || s.contains(':'))
                    && snapshot::allowed(suffix)
                {
                    return Some(root.join(suffix).to_string_lossy().into_owned());
                }
                return None;
            }
            dir = prefix;
        }
        None
    }

    fn markdown(&self, text: &mut String) {
        if !text.contains("](") {
            return;
        }
        let mut edits = Vec::new();
        for (event, span) in Parser::new(text).into_offset_iter() {
            let Event::Start(
                Tag::Image {
                    dest_url,
                    link_type: LinkType::Inline,
                    ..
                }
                | Tag::Link {
                    dest_url,
                    link_type: LinkType::Inline,
                    ..
                },
            ) = event
            else {
                continue;
            };
            let url = dest_url.strip_prefix("file://").unwrap_or(&dest_url);
            if url.contains("://") {
                continue;
            }
            let Ok(decoded) = percent_decode_str(url).decode_utf8() else {
                continue;
            };
            let (raw, anchor) = decoded
                .split_once('#')
                .map_or((decoded.as_ref(), ""), |(path, _)| {
                    (path, &decoded[path.len()..])
                });
            let Some(local) = self.path(raw) else {
                continue;
            };
            let Some((_, after)) = text[span.clone()].rsplit_once("](") else {
                continue;
            };
            let after = after
                .trim_start()
                .strip_prefix('<')
                .unwrap_or(after.trim_start());
            if !after.starts_with(dest_url.as_ref()) {
                continue;
            }
            let start = span.end - after.len();
            const ENCODE: &percent_encoding::AsciiSet = &CONTROLS
                .add(b'%')
                .add(b' ')
                .add(b'<')
                .add(b'>')
                .add(b'(')
                .add(b')')
                .add(b'"')
                .add(b'#')
                .add(b'[')
                .add(b']');
            let encoded = utf8_percent_encode(&local.replace('\\', "/"), ENCODE).to_string();
            edits.push((start..start + dest_url.len(), encoded + anchor));
        }
        if edits.is_empty() {
            return;
        }
        edits.sort_unstable_by_key(|(range, _)| range.start);
        let mut at = 0;
        let mut moved = String::with_capacity(text.len());
        for (range, value) in edits {
            if range.start < at {
                continue;
            }
            moved.push_str(&text[at..range.start]);
            moved.push_str(&value);
            at = range.end;
        }
        moved.push_str(&text[at..]);
        *text = moved;
    }

    pub fn side(&self, note: &mut SideNote) {
        self.markdown(&mut note.question);
        if let Some(answer) = &mut note.answer {
            self.markdown(answer);
        }
    }

    pub fn transcript(&self, meta: &mut Meta, items: &mut [Item]) {
        self.markdown(&mut meta.draft);
        for wake in &mut meta.wakes {
            self.markdown(&mut wake.text);
        }
        for queued in &mut meta.queue {
            self.markdown(&mut queued.text);
        }
        if let Some(note) = &mut meta.side {
            self.side(note);
        }
        for item in items {
            match &mut item.body {
                ItemBody::User { text, .. } | ItemBody::Agent { text, .. } => self.markdown(text),
                ItemBody::Tool { diffs, .. } => {
                    for file in diffs {
                        if let Some(path) = self.path(&file.path) {
                            file.path = path;
                        }
                    }
                }
                _ => {}
            }
        }
    }

    // A path can be split across several revisions. Rebuild the original
    // in order, then derive the small replacement for the relocated copy.
    pub fn revision(&mut self, edit: &mut NoteEdit) -> Result<()> {
        notebook::replace(&mut self.original, edit)?;
        let mut next = self.original.clone();
        thread::links(&mut next, &self.copies);
        self.markdown(&mut next);
        let prefix = self
            .previous
            .chars()
            .zip(next.chars())
            .take_while(|(a, b)| a == b)
            .count();
        let mut a = self.previous.chars();
        let mut b = next.chars();
        for _ in 0..prefix {
            a.next();
            b.next();
        }
        let suffix = a
            .clone()
            .rev()
            .zip(b.clone().rev())
            .take_while(|(a, b)| a == b)
            .count();
        edit.start = prefix as u32;
        edit.remove = (a.count() - suffix) as u32;
        for _ in 0..suffix {
            b.next_back();
        }
        edit.insert = b.as_str().to_owned();
        self.previous = next;
        Ok(())
    }
}
