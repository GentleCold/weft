use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{ensure, Context};
use reqwest::Url;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use weft_proto::{LineHit, Reply};

struct Server {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Server {
    async fn send(&mut self, message: Value) -> anyhow::Result<()> {
        let body = serde_json::to_vec(&message)?;
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        self.input.write_all(header.as_bytes()).await?;
        self.input.write_all(&body).await?;
        Ok(())
    }

    async fn response(&mut self, id: u64) -> anyhow::Result<Value> {
        for _ in 0..100 {
            let mut size = None;
            let mut header = String::new();
            loop {
                let start = header.len();
                let read = (&mut self.output).take(8192).read_line(&mut header).await?;
                ensure!(read > 0 && header.len() < 8192);
                let line = header[start..].trim();
                if line.is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        size = Some(value.trim().parse::<usize>()?);
                    }
                }
            }
            let size = size.context("missing length")?;
            ensure!(size <= 2_000_000);
            let mut bytes = vec![0; size];
            self.output.read_exact(&mut bytes).await?;
            let mut message: Value = serde_json::from_slice(&bytes)?;
            if message.get("method").is_some() {
                if let Some(request) = message.get("id") {
                    self.send(json!({"jsonrpc":"2.0","id":request,
                        "error":{"code":-32601,"message":"read only"}}))
                        .await?;
                }
            } else if message["id"] == id {
                return Ok(message["result"].take());
            }
        }
        anyhow::bail!("language server did not reply")
    }
}

pub async fn lookup(
    root: &Path,
    file: &Path,
    language: &str,
    text: &str,
    line: u32,
    column: u32,
    references: bool,
) -> anyhow::Result<Reply> {
    let key = match language {
        "typescriptreact" | "typescript" | "javascript" => "TYPESCRIPT",
        "c" | "cpp" => "CPP",
        "python" => "PYTHON",
        "rust" => "RUST",
        "go" => "GO",
        "shellscript" => "SHELL",
        _ => anyhow::bail!("unsupported language"),
    };
    let binary = PathBuf::from(std::env::var_os(format!("WEFT_LSP_{key}")).context("disabled")?);
    ensure!(binary.is_absolute());
    let mut command = Command::new(binary);
    if matches!(key, "TYPESCRIPT" | "PYTHON") {
        command.arg("--stdio");
    } else if key == "SHELL" {
        command.arg("start");
    } else if key == "CPP" {
        command.args([
            "--enable-config=false",
            "--background-index=false",
            "--clang-tidy=false",
        ]);
    }
    command.env_clear();
    for var in [
        "HOME",
        "PATH",
        "USERPROFILE",
        "SYSTEMROOT",
        "TMPDIR",
        "TMP",
        "TEMP",
    ] {
        if let Some(value) = std::env::var_os(var) {
            command.env(var, value);
        }
    }
    let mut child = command
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut server = Server {
        input: child.stdin.take().context("no input")?,
        output: BufReader::new(child.stdout.take().context("no output")?),
    };
    let uri = Url::from_file_path(file).ok().context("invalid path")?;
    let base = Url::from_directory_path(root)
        .ok()
        .context("invalid root")?;
    // A read-only navigation request never needs a Rust build or macros.
    let options = (key == "RUST").then(|| {
        json!({
            "cargo": { "buildScripts": { "enable": false } },
            "procMacro": { "enable": false }, "checkOnSave": false
        })
    });
    server
        .send(
            json!({"jsonrpc":"2.0","method":"initialize","id":1,"params":{
                "processId":null,"rootUri":base.as_str(),"initializationOptions":options,
                "capabilities":{"general":{"positionEncodings":["utf-16"]}}
            }}),
        )
        .await?;
    ensure!(server.response(1).await?["capabilities"].is_object());
    server
        .send(json!({"jsonrpc":"2.0","method":"initialized","params":{}}))
        .await?;
    server
        .send(
            json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{
                "uri":uri.as_str(),"languageId":language,"version":1,"text":text
            }}}),
        )
        .await?;
    let mut params =
        json!({"textDocument":{"uri":uri.as_str()},"position":{"line":line,"character":column}});
    // rust-analyzer accepts requests before the workspace model is
    // ready. Retry empty locations briefly, never a successful lookup.
    let mut delays = [60, 120, 240, 480].into_iter();
    let mut id = 2;
    let found = loop {
        server
            .send(
                json!({"jsonrpc":"2.0","method":"textDocument/definition","id":id,"params":params}),
            )
            .await?;
        let result = server.response(id).await?;
        id += 1;
        if key != "RUST" || result.is_object() || result.as_array().is_some_and(|v| !v.is_empty()) {
            break result;
        }
        let Some(ms) = delays.next() else {
            break result;
        };
        tokio::time::sleep(Duration::from_millis(ms)).await;
    };
    let mut more = false;
    let definitions = hits(root, &found, &mut more).await;
    ensure!(!definitions.is_empty());
    let references = if references {
        params["context"] = json!({"includeDeclaration":false});
        server
            .send(
                json!({"jsonrpc":"2.0","method":"textDocument/references","id":id,"params":params}),
            )
            .await?;
        let found = server.response(id).await?;
        id += 1;
        hits(root, &found, &mut more).await
    } else {
        Vec::new()
    };
    // An unresponsive shutdown cannot invalidate a successful result.
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_millis(500), async {
            server
                .send(json!({"jsonrpc":"2.0","method":"shutdown","id":id,"params":null}))
                .await?;
            server.response(id).await?;
            server
                .send(json!({"jsonrpc":"2.0","method":"exit","params":null}))
                .await?;
            child.wait().await?;
            anyhow::Ok(())
        })
        .await;
    });
    Ok(Reply::Navigation {
        definitions,
        references,
        more,
        semantic: true,
    })
}

async fn hits(root: &Path, value: &Value, more: &mut bool) -> Vec<LineHit> {
    let entries = value
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(value));
    *more |= entries.len() > 200;
    let mut result = Vec::new();
    let mut previous = PathBuf::new();
    let mut lines: Vec<String> = Vec::new();
    for entry in entries.iter().take(200) {
        let Some(uri) = entry["uri"]
            .as_str()
            .or_else(|| entry["targetUri"].as_str())
        else {
            continue;
        };
        let Some(path) = Url::parse(uri).ok().and_then(|url| url.to_file_path().ok()) else {
            continue;
        };
        let Some(row) = entry["range"]["start"]["line"]
            .as_u64()
            .or_else(|| entry["targetSelectionRange"]["start"]["line"].as_u64())
        else {
            continue;
        };
        if path != previous {
            let Ok(canonical) = tokio::fs::canonicalize(&path).await else {
                continue;
            };
            if !canonical.starts_with(root) {
                continue;
            }
            let Some(source) = crate::navigation::source(&canonical).await else {
                continue;
            };
            lines = source.lines().map(str::to_owned).collect();
            previous = path.clone();
        }
        if let Some(text) = lines.get(row as usize) {
            result.push(LineHit {
                path: path.to_string_lossy().into_owned(),
                line: row as u32 + 1,
                text: text.trim().chars().take(240).collect(),
            });
        }
    }
    result
}
