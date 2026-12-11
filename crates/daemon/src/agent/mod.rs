//! Adapters: the only code that knows a CLI's own protocol. Each adapter
//! starts the CLI in its structured mode and translates between it and the
//! session item model.

mod acp;
mod claude;
mod codex;
mod rpc;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use weft_proto::{
    Cli, FileDiff, ItemBody, OptionStyle, PermissionMode, PermissionOption, PlanStep, Provider,
    StepStatus, Usage,
};

/// Tool output is kept for reading, not for replaying: 64 KiB is plenty.
const OUTPUT_LIMIT: usize = 64 * 1024;

/// What a session tells its agent.
pub enum AgentCmd {
    Prompt(String),
    Interrupt,
    /// The user's answer to the permission item `item_id`.
    Permission {
        item_id: String,
        option_id: String,
    },
}

/// What an agent tells its session. Item ids are chosen by the adapter and
/// unique within the session.
pub enum AgentEvent {
    /// The CLI's own session id, needed to resume after a restart.
    CliSession(String),
    /// Insert an item, or replace the one with the same id.
    Upsert {
        id: String,
        body: ItemBody,
    },
    /// Append streamed text to an item.
    Append {
        id: String,
        text: String,
    },
    /// Change an existing item in place.
    Update {
        id: String,
        apply: Box<dyn FnOnce(&mut ItemBody) + Send>,
    },
    Usage(Usage),
    Title(String),
    /// The turn is over; `error` is set when it failed.
    TurnEnd {
        error: Option<String>,
    },
    /// The CLI process is gone.
    Exited {
        error: Option<String>,
    },
}

impl AgentEvent {
    /// Marks a streamed message or thought as complete.
    fn finished(id: String) -> Self {
        Self::Update {
            id,
            apply: Box::new(|body| {
                if let ItemBody::Agent { done, .. } | ItemBody::Thought { done, .. } = body {
                    *done = true;
                }
            }),
        }
    }

    /// Records the answer to the permission item `item_id`.
    fn chosen(item_id: &str, option_id: &str) -> Self {
        let option_id = option_id.to_string();
        Self::Update {
            id: item_id.to_string(),
            apply: Box::new(move |body| {
                if let ItemBody::Permission { chosen, .. } = body {
                    *chosen = Some(option_id);
                }
            }),
        }
    }
}

/// Everything that decides how a CLI is started for a session. An agent keeps
/// running while its launch stays equal to what the configuration asks for.
#[derive(Clone, PartialEq, Eq)]
pub struct Launch {
    pub cli: Cli,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub permission: PermissionMode,
    pub provider: Option<Provider>,
    /// Extra environment, applied after the provider's.
    pub env: BTreeMap<String, String>,
}

pub type Events = mpsc::UnboundedSender<AgentEvent>;

/// Starts the CLI and returns the channel that drives it. `resume` is the CLI
/// session to continue, if there is one. The agent stops when the returned
/// sender is dropped.
pub fn spawn(
    launch: Launch,
    resume: Option<String>,
    events: Events,
) -> mpsc::UnboundedSender<AgentCmd> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let result = match launch.cli {
            Cli::Claude => claude::run(launch, resume, rx, events.clone()).await,
            Cli::Codex => codex::run(launch, resume, rx, events.clone()).await,
            Cli::Agy => acp::run(launch, resume, rx, events.clone()).await,
        };
        let _ = events.send(AgentEvent::Exited {
            error: result.err().map(|err| format!("{err:#}")),
        });
    });
    tx
}

/// Starts the CLI process with piped stdio. Stderr goes to the log.
fn start(
    launch: &Launch,
    args: &[String],
    provider_env: &[(String, String)],
) -> anyhow::Result<Child> {
    if !launch.cwd.is_dir() {
        anyhow::bail!("directory {} does not exist", launch.cwd.display());
    }
    let binary = launch.cli.binary();
    let mut command = Command::new(binary);
    command
        .args(args)
        .current_dir(&launch.cwd)
        .envs(provider_env.iter().cloned())
        .envs(&launch.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|err| anyhow::anyhow!("cannot start {binary}: {err}"))?;
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "weftd::cli", "{binary}: {line}");
            }
        });
    }
    Ok(child)
}

/// Takes the pipes of a process started by `start`.
fn pipes(child: &mut Child) -> anyhow::Result<(ChildStdin, ChildStdout)> {
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    stdin
        .zip(stdout)
        .ok_or_else(|| anyhow::anyhow!("the CLI has no stdio"))
}

/// Writes one JSON message as a line, the framing all three CLIs use.
async fn write_line(stdin: &mut ChildStdin, message: &Value) -> anyhow::Result<()> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

/// A short random prefix that keeps the item ids an adapter makes up unique
/// across restarts of the CLI.
fn nonce() -> String {
    weft_common::new_id()[..8].to_string()
}

/// An empty message or thought, to be filled by `Append`.
fn prose(thought: bool) -> ItemBody {
    let (text, done) = (String::new(), false);
    if thought {
        ItemBody::Thought { text, done }
    } else {
        ItemBody::Agent { text, done }
    }
}

/// Plan steps from a CLI's list, whose entries keep their text under
/// `text_key`. The CLIs spell the statuses in snake or camel case.
fn plan_steps(entries: &Value, text_key: &str) -> Vec<PlanStep> {
    entries
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| PlanStep {
            text: entry[text_key].as_str().unwrap_or("").to_string(),
            status: match entry["status"].as_str() {
                Some("completed") => StepStatus::Done,
                Some("in_progress" | "inProgress") => StepStatus::Active,
                _ => StepStatus::Pending,
            },
        })
        .collect()
}

/// A permission answer under the id the adapters that build their own
/// options share: `allow`, `always` or `deny`.
fn option(style: OptionStyle) -> PermissionOption {
    let (id, label) = match style {
        OptionStyle::Allow => ("allow", "Allow"),
        OptionStyle::AllowAlways => ("always", "Always allow"),
        OptionStyle::Deny => ("deny", "Deny"),
    };
    PermissionOption {
        id: id.to_string(),
        label: label.to_string(),
        style,
    }
}

/// A path as shown in a tool item: relative when it is inside the working
/// directory, unchanged otherwise.
fn shown_path(path: &str, cwd: &Path) -> String {
    match Path::new(path).strip_prefix(cwd) {
        Ok(inside) if !inside.as_os_str().is_empty() => inside.to_string_lossy().into_owned(),
        _ => path.to_string(),
    }
}

/// The change from `old` to `new` as a unified diff without the file header.
fn diff(path: &str, old: &str, new: &str) -> FileDiff {
    FileDiff {
        path: path.to_string(),
        patch: similar::TextDiff::from_lines(old, new)
            .unified_diff()
            .context_radius(3)
            .to_string(),
    }
}

/// Tool output cut to `OUTPUT_LIMIT` bytes, at a character boundary.
fn clip_output(text: &str) -> String {
    if text.len() <= OUTPUT_LIMIT {
        return text.to_string();
    }
    let mut end = OUTPUT_LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… ({} more bytes)", &text[..end], text.len() - end)
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").to_string()
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}
