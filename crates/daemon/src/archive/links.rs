//! Rewrite only local Markdown destinations that were actually transferred.
//! Text, example commands and code fences keep their original paths.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::Result;
use percent_encoding::{percent_decode_str, utf8_percent_encode, CONTROLS};
use pulldown_cmark::{Event, LinkType, Parser, Tag, TagEnd};
use weft_proto::{ItemBody, NoteEdit, SideNote};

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

    pub fn reset(&mut self, attachments: HashMap<String, String>) {
        self.attachments = attachments;
        self.original.clear();
        self.previous.clear();
    }

    fn path(&self, name: &str) -> Option<String> {
        if name.len() > 8192 || name.contains(char::is_control) {
            return None;
        }
        let path = name.replace('\\', "/");
        let mut dir = path.as_str();
        if let Some((prefix, file)) = dir.rsplit_once('/') {
            if prefix.ends_with("/uploads") {
                if let Some(local) = file
                    .get(..32)
                    .and_then(|key| self.attachments.get(&key.to_ascii_lowercase()))
                {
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

    // Match the parser's URL against its source spelling. Keep fragments
    // verbatim, but treat \# and %23 as part of the filename.
    fn destination(&self, source: &str, url: &str) -> Option<(usize, String)> {
        let mut rest = source;
        let mut end = url.len();
        for (i, ch) in url.char_indices() {
            if ch == '#' && rest.starts_with('#') {
                end = i;
                break;
            }
            if ch.is_ascii_punctuation() && rest.starts_with('\\') && rest[1..].starts_with(ch) {
                rest = &rest[1..];
            }
            rest = rest.strip_prefix(ch)?;
        }
        let url = &url[..end];
        let scheme = if url.starts_with("file://") {
            "file://"
        } else {
            ""
        };
        let path = &url[scheme.len()..];
        if path.starts_with("//") || path.contains("://") {
            return None;
        }
        if let Some((prefix, tail)) = path.split_once(':') {
            if !(prefix.contains(['/', '\\']) || prefix.len() == 1 && tail.starts_with(['/', '\\']))
            {
                return None;
            }
        }
        let decoded = percent_decode_str(path).decode_utf8().ok()?;
        let local = self.path(&decoded)?.replace('\\', "/");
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
        Some((
            source.len() - rest.len(),
            format!("{scheme}{}", utf8_percent_encode(&local, ENCODE)),
        ))
    }

    fn markdown(&self, text: &mut String) {
        if !text.contains("](") && !text.contains("]:") && !text.contains("<file://") {
            return;
        }
        let mut edits = Vec::new();
        let mut edit = |span: std::ops::Range<usize>, delimiter: &str, url: &str| {
            let Some((_, after)) = text.get(span.clone()).and_then(|s| s.split_once(delimiter))
            else {
                return;
            };
            let after = after.trim_start();
            let source = after.strip_prefix('<').unwrap_or(after);
            if let Some((len, value)) = self.destination(source, url) {
                let start = span.end - source.len();
                edits.push((start..start + len, value));
            }
        };
        let parser = Parser::new(text);
        for (_, def) in parser.reference_definitions().iter() {
            edit(def.span.clone(), "]:", &def.dest);
        }
        // Search after the label, which can contain code or another image
        // with exactly the same URL. Titles may also contain "](".
        let mut links = Vec::new();
        let mut last = 0;
        for (event, span) in parser.into_offset_iter() {
            match event {
                Event::Start(
                    Tag::Image {
                        dest_url,
                        link_type,
                        ..
                    }
                    | Tag::Link {
                        dest_url,
                        link_type,
                        ..
                    },
                ) => {
                    if link_type == LinkType::Autolink && dest_url.starts_with("file://") {
                        edit(span.clone(), "<", &dest_url.replace(r"\#", "#"));
                    }
                    links.push((link_type == LinkType::Inline).then_some(dest_url));
                    last = span.start;
                    continue;
                }
                Event::End(TagEnd::Link | TagEnd::Image) => {
                    if let Some(Some(url)) = links.pop() {
                        edit(last..span.end, "](", &url);
                    }
                }
                _ => {}
            }
            last = span.end;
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

    pub fn transcript(&self, meta: &mut Meta) {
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
    }

    pub fn body(&self, body: &mut ItemBody) {
        match body {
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
        edit.start = prefix.try_into()?;
        edit.remove = (a.count() - suffix).try_into()?;
        for _ in 0..suffix {
            b.next_back();
        }
        edit.insert = b.as_str().to_owned();
        self.previous = next;
        Ok(())
    }
}

#[test]
fn rewrites_only_markdown_file_destinations() {
    let mut layout = Layout::default();
    layout.names.insert("/old".into(), 0);
    let paths = [PathBuf::from("/new folder")];
    let links = Links::new(&layout, &paths, HashMap::new());
    let examples = r#"
Plain /old/file and `<file:///old/file>` and `[code](/old/file)`.
[web](https://example.invalid/old/file) <https://example.invalid/old/file>
[local](#section) [remote](//host/old/file)

```
[ref]: /old/file
<file:///old/file>
```

    [code](/old/file)
"#;
    let mut text = format!(
        r#"Before ![preview][photo], [photo][] and [photo].

[photo]: </old/a%23b.png#L2-L4> "See /old/a%23b.png"
[doc]: /old/a\#b.md#L3 'Title'

[doc] and <file:///old/a%23b.md#L4> then [x](/old/a\#b.md#L5 "a ]( title").
See <file:///old/a\#b.md#L6>.
{examples}"#
    );
    links.markdown(&mut text);
    assert_eq!(
        text,
        format!(
            r#"Before ![preview][photo], [photo][] and [photo].

[photo]: </new%20folder/a%23b.png#L2-L4> "See /old/a%23b.png"
[doc]: /new%20folder/a%23b.md#L3 'Title'

[doc] and <file:///new%20folder/a%23b.md#L4> then [x](/new%20folder/a%23b.md#L5 "a ]( title").
See <file:///new%20folder/a%23b.md#L6>.
{examples}"#
        )
    );
    let mut nested = "[![x](/old/file)](/old/file) and [](/old/empty)".to_owned();
    links.markdown(&mut nested);
    assert_eq!(
        nested,
        "[![x](/new%20folder/file)](/new%20folder/file) and [](/new%20folder/empty)"
    );
}
