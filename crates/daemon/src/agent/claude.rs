//! Claude Code, driven through `--input-format stream-json` and
//! `--output-format stream-json`. Permission prompts arrive as
//! `control_request` messages because of `--permission-prompt-tool stdio`;
//! so do the questions of `AskUserQuestion` and the plan of `ExitPlanMode`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::mpsc;
use weft_proto::{Attachment, FileDiff, ItemBody, OptionStyle, ToolKind, ToolStatus, Usage};

use super::input::{self, Form};
use super::Outcome as Turn;
use super::{
    clip_output, diff, first_line, option, pictures, pipes, plan_steps, pretty, prose, questions,
    shown_path, start, with_files, write_line, AgentCmd, AgentEvent, Events, History, Interrupt,
    Launch, Origin,
};

/// Tools that are shown as something other than a tool card: the todo list
/// as a plan, a question as a form, a finished plan as prose.
const UNCARDED: [&str; 3] = ["TodoWrite", "AskUserQuestion", "ExitPlanMode"];

/// A permission request Claude is waiting on.
struct Pending {
    input: Value,
    suggestions: Value,
}

mod stream;

struct Adapter {
    stdin: ChildStdin,
    events: Events,
    cwd: PathBuf,
    streams: HashMap<String, stream::Channel>,
    pending: HashMap<String, Pending>,
    forms: HashMap<String, Form>,
    /// Native task id to the tool that launched it. Kept across turns.
    tasks: HashMap<String, String>,
    background: HashSet<String>,
    usage: Usage,
    boundaries: HashSet<(Option<String>, String)>,
    active: bool,
    interrupting: Option<(String, Interrupt)>,
    requests: u64,
    menu: super::slash::Menu,
    command: bool,
    rejected_command: bool,
    local_output: Option<String>,
}

pub(super) fn spawn(launch: &Launch, args: Vec<String>) -> anyhow::Result<Child> {
    // Host-managed providers take precedence over Claude's user and
    // project settings. Keep credentials out of argv and temporary files.
    let mut env = Vec::new();
    if launch.native_auth || launch.provider.is_some() {
        for key in [
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
        ] {
            env.push((key.to_string(), "0".to_string()));
        }
        env.push(("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST".into(), "1".into()));
    }
    if let Some(provider) = &launch.provider {
        env.extend([
            ("ANTHROPIC_BASE_URL".into(), provider.root().to_owned()),
            ("ANTHROPIC_AUTH_TOKEN".into(), provider.api_key.clone()),
            ("ANTHROPIC_API_KEY".into(), String::new()),
        ]);
    }
    start(launch, &args, &env)
}

/// Claude Code's own directory.
pub(super) fn config_dir(launch: &Launch) -> PathBuf {
    launch
        .env_dir("CLAUDE_CONFIG_DIR")
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
}

/// Where Claude Code keeps what belongs to the directory `dir`, its
/// conversations and its notes: under its own directory, in one named
/// after the path with every character that is no letter or digit
/// replaced by a dash.
pub(super) fn project_dir(launch: &Launch, dir: &Path) -> PathBuf {
    let name: String = dir
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    config_dir(launch).join("projects").join(name)
}

