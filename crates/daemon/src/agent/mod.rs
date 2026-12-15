//! Adapters: the only code that knows a CLI's own protocol. Each adapter
//! starts the CLI in its structured mode and translates between it and the
//! session item model.

mod acp;
mod claude;
mod codex;
mod defaults;
mod extensions;
pub(crate) mod history;
mod local;
mod mcp;
mod memory;
mod rpc;
mod side;
mod skills;

pub static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub use defaults::model as default_model;
pub use extensions::{list as extensions, set as set_extension};
pub use local::{list as cli_sessions, read as cli_session};
pub use memory::list as memory;
pub use side::ask as side_question;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use weft_proto::{
    Attachment, Choice, Cli, Effort, FileDiff, ItemBody, OptionStyle, PermissionOption, PlanStep,
    Provider, Question, StepStatus, Usage,
};

/// Told to every CLI that takes extra instructions. The user is on another
/// device, so a file reaches them only when the reply points at it.
const BRIEFING: &str = "You are running inside Weft, a remote workbench. The user reads your \
replies on another device and cannot open files on this machine. To show an image, put it in \
your reply as a Markdown image with its absolute path: ![what it shows](/absolute/path.png). \
To hand over any other file, link it the same way: [file name](/absolute/path). The app \
fetches the file and shows it. Math written as $...$ or $$...$$ and ```mermaid code blocks \
are rendered.";

/// The kinds of picture every CLI takes as a picture.
const PICTURES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/// A larger picture is not put inside a message: providers refuse one of
/// more than 5 MB once it is base64. The agent is told where it lies.
const PICTURE_LIMIT: u64 = 3_500_000;

/// Tool output is kept for reading, not for replaying: 64 KiB is plenty.
const OUTPUT_LIMIT: usize = 64 * 1024;

/// What a session tells its agent.
pub enum AgentCmd {
    /// What the user said and the files sent along with it.
    Prompt {
        text: String,
        attachments: Vec<Attachment>,
    },
    Interrupt,
    /// The user's answer to the permission item `item_id`.
    Permission {
        item_id: String,
        option_id: String,
    },
    /// The user's answers to the question item `item_id`, one per question;
    /// empty when the user dismissed it.
    Answer {
        item_id: String,
        answers: Vec<String>,
    },
}

/// What an agent tells its session. Item ids are chosen by the adapter and
/// unique within the session.
pub enum AgentEvent {
    Model(String),
    /// The CLI's own session id, needed to resume after a restart.
    CliSession(String),
    /// How far the CLI's record of the conversation has come; see
    /// `Origin::at`.
    Mark(Option<String>),
    /// Insert an item, or replace the one with the same id.
    Upsert {
        id: String,
        body: ItemBody,
    },
    /// Insert an item made inside the tool call `parent`, by a sub-agent,
    /// or replace the one with the same id.
    Inside {
        parent: String,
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
    /// Records the answers to the question item `item_id`.
    fn answered(item_id: &str, given: Vec<String>) -> Self {
        Self::Update {
            id: item_id.to_string(),
            apply: Box::new(move |body| {
                if let ItemBody::Question { answers, .. } = body {
                    *answers = Some(given);
                }
            }),
        }
    }
}

/// Everything that decides how a CLI is started for a session. An agent keeps
/// running while its launch stays equal to what the configuration asks for.
#[derive(Clone, PartialEq, Eq)]
pub struct Launch {
    pub generation: u64,
    pub native_auth: bool,
    pub cli: Cli,
    pub cwd: PathBuf,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    pub provider: Option<Provider>,
    pub data_dir: PathBuf,
    pub env: BTreeMap<String, String>,
}

impl Launch {
    /// Resolve a relative configuration directory as the CLI would after chdir.
    fn env_dir(&self, key: &str) -> Option<PathBuf> {
        self.env
            .get(key)
            .map(|path| self.cwd.join(path))
            .or_else(|| std::env::var_os(key).map(|path| self.cwd.join(path)))
    }
}

pub type Events = mpsc::UnboundedSender<AgentEvent>;

/// A point in a CLI's own record of a conversation: where a copy of it
/// ends, or where the conversation itself goes back to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Origin {
    /// The CLI's session id.
    pub session: String,
    /// The last thing of the conversation that is kept, by the CLI's name
    /// for it: a message of the agent with Claude Code, a turn with Codex.
    /// `None` is the conversation as it stands.
    pub at: Option<String>,
}

