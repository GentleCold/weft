//! Claude Code, driven through `--input-format stream-json` and
//! `--output-format stream-json`. Permission prompts arrive as
//! `control_request` messages because of `--permission-prompt-tool stdio`;
//! so do the questions of `AskUserQuestion` and the plan of `ExitPlanMode`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::mpsc;
use weft_proto::{
    Choice, FileDiff, ItemBody, NoticeLevel, OptionStyle, PermissionMode, Question, ToolKind,
    ToolStatus, Usage,
};

use super::{
    clip_output, diff, first_line, option, pipes, plan_steps, pretty, prose, shown_path, start,
    write_line, AgentCmd, AgentEvent, Events, History, Launch, Origin, BRIEFING,
};

/// Tools that are shown as something other than a tool card: the todo list
/// as a plan, a question as a form, a finished plan as prose.
const UNCARDED: [&str; 3] = ["TodoWrite", "AskUserQuestion", "ExitPlanMode"];

/// A permission request Claude is waiting on.
struct Pending {
    input: Value,
    suggestions: Value,
}

/// A text or thinking block of the message being streamed.
struct Block {
    id: String,
    /// The item, until its first text arrives. Prose is shown from then on,
    /// so a block that stays empty leaves nothing behind.
    unshown: Option<ItemBody>,
}

struct Adapter {
    stdin: ChildStdin,
    events: Events,
    cwd: PathBuf,
    /// The prose blocks of the message being streamed, by index.
    blocks: HashMap<u64, Block>,
    pending: HashMap<String, Pending>,
    usage: Usage,
    interrupting: bool,
    requests: u64,
}

/// The environment that points Claude Code at the provider.
pub fn provider_env(launch: &Launch) -> Vec<(String, String)> {
    let Some(provider) = &launch.provider else {
        return Vec::new();
    };
    vec![
        (
            "ANTHROPIC_BASE_URL".to_string(),
            provider.root().to_string(),
        ),
        ("ANTHROPIC_AUTH_TOKEN".to_string(), provider.api_key.clone()),
    ]
}

/// The arguments that start Claude Code on a copy of a conversation.
pub fn copy_args(origin: &Origin) -> Vec<String> {
    let mut args = vec![
        "--resume".to_string(),
        origin.session.clone(),
        "--fork-session".to_string(),
    ];
    if let Some(at) = &origin.at {
        args.extend(["--resume-session-at".to_string(), at.clone()]);
    }
    args
}

