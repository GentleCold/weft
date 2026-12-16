//! Explicit export of one saved note to a local knowledge project. Never
//! execute a project's scripts, follow links to media, or replace a slug.
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use image::{ImageFormat, ImageReader};
use pulldown_cmark::{Event, Parser, Tag};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use weft_proto::{Article, Category, Reply, UPLOAD_LIMIT};

use crate::session::{runs::Timeline, Config};
use crate::{notebook, store, transfer, uploads, workspace};

const FIGURES: usize = 48;
const TOTAL: u64 = 64 << 20;

#[derive(Deserialize)]
struct Taxonomy {
    categories: Vec<Category>,
}

fn regular(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.is_file() && !workspace::linked(&meta) && meta.len() <= limit,
        "article_file"
    );
    let file = File::open(path)?;
    ensure!(workspace::single_link(&file)?, "article_file");
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "article_size");
    Ok(bytes)
}

fn plain(value: &str, max: usize) -> bool {
    !value.trim().is_empty()
        && value.len() <= max
        && !value.contains(['<', '>'])
        && !value.contains(char::is_control)
}

fn slug(value: &str) -> bool {
    const RESERVED: &[&str] = &[
        "assets",
        "glossary",
        "search",
        "functions",
        "src",
        "index",
        "c",
        "p",
        "s",
        "api",
        "archive",
    ];
    value.len() <= 96
        && !RESERVED.contains(&value)
        && value.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn destination(project: &str) -> Result<(PathBuf, Vec<Category>)> {
    let root = workspace::expand_home(project).canonicalize()?;
    let docs = root.join("docs");
    ensure!(uploads::directory(&docs), "article_project");
    let tax: Taxonomy = serde_json::from_slice(&regular(&root.join("taxonomy.json"), 1 << 20)?)?;
    ensure!(
        !tax.categories.is_empty()
            && tax.categories.len() <= 512
            && tax
                .categories
                .iter()
                .all(|c| plain(&c.name, 256) && plain(&c.id, 128)),
        "article_project"
    );
    Ok((docs, tax.categories))
}

struct Sources {
    cwd: PathBuf,
    roots: Vec<PathBuf>,
    data: PathBuf,
    uploads: HashSet<String>,
}

impl Sources {
    fn read(db: &Connection, id: &str, cwd: PathBuf, data: &Path) -> Result<Self> {
        let runs: Timeline = db
            .query_row("SELECT timeline FROM sessions WHERE id=?1", [id], |row| {
                store::json_field(row, 0)
            })
            .optional()?
            .unwrap_or_default();
        let mut roots = vec![cwd.canonicalize()?];
        for part in runs.parts {
            let path = workspace::expand_home(&part.location.cwd);
            // A previous checkout can be absent on a thread-only copy.
            // It must never resolve relative to the daemon's directory.
            if !path.is_absolute() {
                continue;
            }
            if let Ok(root) = path.canonicalize() {
                roots.push(root);
            }
        }
        Ok(Self {
            cwd,
            roots,
            data: data.canonicalize()?,
            uploads: store::attachments(db, Some(id))?,
        })
    }

    fn figure(&self, link: &str, remaining: u64) -> Result<(PathBuf, Vec<u8>)> {
        let decoded = percent_encoding::percent_decode_str(link).decode_utf8()?;
        ensure!(
            !decoded.contains("://")
                && !decoded.starts_with("/\\")
                && !decoded.starts_with("\\/")
                && !decoded.starts_with("//")
                && !decoded.starts_with("\\\\")
                && !decoded.contains(char::is_control),
            "article_image"
        );
        let path = self.cwd.join(decoded.as_ref());
        let real = path.canonicalize()?;
        let allowed = if real.starts_with(&self.data) {
            real.parent() == Some(self.data.join("uploads").as_path())
                && self.uploads.contains(path.to_string_lossy().as_ref())
        } else {
            self.roots.iter().any(|root| real.starts_with(root))
        };
        ensure!(
            allowed && !workspace::linked(&path.symlink_metadata()?),
            "article_image"
        );
        let bytes = regular(&real, remaining.min(UPLOAD_LIMIT))?;
        let reader = ImageReader::new(Cursor::new(&bytes)).with_guessed_format()?;
        ensure!(
            matches!(
                reader.format(),
                Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)
            ),
            "article_image"
        );
        let (w, h) = reader.into_dimensions()?;
        ensure!(
            w > 0 && h > 0 && w <= 8192 && h <= 8192 && u64::from(w) * u64::from(h) <= 16_777_216,
            "article_size"
        );
        Ok((path, bytes))
    }
}

fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = File::create_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn save_picture(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(128 << 20);
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    reader.limits(limits);
    let pixels = reader.decode().context("article_image")?.into_rgba8();
    let file = File::create_new(path)?;
    image::codecs::webp::WebPEncoder::new_lossless(&file).encode(
        &pixels,
        pixels.width(),
        pixels.height(),
        image::ExtendedColorType::Rgba8,
    )?;
    file.sync_all()?;
    Ok(())
}