/// The conversation a CLI starts with.
pub enum History {
    Empty,
    /// The CLI session to go on with.
    Resume(String),
    /// A CLI session to go on with, without what came after the point.
    Back(Origin),
    /// A CLI session to copy. The copy is a session of its own.
    Copy(Origin),
}

/// Starts the CLI and returns the channel that drives it. The agent stops
/// when the returned sender is dropped.
pub fn spawn(
    launch: Launch,
    history: History,
    events: Events,
) -> (mpsc::UnboundedSender<AgentCmd>, tokio::task::JoinHandle<()>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let result = match launch.cli {
            Cli::Claude => claude::run(launch, history, rx, events.clone()).await,
            Cli::Codex => codex::run(launch, history, rx, events.clone()).await,
            Cli::Agy => acp::run(launch, history, rx, events.clone()).await,
        };
        let _ = events.send(AgentEvent::Exited {
            error: result.err().map(|err| format!("{err:#}")),
        });
    });
    (tx, task)
}

pub const PROVIDER_KEYS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_MODELS",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
    "WEFT_PROVIDER_KEY",
];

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
        .envs(&launch.env)
        .envs(provider_env.iter().cloned())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if launch.native_auth {
        for key in PROVIDER_KEYS {
            command.env_remove(key);
        }
    }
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

/// Whether a CLI can be handed the attachment as a picture.
fn is_picture(attachment: &Attachment) -> bool {
    PICTURES.contains(&attachment.mime.as_str())
}

/// A picture that goes inside a message.
struct Picture {
    path: String,
    mime: String,
    /// Base64.
    data: String,
}

/// The pictures among `attachments` that fit inside a message, read from
/// where the daemon keeps them.
async fn pictures(attachments: &[Attachment]) -> Vec<Picture> {
    let mut read = Vec::new();
    for attachment in attachments {
        if !is_picture(attachment) || attachment.size > PICTURE_LIMIT {
            continue;
        }
        if let Ok(bytes) = tokio::fs::read(&attachment.path).await {
            read.push(Picture {
                path: attachment.path.clone(),
                mime: attachment.mime.clone(),
                data: base64::engine::general_purpose::STANDARD.encode(bytes),
            });
        }
    }
    read
}

/// The text a CLI gets for a prompt: what the user typed, then where each
/// attached file lies, so the agent can read it or put it to use. `shown`
/// tells the files that go along as pictures.
fn with_files(
    text: &str,
    attachments: &[Attachment],
    shown: impl Fn(&Attachment) -> bool,
) -> String {
    if attachments.is_empty() {
        return text.to_string();
    }
    let mut said = text.trim_end().to_string();
    let mut remaining = Vec::new();
    for attachment in attachments {
        let note = if shown(attachment) {
            " (picture shown)"
        } else {
            ""
        };
        let path = format!("{}{}", attachment.path, note);
        if let Some(marker) = attachment
            .marker
            .as_deref()
            .filter(|marker| !marker.is_empty() && said.contains(marker))
        {
            said = said.replace(marker, &format!("[{}: {path}]", attachment.name));
        } else {
            remaining.push(path);
        }
    }
    if !remaining.is_empty() {
        said.push_str("\n\nFiles attached to this message:\n- ");
        said.push_str(&remaining.join("\n- "));
    }
    said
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

fn questions(input: &Value) -> Vec<Question> {
    let text = |value: &Value| value.as_str().unwrap_or("").to_string();
    input["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|question| Question {
            header: text(&question["header"]),
            text: text(&question["question"]),
            options: question["options"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|option| Choice {
                    label: text(&option["label"]),
                    description: text(&option["description"]),
                })
                .collect(),
            multi: question["multiSelect"].as_bool().unwrap_or(false),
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

/// The first `limit` characters of `text`, with an ellipsis when there are
/// more.
pub fn clip(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").to_string()
}

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}