/// What a slash command printed, as Markdown that keeps its lines: a line
/// of a terminal ends where it ends, a line of Markdown runs on into the next.
fn printed(text: &str) -> String {
    text.lines()
        .map(|line| format!("{}  ", line.trim_end()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn unknown_command(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with("Unknown skill:") || text.starts_with("Unknown command:")
}

/// A separate branch keeps every other reader's checkpoint usable.
pub fn copy_args(origin: &Origin) -> Vec<String> {
    let mut args = vec!["--resume".to_string(), origin.session.clone()];
    if let Some(at) = &origin.at {
        args.extend(["--resume-session-at".to_string(), at.clone()]);
    }
    args.push("--fork-session".to_string());
    args
}

// An environment override wins over Claude's own settings. Keep existing
// per-model choices and fall back to a warning if a layer cannot be read.
async fn compact_earlier(launch: &mut Launch, limit: u32) {
    const KEY: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
    let current = launch
        .env
        .get(KEY)
        .cloned()
        .or_else(|| std::env::var(KEY).ok());
    if current.is_some_and(|v| !v.parse::<u32>().is_ok_and(|n| n > limit)) {
        return;
    }
    let layers = [
        config_dir(launch).join("settings.json"),
        launch.cwd.join(".claude/settings.json"),
        launch.cwd.join(".claude/settings.local.json"),
    ];
    let safe = tokio::task::spawn_blocking(move || {
        layers
            .iter()
            .all(|path| match crate::harness_config::read_settings(path) {
                Ok(None) => true,
                Ok(Some(text)) => serde_json::from_str::<Value>(&text).is_ok_and(|v| {
                    v.is_object()
                        && v.get("autoCompactWindow").is_none()
                        && v["env"].get(KEY).is_none()
                }),
                Err(_) => false,
            })
    });
    if safe.await.unwrap_or(false) {
        launch.env.insert(KEY.into(), limit.to_string());
    }
}

pub async fn run(
    mut launch: Launch,
    history: History,
    mut cmds: mpsc::UnboundedReceiver<AgentCmd>,
    events: Events,
) -> anyhow::Result<()> {
    super::skills::prepare_claude(&launch).await;
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        "--append-system-prompt",
        &launch.briefing(),
        "--permission-mode",
        if launch.plan {
            "plan"
        } else {
            "bypassPermissions"
        },
    ]
    .map(str::to_string)
    .to_vec();
    if let Some(model) = &launch.model {
        args.extend(["--model".to_string(), model.clone()]);
    }
    if let Some(effort) = launch.effort {
        args.extend(["--effort".to_string(), effort.name().to_string()]);
    }
    match history {
        History::Empty => {}
        History::Resume(id) => args.extend(["--resume".to_string(), id]),
        History::Copy(origin) => args.extend(copy_args(&origin)),
    }
    if let Some(limit) = launch.compact_at {
        compact_earlier(&mut launch, limit).await;
    }
    let mut child = spawn(&launch, args)?;
    let (stdin, stdout) = pipes(&mut child)?;
    let mut lines = BufReader::new(stdout).lines();
    let mut adapter = Adapter::new(stdin, events, launch.cwd.clone());
    adapter
        .control(json!({ "subtype": "initialize", "forwardSubagentText":true, "perTaskStopAffordance":true }))
        .await?;

    loop {
        tokio::select! {
            line = async { adapter.events.ready().await; lines.next_line().await } => {
                let Some(line) = line? else {
                    anyhow::bail!("claude exited");
                };
                if let Ok(message) = serde_json::from_str::<Value>(&line) {
                    adapter.handle(message).await?;
                }
            }
            cmd = cmds.recv() => match cmd {
                None => {
                    // A result can precede the transcript write. On an idle
                    // handoff, let Claude flush it on EOF before --resume.
                    if adapter.active || !adapter.background.is_empty() {
                        child.kill().await?;
                        anyhow::bail!("Claude stopped before confirming the transcript write");
                    }
                    drop(adapter.stdin);
                    // Drain late output so a full pipe cannot block exit.
                    // The session limits how long it waits for this task.
                    let mut sink = tokio::io::sink();
                    let mut tail = lines.into_inner();
                    let exit = async {
                        tokio::select! {
                            status = child.wait() => status,
                            _ = tokio::io::copy(&mut tail, &mut sink) => child.wait().await,
                        }
                    };
                    match tokio::time::timeout(std::time::Duration::from_secs(3), exit).await {
                        Ok(Ok(status)) if status.success() => {}
                        Ok(Ok(_)) => anyhow::bail!("Claude shutdown failed"),
                        _ => {
                            child.kill().await?;
                            anyhow::bail!("Claude did not confirm the transcript write");
                        }
                    }
                    return Ok(());
                }
                Some(AgentCmd::Steer { id, .. }) => adapter.emit(AgentEvent::Steered {
                    id, result: super::SteerResult::Refused,
                }),
                Some(AgentCmd::Prompt { text, attachments, proposal }) => {
                    adapter.active = true;
                    adapter.interrupting = None;
                    adapter.usage = Usage::default();
                    adapter.local_output = None;
                    adapter.rejected_command = false;
                    // A stream-json /plan is a terminal-only command.
                    // We launched with the CLI's plan permission mode.
                    let text = if launch.plan {
                        let (_, task) = super::slash::parse(&text).ok_or_else(|| anyhow::anyhow!("Missing plan task."))?;
                        format!("Plan this task:\n{task}")
                    } else { text };
                    adapter.command = super::slash::parse(&text).is_some();
                    let message = if adapter.command && attachments.is_empty() {
                        json!(text.trim())
                    } else {
                        content(&text, &attachments, proposal).await
                    };
                    adapter.write(json!({
                        "type": "user",
                        "message": { "role": "user", "content": message },
                        "parent_tool_use_id": null,
                        "session_id": "",
                    })).await?;
                }
                Some(AgentCmd::Goal { .. }) => {}
                Some(AgentCmd::StopTask { item_id, task }) => {
                    if adapter.background.contains(&task) && adapter.tasks.get(&task) == Some(&item_id) {
                        adapter.control(json!({ "subtype": "stop_task", "task_id": task })).await?;
                    }
                }
                Some(AgentCmd::Interrupt(intent)) => {
                    if !adapter.active {
                        continue;
                    }
                    let id = adapter.control(json!({ "subtype": "interrupt" })).await?;
                    adapter.interrupting = Some((id, intent));
                }
                Some(AgentCmd::Permission { item_id, option_id }) => {
                    adapter.answer(&item_id, &option_id).await?;
                }
                Some(AgentCmd::Answer { item_id, answers }) => {
                    adapter.reply(&item_id, answers).await?;
                }
            }
        }
    }
}

fn compaction_id() -> String {
    format!("compact-{}", weft_common::new_id())
}

pub(super) fn boundary(metadata: &Value) -> ItemBody {
    ItemBody::Compaction {
        status: ToolStatus::Done,
        automatic: match metadata["trigger"].as_str() {
            Some("auto") => Some(true),
            Some("manual") => Some(false),
            _ => None,
        },
        before: metadata["pre_tokens"]
            .as_u64()
            .or_else(|| metadata["preTokens"].as_u64()),
        after: metadata["post_tokens"]
            .as_u64()
            .or_else(|| metadata["postTokens"].as_u64()),
    }
}

impl Adapter {
    fn new(stdin: ChildStdin, events: Events, cwd: PathBuf) -> Self {
        Self {
            stdin,
            events,
            cwd,
            streams: HashMap::new(),
            pending: HashMap::new(),
            forms: HashMap::new(),
            tasks: HashMap::new(),
            background: HashSet::new(),
            usage: Usage::default(),
            boundaries: HashSet::new(),
            active: false,
            interrupting: None,
            requests: 0,
            menu: Default::default(),
            command: false,
            rejected_command: false,
            local_output: None,
        }
    }

    async fn handle(&mut self, message: Value) -> anyhow::Result<()> {
        let parent = message["parent_tool_use_id"].as_str();
        match message["type"].as_str().unwrap_or("") {
            "system" if message["subtype"] == "init" => {
                if message["slash_commands"].is_array() {
                    let commands = self.menu.init(&message);
                    self.emit(AgentEvent::Commands(commands));
                }
                if let Some(model) = message["model"].as_str() {
                    self.emit(AgentEvent::Model(model.to_string()));
                }
                if let Some(id) = message["session_id"].as_str() {
                    self.emit(AgentEvent::CliSession(id.to_string()));
                }
            }
            "system"
                if message["subtype"] == "commands_changed" && message["commands"].is_array() =>
            {
                self.commands(&message["commands"]);
            }
            "system" if message["subtype"] == "local_command_output" => {
                if let Some(text) = message["content"].as_str() {
                    let id = message["uuid"]
                        .as_str()
                        .map_or_else(weft_common::new_id, str::to_owned);
                    self.local_output(id, text);
                }
            }
            "system"
                if message["subtype"] == "model_refusal_fallback"
                    && message["scope"] != "local" =>
            {
                let field = if message["direction"] == "revert" {
                    "original_model"
                } else {
                    "fallback_model"
                };
                if let Some(model) = message[field].as_str() {
                    self.emit(AgentEvent::Model(model.to_owned()));
                }
            }
            "system" if message["subtype"] == "status" && message["status"] == "compacting" => {
                let channel = self
                    .streams
                    .entry(parent.unwrap_or_default().to_owned())
                    .or_default();
                if channel.compacting.is_none() {
                    let id = compaction_id();
                    channel.compacting = Some(id.clone());
                    self.emit(AgentEvent::placed(
                        id,
                        ItemBody::compaction(ToolStatus::Running),
                        parent,
                    ));
                }
            }
            "system" if message["subtype"] == "compact_boundary" => {
                if let Some(uuid) = message["uuid"].as_str().filter(|uuid| !uuid.is_empty()) {
                    if !self
                        .boundaries
                        .insert((parent.map(str::to_owned), uuid.to_owned()))
                    {
                        return Ok(());
                    }
                }
                if parent.is_none() {
                    self.emit(AgentEvent::Mark(None));
                }
                let id = self
                    .streams
                    .get_mut(parent.unwrap_or_default())
                    .and_then(|channel| channel.compacting.take())
                    .unwrap_or_else(compaction_id);
                self.emit(AgentEvent::placed(
                    id,
                    boundary(&message["compact_metadata"]),
                    parent,
                ));
            }
            "system"
                if matches!(
                    message["subtype"].as_str(),
                    Some(
                        "task_started"
                            | "task_updated"
                            | "task_progress"
                            | "task_notification"
                            | "background_tasks_changed"
                    )
                ) =>
            {
                self.task(&message)
            }
            "stream_event" => self.stream(parent, &message),
            "assistant" => self.assistant(parent, &message),
            "user" => {
                for block in message["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if block["type"] == "tool_result" {
                        if let Some(channel) = parent.and_then(|id| self.streams.get_mut(id)) {
                            if let Some(id) = block["tool_use_id"].as_str() {
                                channel.pending.remove(id);
                            }
                        }
                        self.tool_result(block, &message["tool_use_result"]);
                    }
                }
            }
            "control_request" => self.control_request(&message).await?,
            "control_response" => {
                let reply = &message["response"];
                if reply["subtype"] == "error" {
                    if self
                        .interrupting
                        .as_ref()
                        .is_some_and(|(id, _)| reply["request_id"] == *id)
                    {
                        if let Some((_, Interrupt::Insert(id))) = self.interrupting.take() {
                            self.emit(AgentEvent::InsertRefused { id });
                            return Ok(());
                        }
                    }
                    let error = reply["error"]
                        .as_str()
                        .unwrap_or("Claude declined the request.");
                    self.emit(AgentEvent::InputError(clip_output(error)));
                } else {
                    if reply["response"]["commands"].is_array() {
                        self.commands(&reply["response"]["commands"]);
                    }
                    for key in [
                        "pending_permission_requests",
                        "pending_user_dialog_requests",
                    ] {
                        for pending in reply["response"][key].as_array().into_iter().flatten() {
                            self.control_request(pending).await?;
                        }
                    }
                }
            }
            "control_cancel_request" => {
                if let Some(id) = message["request_id"].as_str() {
                    if self.pending.remove(id).is_some() || self.forms.remove(id).is_some() {
                        self.emit(AgentEvent::withdrawn(id));
                    }
                }
            }
            "result" if parent.is_none() => {
                self.active = false;
                let subtype = message["subtype"].as_str().unwrap_or_default();
                let errors = message["errors"].as_array();
                let interrupted = self.interrupting.take().is_some()
                    && errors.is_none_or(|list| list.is_empty())
                    && matches!(
                        message["result"].as_str(),
                        None | Some(
                            "" | "Interrupted by user" | "Request aborted" | "Request was aborted."
                        )
                    );
                let outcome = if subtype.starts_with("error_max_") {
                    Turn::Limited(subtype.to_owned())
                } else if message["is_error"] == true && !interrupted {
                    Turn::Failed(
                        message["result"]
                            .as_str()
                            .map(str::to_string)
                            .or_else(|| errors.map(|e| pretty(&json!(e))))
                            .unwrap_or_else(|| subtype.to_owned()),
                    )
                } else if interrupted {
                    Turn::Interrupted
                } else if self.command {
                    // A rejection can be echoed locally or carried only in
                    // a success receipt. Never interpret model prose as one.
                    let text = message["result"].as_str().unwrap_or_default().trim();
                    let local = !self
                        .streams
                        .get("")
                        .is_some_and(stream::Channel::has_model_output);
                    if self.rejected_command || local && unknown_command(text) {
                        Turn::Failed("claude_unknown_skill".into())
                    } else {
                        if local {
                            self.local_output(weft_common::new_id(), text);
                        }
                        Turn::Completed
                    }
                } else {
                    Turn::Completed
                };
                let live: HashSet<_> = self
                    .background
                    .iter()
                    .filter_map(|task| self.tasks.get(task))
                    .collect();
                self.streams.retain(|parent, channel| {
                    if live.contains(parent) {
                        return true;
                    }
                    let parent = (!parent.is_empty()).then_some(parent.as_str());
                    channel.reconcile(&self.events, parent, true);
                    if parent.is_none() {
                        channel.contexts(&self.events, &message["modelUsage"]);
                    }
                    false
                });
                let continuing: HashSet<_> = self
                    .streams
                    .values()
                    .flat_map(stream::Channel::unfinished)
                    .collect();
                self.pending.retain(|id, _| continuing.contains(id));
                self.forms.retain(|id, _| continuing.contains(id));
                self.emit(AgentEvent::TurnEnd {
                    outcome,
                    continuing,
                });
            }
            _ => {}
        }
        Ok(())
    }

    fn commands(&mut self, list: &Value) {
        if let Some(commands) = self.menu.replace(list) {
            self.emit(AgentEvent::Commands(commands));
        }
    }

    // The SDK can echo a local result as a synthetic assistant message.
    fn local_output(&mut self, id: String, text: &str) {
        let text = text.trim_end();
        if text.is_empty() || self.local_output.as_deref() == Some(text) {
            return;
        }
        if self.command && unknown_command(text) {
            self.rejected_command = true;
            return; // The turn notice explains how to recover.
        }
        self.local_output = Some(text.to_owned());
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Agent {
                text: printed(text),
                done: true,
            },
        });
    }

    /// Progress belongs to the launch card even when it outlives its parent turn.
    fn task(&mut self, message: &Value) {
        if message["subtype"] == "background_tasks_changed" {
            let live: HashSet<String> = message["tasks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|task| task["task_id"].as_str().map(str::to_owned))
                .collect();
            let lost: Vec<_> = self.background.difference(&live).cloned().collect();
            for key in lost {
                // A level snapshot can drop a paused task without a notification.
                // Retain its tool mapping for a later resume or final report.
                if let Some(id) = self.tasks.get(&key).cloned() {
                    self.close_channel(&id);
                    self.progress(id, None, Some(ToolStatus::Inactive), "");
                }
            }
            for key in live.difference(&self.background) {
                if let Some(id) = self.tasks.get(key) {
                    self.progress(id.clone(), Some(key), Some(ToolStatus::Background), "");
                }
            }
            self.background = live;
            return;
        }
        let Some(key) = message["task_id"].as_str() else {
            return;
        };
        if let Some(tool) = message["tool_use_id"].as_str() {
            self.tasks.insert(key.to_owned(), tool.to_owned());
        }
        let Some(id) = self.tasks.get(key).cloned() else {
            return;
        };
        let patch = &message["patch"];
        let state = message["status"]
            .as_str()
            .or_else(|| patch["status"].as_str());
        let terminal = matches!(state, Some("completed" | "failed" | "stopped" | "killed"));
        if message["is_backgrounded"] == true || patch["is_backgrounded"] == true {
            self.background.insert(key.to_owned());
        }
        let status = if terminal {
            self.background.remove(key);
            self.close_channel(&id);
            if message["subtype"] == "task_notification" {
                self.tasks.remove(key);
            }
            if state == Some("completed") {
                Some(ToolStatus::Done)
            } else {
                Some(ToolStatus::Failed)
            }
        } else if self.background.contains(key) {
            Some(ToolStatus::Background)
        } else if message["subtype"] == "task_started" || state == Some("running") {
            Some(ToolStatus::Running)
        } else {
            // A description patch is not a task resumption.
            None
        };
        let text = message["description"]
            .as_str()
            .or_else(|| patch["description"].as_str())
            .unwrap_or_default();
        self.progress(
            id,
            (status == Some(ToolStatus::Background)).then_some(key),
            status,
            text,
        );
    }

    fn close_channel(&mut self, parent: &str) {
        let Some(mut channel) = self.streams.remove(parent) else {
            return;
        };
        channel.reconcile(&self.events, Some(parent), true);
        let open: Vec<_> = channel.unfinished().collect();
        for id in &open {
            self.pending.remove(id);
            self.forms.remove(id);
        }
        if !open.is_empty() {
            self.emit(AgentEvent::CloseItems(open));
        }
    }

    fn progress(&self, id: String, key: Option<&str>, next: Option<ToolStatus>, text: &str) {
        let key = key.map(str::to_owned);
        let description = super::clip(text, 512);
        if next.is_none() && description.is_empty() {
            return;
        }
        self.emit(AgentEvent::Update {
            id,
            apply: Box::new(move |body| {
                if let ItemBody::Tool {
                    status,
                    task,
                    agent,
                    ..
                } = body
                {
                    if let Some(next) = next {
                        *status = next;
                        *task = key;
                    }
                    if let Some(card) = agent {
                        if !description.is_empty() && card.description.is_empty() {
                            card.description = description;
                        }
                        card.finished_at = matches!(*status, ToolStatus::Done | ToolStatus::Failed)
                            .then(weft_proto::now_ms);
                    }
                }
            }),
        });
    }

    /// A tool finished; `result` is Claude's structured account of what it
    /// did.
    fn tool_result(&mut self, block: &Value, result: &Value) {
        let Some(id) = block["tool_use_id"].as_str() else {
            return;
        };
        if matches!(
            result["status"].as_str(),
            Some("async_launched" | "remote_launched")
        ) {
            if let Some(key) = result["taskId"]
                .as_str()
                .or_else(|| result["agentId"].as_str())
            {
                self.tasks.insert(key.to_owned(), id.to_owned());
                self.background.insert(key.to_owned());
                self.progress(
                    id.to_owned(),
                    Some(key),
                    Some(ToolStatus::Background),
                    result["description"].as_str().unwrap_or_default(),
                );
                return;
            }
        }
        if self
            .tasks
            .iter()
            .any(|(task, tool)| tool == id && self.background.contains(task))
        {
            return;
        }
        let outcome = Outcome::of(block, result, &self.cwd);
        self.emit(AgentEvent::Update {
            id: id.to_string(),
            apply: Box::new(move |body| outcome.settle(body)),
        });
    }

    fn request_item(&mut self, message: &Value, id: &str, body: ItemBody) {
        let parent = message["parent_tool_use_id"].as_str().or_else(|| {
            let key = message["request"]["agent_id"].as_str()?;
            self.tasks.get(key).map(String::as_str)
        });
        if let Some(parent) = parent {
            self.streams
                .entry(parent.into())
                .or_default()
                .pending
                .insert(id.to_owned());
        }
        self.emit(AgentEvent::placed(id.into(), body, parent));
    }

    /// Claude asks whether it may run a tool.
    async fn control_request(&mut self, message: &Value) -> anyhow::Result<()> {
        let request = &message["request"];
        let Some(id) = message["request_id"].as_str() else {
            return Ok(());
        };
        if self.pending.contains_key(id) || self.forms.contains_key(id) {
            return Ok(());
        }
        match request["subtype"].as_str() {
            Some("elicitation") => {
                if let Some((form, body)) = Form::read(request, id, &self.events) {
                    self.forms.insert(id.to_owned(), form);
                    self.request_item(message, id, body);
                    return Ok(());
                }
                self.emit(AgentEvent::InputError(input::UNSUPPORTED.into()));
                return self.respond(id, input::decline()).await;
            }
            Some("request_user_dialog") => {
                // Dialog payloads are opaque per kind. The SDK requires a
                // cancelled result for a kind the client cannot render.
                self.emit(AgentEvent::InputError(
                    "Claude requested a dialog this client cannot display. Check the CLI.".into(),
                ));
                return self.respond(id, json!({"behavior":"cancelled"})).await;
            }
            Some("can_use_tool") => (),
            _ => {
                return self
                    .write(json!({"type":"control_response","response":{
                "subtype":"error","request_id":id,"error":"Unsupported Claude request"}}))
                    .await
            }
        }
        let name = request["tool_name"].as_str().unwrap_or("tool");
        let suggestions = request["permission_suggestions"].clone();
        // Only offer a persistent grant when the entire rule set, including
        // where each rule will be saved, can be reviewed in this card.
        let grant = suggestions
            .as_array()
            .filter(|rules| {
                request["suppress_always_allow_rule"] != true
                    && request["auto_mode_unchecked"] != true
                    && !rules.is_empty()
                    && rules.iter().all(|rule| {
                        matches!(
                            rule["destination"].as_str(),
                            Some(
                                "userSettings"
                                    | "projectSettings"
                                    | "localSettings"
                                    | "session"
                                    | "cliArg"
                            )
                        )
                    })
            })
            .map(|_| super::pretty(&suggestions))
            .filter(|text| text.len() <= 16 * 1024);
        self.pending.insert(
            id.to_string(),
            Pending {
                input: request["input"].clone(),
                suggestions,
            },
        );
        if name == "AskUserQuestion" {
            let questions = questions(&request["input"]);
            let mut keys = HashSet::new();
            if questions.is_empty()
                || questions
                    .iter()
                    .any(|q| q.text.is_empty() || !keys.insert(&q.text))
            {
                self.emit(AgentEvent::InputError(input::UNSUPPORTED.into()));
                return self.reply(id, Vec::new()).await;
            }
            self.request_item(
                message,
                id,
                ItemBody::Question {
                    questions,
                    prompt: String::new(),
                    delivery: if request["non_blocking"] == true {
                        weft_proto::Delivery::Concurrent
                    } else {
                        weft_proto::Delivery::Blocking
                    },
                    answers: None,
                },
            );
            return Ok(());
        }
        let (title, detail) = match name {
            // The plan itself is already on screen.
            "ExitPlanMode" => (String::new(), String::new()),
            _ => {
                let (title, detail, _) = describe(name, &request["input"], &self.cwd);
                (format!(": {title}"), detail)
            }
        };
        let mut options = vec![option(OptionStyle::Allow)];
        if grant.is_some() {
            let mut always = option(OptionStyle::AllowAlways);
            always.grant = grant;
            options.push(always);
        }
        options.push(option(OptionStyle::Deny));
        self.request_item(
            message,
            id,
            ItemBody::Permission {
                proposal: None,
                title: format!("{name}{title}"),
                detail,
                options,
                chosen: None,
            },
        );
        Ok(())
    }

    async fn answer(&mut self, request_id: &str, option_id: &str) -> anyhow::Result<()> {
        let Some(pending) = self.pending.remove(request_id) else {
            self.emit(AgentEvent::withdrawn(request_id));
            return Ok(());
        };
        let response = match option_id {
            "allow" => json!({ "behavior": "allow", "updatedInput": pending.input }),
            "always" => json!({
                "behavior": "allow",
                "updatedInput": pending.input,
                "updatedPermissions": pending.suggestions,
            }),
            _ => json!({ "behavior": "deny", "message": "The user denied this request." }),
        };
        self.respond(request_id, response).await?;
        self.emit(AgentEvent::chosen(request_id, option_id));
        Ok(())
    }

    /// Hands Claude the answers to an `AskUserQuestion`, keyed by question.
    async fn reply(&mut self, request_id: &str, answers: Vec<String>) -> anyhow::Result<()> {
        if let Some(form) = self.forms.get(request_id) {
            let Some(response) = form.reply(&answers) else {
                self.emit(AgentEvent::rejected(request_id, input::INVALID));
                return Ok(());
            };
            self.respond(request_id, response).await?;
            self.forms.remove(request_id);
            self.emit(AgentEvent::answered(request_id, answers));
            return Ok(());
        }
        let Some(mut pending) = self.pending.remove(request_id) else {
            self.emit(AgentEvent::withdrawn(request_id));
            return Ok(());
        };
        let response = if answers.is_empty() {
            json!({ "behavior": "deny", "message": "The user dismissed the questions." })
        } else {
            let by_question = questions(&pending.input)
                .into_iter()
                .zip(&answers)
                .map(|(question, answer)| (question.text, json!(answer)))
                .collect();
            pending.input["answers"] = Value::Object(by_question);
            json!({ "behavior": "allow", "updatedInput": pending.input })
        };
        self.respond(request_id, response).await?;
        self.emit(AgentEvent::answered(request_id, answers));
        Ok(())
    }

    async fn respond(&mut self, request_id: &str, response: Value) -> anyhow::Result<()> {
        self.write(json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": response },
        }))
        .await
    }

    async fn control(&mut self, request: Value) -> anyhow::Result<String> {
        self.requests += 1;
        let request_id = format!("weft-{}", self.requests);
        self.write(
            json!({ "type": "control_request", "request_id": request_id, "request": request }),
        )
        .await?;
        Ok(request_id)
    }

    async fn write(&mut self, message: Value) -> anyhow::Result<()> {
        write_line(&mut self.stdin, &message).await
    }

    fn emit(&self, event: AgentEvent) {
        let _ = self.events.send(event);
    }
}