pub fn archive(
    db: Connection,
    id: &str,
    config: watch::Receiver<Arc<Config>>,
    issued: u64,
    project: &str,
    version: u32,
    publish: Option<Article>,
) -> Result<Reply> {
    let spec = |settings: &Config| -> Result<_> {
        ensure!(
            settings.projects.iter().any(|p| p.cwd == project),
            "article_project"
        );
        let spec = settings
            .available_at(id, issued, true)
            .map_err(anyhow::Error::msg)?;
        Ok((
            spec.run_id.clone(),
            workspace::expand_home(&spec.cwd),
            spec.archive_revision,
        ))
    };
    let selected = spec(&config.borrow())?;
    let (docs, categories) = destination(project).context("article_project")?;
    let note = notebook::read(&db, id, Some(version))?;
    ensure!(version > 0 && !note.text.trim().is_empty(), "note_missing");
    let stage = if let Some(article) = &publish {
        ensure!(
            slug(&article.slug)
                && plain(&article.title, 512)
                && (article.summary.is_empty() || plain(&article.summary, 2048))
                && categories.iter().any(|c| c.id == article.category),
            "article_fields"
        );
        ensure!(!docs.join(&article.slug).try_exists()?, "article_exists");
        let dir = tempfile::Builder::new()
            .prefix(".weft-article-")
            .tempdir_in(&docs)?;
        fs::create_dir(dir.path().join("src"))?;
        fs::create_dir(dir.path().join("figs"))?;
        Some(dir)
    } else {
        None
    };

    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(
        id,
        version,
        &selected,
        &docs,
        &categories,
        &note.text,
    ))?);
    let mut images = Vec::new();
    let mut text = String::new();
    let mut offset = 0;
    let mut budget = TOTAL;
    let mut sources = None;
    let mut heading = false;
    for (event, range) in Parser::new(&note.text).into_offset_iter() {
        match event {
            Event::Html(_) | Event::InlineHtml(_) => anyhow::bail!("article_markup"),
            Event::Start(Tag::Link { dest_url, .. }) => {
                ensure!(
                    dest_url.starts_with('#')
                        || dest_url.starts_with("https://")
                        || dest_url.starts_with("http://"),
                    "article_markup"
                );
            }
            Event::Start(Tag::Heading {
                level: pulldown_cmark::HeadingLevel::H1,
                ..
            }) => {
                if note.text[range].starts_with("# ") {
                    heading = true;
                }
            }
            Event::Start(Tag::Image { dest_url, .. }) => {
                ensure!(
                    images.len() < FIGURES && range.start >= offset,
                    "article_size"
                );
                let source = &note.text[range.clone()];
                let caption = source
                    .strip_prefix("![")
                    .and_then(|s| s.split_once("]("))
                    .map(|(s, _)| s)
                    .filter(|s| s.is_empty() || plain(s, 512) && !s.contains([']', '[']))
                    .context("article_markup")?;
                if sources.is_none() {
                    sources = Some(Sources::read(
                        &db,
                        id,
                        selected.1.clone(),
                        &config.borrow().data_dir,
                    )?);
                }
                let (path, bytes) = sources
                    .as_ref()
                    .unwrap()
                    .figure(&dest_url, budget)
                    .context("article_image")?;
                hash.update(Sha256::digest(&bytes));
                budget -= bytes.len() as u64;
                images.push(path.to_string_lossy().into_owned());
                let name = format!("figs/fig{:02}.webp", images.len());
                if let Some(stage) = &stage {
                    save_picture(&stage.path().join(&name), &bytes)?;
                }
                text.push_str(&note.text[offset..range.start]);
                text.push_str(&format!("\n\n![{caption}]({name})\n\n"));
                offset = range.end;
            }
            _ => {}
        }
    }
    text.push_str(&note.text[offset..]);
    let digest = weft_common::relay::hex(&hash.finalize());
    let (Some(article), Some(stage)) = (publish, stage) else {
        return Ok(Reply::ArticlePreview {
            folder: docs.to_string_lossy().into_owned(),
            categories,
            images,
            digest,
        });
    };
    ensure!(digest == article.digest, "article_changed");
    if !heading {
        text.insert_str(0, &format!("# {}\n\n", article.title));
    }
    let meta = serde_json::json!({
        "title":article.title, "summary":article.summary, "category":article.category,
        "date":time::OffsetDateTime::now_utc().date().to_string(),
    });
    write(
        &stage.path().join("meta.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )?;
    write(&stage.path().join("src/01.md"), text.as_bytes())?;
    let path = docs.join(&article.slug);
    transfer::snapshot::publish(stage.path(), &path, &docs, &|| {
        ensure!(spec(&config.borrow())? == selected, "article_changed");
        Ok(())
    })?;
    Ok(Reply::ArticleSaved {
        path: path.to_string_lossy().into_owned(),
    })
}
