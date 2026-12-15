use std::ops::ControlFlow;
use std::path::Path;
use std::time::{Duration, Instant};

use tokio::sync::Semaphore;
use tree_sitter::{Language, Node, ParseOptions, Parser};
use weft_proto::{LineHit, Reply};

use crate::{language, workspace};

static SLOTS: Semaphore = Semaphore::const_new(2);

fn grammar(path: &Path) -> Option<(&'static str, Language)> {
    let extension = path.extension().or_else(|| path.file_name())?.to_str()?;
    Some(match extension {
        "sh" | "bash" | "zsh" | "bashrc" | ".bashrc" | ".zshrc" => {
            ("shellscript", tree_sitter_bash::LANGUAGE.into())
        }
        "ts" | "cts" | "mts" => (
            "typescript",
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        ),
        "tsx" => (
            "typescriptreact",
            tree_sitter_typescript::LANGUAGE_TSX.into(),
        ),
        "js" | "jsx" | "cjs" | "mjs" => ("javascript", tree_sitter_javascript::LANGUAGE.into()),
        "rs" => ("rust", tree_sitter_rust::LANGUAGE.into()),
        "py" | "pyi" => ("python", tree_sitter_python::LANGUAGE.into()),
        "go" => ("go", tree_sitter_go::LANGUAGE.into()),
        "c" => ("c", tree_sitter_c::LANGUAGE.into()),
        "cc" | "cpp" | "hpp" | "h" | "cxx" | "hxx" | "hh" => {
            ("cpp", tree_sitter_cpp::LANGUAGE.into())
        }
        _ => return None,
    })
}

pub async fn source(path: &Path) -> Option<String> {
    use tokio::io::AsyncReadExt;
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() || meta.len() > 1_000_000 {
        return None;
    }
    let mut text = String::new();
    tokio::fs::File::open(path)
        .await
        .ok()?
        .take(1_000_001)
        .read_to_string(&mut text)
        .await
        .ok()?;
    (text.len() <= 1_000_000 && !text.contains('\0')).then_some(text)
}

// The viewer may still show a cached revision. LSP positions count UTF-16
// code units, and a shifted identifier must fall back to name lookup.
fn still_at(text: &str, line: u32, column: u32, name: &str) -> bool {
    let Some(row) = line
        .checked_sub(1)
        .and_then(|index| text.lines().nth(index as usize))
    else {
        return false;
    };
    let mut offset = 0;
    for (index, ch) in row.char_indices() {
        if offset == column {
            let Some(rest) = row[index..].strip_prefix(name) else {
                return false;
            };
            let part = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
            return !row[..index].ends_with(part) && !rest.starts_with(part);
        }
        offset += ch.len_utf16() as u32;
        if offset > column {
            break;
        }
    }
    false
}

pub async fn lookup(
    cwd: &Path,
    path: String,
    name: String,
    commit: Option<String>,
    line: u32,
    column: u32,
) -> Result<Reply, String> {
    let slot = SLOTS.try_acquire().map_err(|_| "navigation busy")?;
    if name.is_empty() || name.len() > 256 {
        return Err("invalid identifier".into());
    }
    let (id, language) = grammar(Path::new(&path)).ok_or("unknown syntax")?;
    let text = if let Some(revision) = commit {
        let Reply::Source { text } = workspace::git_blob(cwd, &revision, &path).await? else {
            return Err("no source".into());
        };
        text
    } else {
        let root = tokio::fs::canonicalize(cwd)
            .await
            .map_err(|_| "no directory")?;
        let file = tokio::fs::canonicalize(root.join(&path))
            .await
            .map_err(|_| "no source")?;
        if !file.starts_with(&root) {
            return Err("file outside session".into());
        }
        let text = source(&file).await.ok_or("no source")?;
        if still_at(&text, line, column, &name) {
            let request = language::lookup(&root, &file, id, &text, line - 1, column);
            if let Ok(Ok(reply)) = tokio::time::timeout(Duration::from_secs(4), request).await {
                return Ok(reply);
            }
        }
        text
    };
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        syntax(language, &text, path, &name)
    })
    .await
    .map_err(|_| "syntax worker stopped")?
    .ok_or_else(|| "syntax unavailable".into())
}

fn declaration(node: Node<'_>) -> bool {
    let Some(parent) = node.parent() else {
        return false;
    };
    if ["name", "pattern", "declarator"]
        .iter()
        .any(|field| parent.child_by_field_name(field) == Some(node))
    {
        return !matches!(
            parent.kind(),
            "command" | "call" | "call_expression" | "field_expression" | "attribute"
        );
    }
    match parent.kind() {
        "assignment" | "named_expression" => parent.child_by_field_name("left") == Some(node),
        "parameters" | "formal_parameters" | "lambda_parameters" => true,
        "expression_list" => parent.parent().is_some_and(|outer| {
            outer.kind() == "short_var_declaration"
                && outer.child_by_field_name("left") == Some(parent)
        }),
        _ => false,
    }
}

fn syntax(language: Language, text: &str, path: String, name: &str) -> Option<Reply> {
    let mut parser = Parser::new();
    parser.set_language(&language).ok()?;
    let deadline = Instant::now() + Duration::from_millis(550);
    let mut stop = |_: &tree_sitter::ParseState| {
        if Instant::now() > deadline {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    };
    let tree = parser.parse_with_options(
        &mut |offset, _| text.as_bytes().get(offset..).unwrap_or_default(),
        None,
        Some(ParseOptions::new().progress_callback(&mut stop)),
    )?;
    let lines: Vec<_> = text.lines().collect();
    let mut cursor = tree.walk();
    let mut definitions = Vec::new();
    let mut references = Vec::new();
    let mut more = false;
    'walk: loop {
        let node = cursor.node();
        if (node.kind().ends_with("identifier") || matches!(node.kind(), "variable_name" | "word"))
            && text.get(node.byte_range()) == Some(name)
        {
            let row = node.start_position().row;
            let hits: &mut Vec<LineHit> = if declaration(node) {
                &mut definitions
            } else {
                &mut references
            };
            if hits.len() >= 200 {
                more = true;
            } else if hits.last().is_none_or(|last| last.line != row as u32 + 1) {
                hits.push(LineHit {
                    path: path.clone(),
                    line: row as u32 + 1,
                    text: lines.get(row)?.trim().chars().take(240).collect(),
                });
            }
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                break 'walk;
            }
        }
    }
    Some(Reply::Navigation {
        definitions,
        references,
        more,
        semantic: false,
    })
}