/// What a prompt's message holds: its text, or, with attachments, the
/// pictures and then a text that says where every file lies.
async fn content(text: &str, attachments: &[Attachment], proposal: Option<String>) -> Value {
    if attachments.is_empty() && proposal.is_none() {
        return json!(text);
    }
    let shown = pictures(attachments).await;
    let is_shown = |file: &Attachment| shown.iter().any(|picture| picture.path == file.path);
    let text = with_files(text, attachments, is_shown);
    let mut blocks: Vec<Value> = shown
        .iter()
        .map(|picture| {
            let source =
                json!({ "type": "base64", "media_type": picture.mime, "data": picture.data });
            json!({ "type": "image", "source": source })
        })
        .collect();
    if let Some(label) = proposal {
        blocks.push(json!({"type":"text", "text":label}));
    }
    blocks.push(json!({ "type": "text", "text": text }));
    json!(blocks)
}

/// What a complete `tool_use` block is shown as: a tool card, the todo
/// list as a plan, a finished plan as prose. `None` for a question, which
/// has an item of its own.
pub(super) fn tool_body(block: &Value, cwd: &Path) -> Option<ItemBody> {
    let name = block["name"].as_str().unwrap_or("tool");
    let input = &block["input"];
    match name {
        "TodoWrite" => {
            let steps = plan_steps(&input["todos"], "content");
            return Some(ItemBody::Plan { steps });
        }
        // The plan is Markdown; it reads best as a message.
        "ExitPlanMode" => {
            let text = input["plan"].as_str().unwrap_or("").to_string();
            return Some(ItemBody::Agent { text, done: true });
        }
        "AskUserQuestion" => return None,
        _ => {}
    }
    let kind = tool_kind(name);
    let diffs = if kind == ToolKind::Edit {
        describe(name, input, cwd).2
    } else {
        Vec::new()
    };
    let skill = match name {
        "Skill" => input["skill"].as_str().map(str::to_owned),
        "Read" => input["file_path"].as_str().and_then(super::skill_file),
        _ => None,
    };
    let mut body = super::step(kind, name, skill, ToolStatus::Running, diffs);
    if matches!(name, "Agent" | "Task") {
        if let ItemBody::Tool { label, agent, .. } = &mut body {
            let field = |key: &str| input[key].as_str().unwrap_or_default();
            let path = field("subagent_type");
            *label = super::clip(
                if field("name").is_empty() {
                    path
                } else {
                    field("name")
                },
                80,
            );
            *agent = Some(Box::new(weft_proto::AgentActivity {
                path: super::clip(path, 100),
                description: super::clip(field("description"), 512),
                model: super::clip(field("model"), 80),
                ..Default::default()
            }));
        }
    }
    Some(body)
}