pub async fn run(
    launch: Launch,
    history: History,
    mut cmds: mpsc::UnboundedReceiver<AgentCmd>,
    events: Events,
) -> anyhow::Result<()> {
    let mode = match launch.permission {
        PermissionMode::Ask => "default",
        PermissionMode::Auto => "acceptEdits",
        PermissionMode::Full => "bypassPermissions",
    };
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
        BRIEFING,
        "--permission-mode",
        mode,
    ]
    .map(str::to_string)
    .to_vec();
    if let Some(model) = &launch.model {
        args.extend(["--model".to_string(), model.clone()]);
    }
    match history {
        History::Empty => {}
        History::Resume(id) => args.extend(["--resume".to_string(), id]),
        History::Copy(origin) => args.extend(copy_args(&origin)),
    }
    let mut child = start(&launch, &args, &provider_env(&launch))?;
    let (stdin, stdout) = pipes(&mut child)?;
    let mut lines = BufReader::new(stdout).lines();
    let mut adapter = Adapter {
        stdin,
        events,
        cwd: launch.cwd.clone(),
        blocks: HashMap::new(),
        pending: HashMap::new(),
        usage: Usage::default(),
        interrupting: false,
        requests: 0,
    };
    adapter
        .control(json!({ "subtype": "initialize", "hooks": null }))
        .await?;

    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else {
                    anyhow::bail!("claude exited");
                };
                if let Ok(message) = serde_json::from_str::<Value>(&line) {
                    adapter.handle(message).await?;
                }
            }
            cmd = cmds.recv() => match cmd {
                // The session is gone; dropping the child kills the process.
                None => return Ok(()),
                Some(AgentCmd::Prompt(text)) => {
                    adapter.interrupting = false;
                    adapter.write(json!({
                        "type": "user",
                        "message": { "role": "user", "content": text },
                        "parent_tool_use_id": null,
                        "session_id": "",
                    })).await?;
                }
                Some(AgentCmd::Interrupt) => {
                    adapter.interrupting = true;
                    adapter.control(json!({ "subtype": "interrupt" })).await?;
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

impl Adapter {
    async fn handle(&mut self, message: Value) -> anyhow::Result<()> {
        // Messages produced inside a sub-agent stay inside its tool card.
        if !message["parent_tool_use_id"].is_null() {
            return Ok(());
        }
        match message["type"].as_str().unwrap_or("") {
            "system" if message["subtype"] == "init" => {
                if let Some(id) = message["session_id"].as_str() {
                    self.emit(AgentEvent::CliSession(id.to_string()));
                }
            }
            "system" if message["subtype"] == "compact_boundary" => {
                let tokens = |key: &str| message["compact_metadata"][key].as_u64().unwrap_or(0);
                self.emit(AgentEvent::Upsert {
                    id: format!("compact-{}", message["uuid"].as_str().unwrap_or("")),
                    body: ItemBody::Notice {
                        level: NoticeLevel::Info,
                        text: format!(
                            "Context compacted: {} → {} tokens",
                            tokens("pre_tokens"),
                            tokens("post_tokens")
                        ),
                    },
                });
            }
            "stream_event" => self.stream(&message),
            "assistant" => {
                if let Some(uuid) = message["uuid"].as_str() {
                    self.emit(AgentEvent::Mark(uuid.to_string()));
                }
                // What a slash command printed comes as a whole message that
                // no model wrote, so it was never streamed.
                let local = message["message"]["model"] == "<synthetic>";
                for (index, block) in message["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    if block["type"] == "tool_use" {
                        self.tool_use(block);
                    } else if local && block["type"] == "text" {
                        self.emit(AgentEvent::Upsert {
                            id: format!("local-{}-{index}", message["uuid"].as_str().unwrap_or("")),
                            body: ItemBody::Agent {
                                text: block["text"].as_str().unwrap_or("").to_string(),
                                done: true,
                            },
                        });
                    }
                }
            }
            "user" => {
                for block in message["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if block["type"] == "tool_result" {
                        self.tool_result(block, &message["tool_use_result"]);
                    }
                }
            }
            "control_request" => self.control_request(&message),
            "control_cancel_request" => {
                if let Some(id) = message["request_id"].as_str() {
                    self.pending.remove(id);
                    // The request was a permission prompt or a question.
                    self.emit(AgentEvent::chosen(id, "cancelled"));
                    self.emit(AgentEvent::answered(id, Vec::new()));
                }
            }
            "result" => {
                let failed = message["is_error"].as_bool().unwrap_or(false) && !self.interrupting;
                let error = failed.then(|| {
                    message["result"]
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| message["errors"].as_array().map(|e| pretty(&json!(e))))
                        .unwrap_or_else(|| {
                            message["subtype"].as_str().unwrap_or("failed").to_string()
                        })
                });
                self.interrupting = false;
                self.emit(AgentEvent::TurnEnd { error });
            }
            _ => {}
        }
        Ok(())
    }

    /// Partial-message events: they carry the text as it is generated.
    fn stream(&mut self, message: &Value) {
        let event = &message["event"];
        let index = event["index"].as_u64().unwrap_or(0);
        match event["type"].as_str().unwrap_or("") {
            "message_start" => {
                self.blocks.clear();
                let usage = &event["message"]["usage"];
                self.usage.input = [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                ]
                .iter()
                .map(|key| usage[key].as_u64().unwrap_or(0))
                .sum();
            }
            "content_block_start" => {
                let block = &event["content_block"];
                let message_id = message["api_message_id"].as_str().unwrap_or("message");
                let id = format!("{message_id}-{index}");
                match block["type"].as_str().unwrap_or("") {
                    kind @ ("text" | "thinking") => {
                        let unshown = Some(prose(kind == "thinking"));
                        self.blocks.insert(index, Block { id, unshown });
                    }
                    // Shown at once, so a long input does not look like a stall.
                    // The input follows in the complete message.
                    "tool_use" if !uncarded(&block["name"]) => self.emit(AgentEvent::Upsert {
                        id: block["id"].as_str().unwrap_or("tool").to_string(),
                        body: ItemBody::Tool {
                            tool: tool_kind(block["name"].as_str().unwrap_or("")),
                            title: block["name"].as_str().unwrap_or("tool").to_string(),
                            detail: String::new(),
                            output: String::new(),
                            status: ToolStatus::Running,
                            diffs: Vec::new(),
                        },
                    }),
                    _ => {}
                }
            }
            "content_block_delta" => {
                let delta = &event["delta"];
                let text = match delta["type"].as_str().unwrap_or("") {
                    "text_delta" => delta["text"].as_str(),
                    "thinking_delta" => delta["thinking"].as_str(),
                    _ => None,
                };
                let (Some(text), Some(block)) = (text, self.blocks.get_mut(&index)) else {
                    return;
                };
                if text.is_empty() {
                    return;
                }
                let id = block.id.clone();
                if let Some(body) = block.unshown.take() {
                    self.emit(AgentEvent::Upsert {
                        id: id.clone(),
                        body,
                    });
                }
                self.emit(AgentEvent::Append {
                    id,
                    text: text.to_string(),
                });
            }
            "content_block_stop" => {
                let Some(block) = self.blocks.remove(&index) else {
                    return;
                };
                if block.unshown.is_none() {
                    self.emit(AgentEvent::finished(block.id));
                }
            }
            "message_delta" => {
                self.usage.output += event["usage"]["output_tokens"].as_u64().unwrap_or(0);
                self.emit(AgentEvent::Usage(self.usage));
            }
            _ => {}
        }
    }

    /// A complete tool call: the input is known now.
    fn tool_use(&mut self, block: &Value) {
        let id = block["id"].as_str().unwrap_or("tool").to_string();
        let name = block["name"].as_str().unwrap_or("tool");
        let input = &block["input"];
        match name {
            "TodoWrite" => {
                let steps = plan_steps(&input["todos"], "content");
                let body = ItemBody::Plan { steps };
                return self.emit(AgentEvent::Upsert { id, body });
            }
            // The plan is Markdown; it reads best as a message.
            "ExitPlanMode" => {
                let text = input["plan"].as_str().unwrap_or("").to_string();
                let body = ItemBody::Agent { text, done: true };
                return self.emit(AgentEvent::Upsert { id, body });
            }
            // Shown when Claude asks for the answer, below.
            "AskUserQuestion" => return,
            _ => {}
        }
        let (title, detail, diffs) = describe(name, input, &self.cwd);
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Tool {
                tool: tool_kind(name),
                title,
                detail,
                output: String::new(),
                status: ToolStatus::Running,
                diffs,
            },
        });
    }

    /// A tool finished. `result` is Claude's structured account of what it
    /// did; for an edit it holds the patch with the file's real line numbers,
    /// which replaces the one guessed from the call.
    fn tool_result(&mut self, block: &Value, result: &Value) {
        let Some(id) = block["tool_use_id"].as_str() else {
            return;
        };
        let applied = applied_patch(result, &self.cwd);
        let text = match &block["content"] {
            Value::String(text) => text.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        };
        let failed = block["is_error"].as_bool().unwrap_or(false);
        self.emit(AgentEvent::Update {
            id: id.to_string(),
            apply: Box::new(move |body| {
                if let ItemBody::Tool {
                    output,
                    status,
                    diffs,
                    ..
                } = body
                {
                    if let Some(applied) = applied {
                        *diffs = vec![applied];
                    }
                    *output = clip_output(&text);
                    *status = if failed {
                        ToolStatus::Failed
                    } else {
                        ToolStatus::Done
                    };
                }
            }),
        });
    }

    /// Claude asks whether it may run a tool.
    fn control_request(&mut self, message: &Value) {
        let request = &message["request"];
        let Some(id) = message["request_id"].as_str() else {
            return;
        };
        if request["subtype"] != "can_use_tool" {
            return;
        }
        let name = request["tool_name"].as_str().unwrap_or("tool");
        let suggestions = request["permission_suggestions"].clone();
        if name == "AskUserQuestion" {
            let questions = questions(&request["input"]);
            self.pending.insert(
                id.to_string(),
                Pending {
                    input: request["input"].clone(),
                    suggestions,
                },
            );
            return self.emit(AgentEvent::Upsert {
                id: id.to_string(),
                body: ItemBody::Question {
                    questions,
                    answers: None,
                },
            });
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
        if suggestions.as_array().is_some_and(|s| !s.is_empty()) {
            options.push(option(OptionStyle::AllowAlways));
        }
        options.push(option(OptionStyle::Deny));
        self.pending.insert(
            id.to_string(),
            Pending {
                input: request["input"].clone(),
                suggestions,
            },
        );
        self.emit(AgentEvent::Upsert {
            id: id.to_string(),
            body: ItemBody::Permission {
                title: format!("{name}{title}"),
                detail,
                options,
                chosen: None,
            },
        });
    }

    async fn answer(&mut self, request_id: &str, option_id: &str) -> anyhow::Result<()> {
        let Some(pending) = self.pending.remove(request_id) else {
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
        self.emit(AgentEvent::chosen(request_id, option_id));
        self.write(json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": response },
        }))
        .await
    }

    /// Hands Claude the answers to an `AskUserQuestion`, keyed by question.
    async fn reply(&mut self, request_id: &str, answers: Vec<String>) -> anyhow::Result<()> {
        let Some(mut pending) = self.pending.remove(request_id) else {
            return Ok(());
        };
        let response = if answers.is_empty() {
            json!({ "behavior": "deny", "message": "The user dismissed the questions." })
        } else {
            let by_question: serde_json::Map<String, Value> = pending.input["questions"]
                .as_array()
                .into_iter()
                .flatten()
                .zip(&answers)
                .map(|(question, answer)| {
                    let text = question["question"].as_str().unwrap_or("").to_string();
                    (text, json!(answer))
                })
                .collect();
            pending.input["answers"] = Value::Object(by_question);
            json!({ "behavior": "allow", "updatedInput": pending.input })
        };
        self.emit(AgentEvent::answered(request_id, answers));
        self.write(json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": response },
        }))
        .await
    }

    async fn control(&mut self, request: Value) -> anyhow::Result<()> {
        self.requests += 1;
        let request_id = format!("weft-{}", self.requests);
        self.write(
            json!({ "type": "control_request", "request_id": request_id, "request": request }),
        )
        .await
    }

    async fn write(&mut self, message: Value) -> anyhow::Result<()> {
        write_line(&mut self.stdin, &message).await
    }

    fn emit(&self, event: AgentEvent) {
        let _ = self.events.send(event);
    }
}

fn uncarded(name: &Value) -> bool {
    name.as_str().is_some_and(|name| UNCARDED.contains(&name))
}

/// The questions of an `AskUserQuestion` call.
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