/// How a tool call ended, from its `tool_result` block and Claude's
/// structured account of what the tool did.
pub(super) struct Outcome {
    failed: bool,
    /// For an edit: the patch with the file's real line numbers, which
    /// replaces the one guessed from the call.
    applied: Option<FileDiff>,
}

impl Outcome {
    pub(super) fn of(block: &Value, result: &Value, cwd: &Path) -> Self {
        Self {
            failed: block["is_error"].as_bool().unwrap_or(false),
            applied: applied_patch(result, cwd),
        }
    }

    /// Closes the tool item the call is shown as.
    pub(super) fn settle(self, body: &mut ItemBody) {
        let ItemBody::Tool {
            agent,
            status,
            diffs,
            ..
        } = body
        else {
            return;
        };
        if let Some(applied) = self.applied {
            *diffs = vec![applied];
        }
        if let Some(card) = agent {
            card.finished_at = Some(weft_proto::now_ms());
        }
        *status = if self.failed {
            ToolStatus::Failed
        } else {
            ToolStatus::Done
        };
    }
}

fn uncarded(name: &Value) -> bool {
    name.as_str().is_some_and(|name| UNCARDED.contains(&name))
}

/// The patch Claude applied to a file, from an edit's structured result.
fn applied_patch(result: &Value, cwd: &Path) -> Option<FileDiff> {
    let hunks = result["structuredPatch"].as_array()?;
    let mut patch = String::new();
    for hunk in hunks {
        let number = |key: &str| hunk[key].as_u64().unwrap_or(0);
        patch.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            number("oldStart"),
            number("oldLines"),
            number("newStart"),
            number("newLines")
        ));
        for line in hunk["lines"].as_array().into_iter().flatten() {
            patch.push_str(line.as_str().unwrap_or(""));
            patch.push('\n');
        }
    }
    (!patch.is_empty()).then(|| FileDiff {
        source: None,
        path: shown_path(result["filePath"].as_str().unwrap_or(""), cwd),
        patch,
    })
}

fn tool_kind(name: &str) -> ToolKind {
    match name {
        "Bash" | "BashOutput" | "KillShell" => ToolKind::Execute,
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => ToolKind::Edit,
        "Read" => ToolKind::Read,
        "Grep" | "Glob" | "LS" => ToolKind::Search,
        "WebFetch" | "WebSearch" => ToolKind::Fetch,
        _ => ToolKind::Other,
    }
}

/// Title, readable detail and diffs for a tool call.
fn describe(name: &str, input: &Value, cwd: &Path) -> (String, String, Vec<FileDiff>) {
    let text = |key: &str| input[key].as_str().unwrap_or("").to_string();
    let path = shown_path(&text("file_path"), cwd);
    match name {
        "Bash" => (first_line(&text("command")), text("command"), Vec::new()),
        "Read" => (path, String::new(), Vec::new()),
        "Edit" => {
            let diffs = vec![diff(&path, &text("old_string"), &text("new_string"))];
            (path, String::new(), diffs)
        }
        "MultiEdit" => {
            let diffs = input["edits"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|edit| {
                    diff(
                        &path,
                        edit["old_string"].as_str().unwrap_or(""),
                        edit["new_string"].as_str().unwrap_or(""),
                    )
                })
                .collect();
            (path, String::new(), diffs)
        }
        "Write" => {
            let diffs = vec![diff(&path, "", &text("content"))];
            (path, String::new(), diffs)
        }
        "Grep" | "Glob" => (text("pattern"), pretty(input), Vec::new()),
        "WebFetch" => (text("url"), text("prompt"), Vec::new()),
        "WebSearch" => (text("query"), String::new(), Vec::new()),
        "Task" | "Agent" => (
            format!("{name}: {}", text("description")),
            text("prompt"),
            Vec::new(),
        ),
        _ => (name.to_string(), pretty(input), Vec::new()),
    }
}
