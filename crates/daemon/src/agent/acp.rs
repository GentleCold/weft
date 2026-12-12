//! agy, driven through the Agent Client Protocol (`agy acp`): JSON-RPC over
//! stdio with `session/update` notifications.

use std::collections::HashMap;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{
    Attachment, FileDiff, ItemBody, OptionStyle, PermissionMode, PermissionOption, ToolKind,
    ToolStatus, Usage,
};

use super::rpc::{error_text, Incoming, Rpc};
use super::{
    clip_output, diff, nonce, pictures, plan_steps, pretty, prose, start, with_files, AgentCmd,
    AgentEvent, Events, History, Launch,
};

struct Adapter {
    rpc: Rpc,
    events: Events,
    session: String,
    /// Whether the agent takes pictures inside a prompt.
    pictures: bool,
    /// Id of the `session/prompt` request in flight.
    prompting: Option<u64>,
    /// The prose item chunks are being appended to, and whether it is a
    /// thought. ACP chunks carry no item id, so a new item starts whenever
    /// the kind changes or a tool call comes between.
    open: Option<(String, bool)>,
    /// Open permission requests: item id to request id.
    pending: HashMap<String, Value>,
    /// Makes item ids unique across restarts of the CLI.
    nonce: String,
    items: u64,
}

pub async fn run(
    launch: Launch,
    history: History,
    mut cmds: mpsc::UnboundedReceiver<AgentCmd>,
    events: Events,
) -> anyhow::Result<()> {
    let mut args = vec!["acp".to_string()];
    if launch.permission == PermissionMode::Full {
        args.push("--dangerously-skip-permissions".to_string());
    }
    let mut env = Vec::new();
    if let Some(provider) = &launch.provider {
        env.push((
            "AGY_LLM_GATEWAY_URL".to_string(),
            provider.root().to_string(),
        ));
        env.push((
            "AGY_LLM_GATEWAY_API_KEY".to_string(),
            provider.api_key.clone(),
        ));
        env.push((
            "AGY_LLM_GATEWAY_WIRE_PROTOCOL".to_string(),
            "openai".to_string(),
        ));
        if let Some(model) = &launch.model {
            env.push(("AGY_LLM_GATEWAY_MODELS".to_string(), model.clone()));
        }
    }
    let child = start(&launch, &args, &env)?;
    let mut rpc = Rpc::new(child, true)?;
    let agent = rpc
        .call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                },
                "clientInfo": { "name": "weft", "title": "Weft", "version": VERSION },
            }),
        )
        .await?;
    let takes_pictures = agent["agentCapabilities"]["promptCapabilities"]["image"] == true;
    let session = match history {
        History::Resume(id) => {
            let params = json!({ "sessionId": id, "cwd": launch.cwd, "mcpServers": [] });
            rpc.call("session/resume", params).await?;
            id
        }
        History::Copy(_) => anyhow::bail!("Antigravity cannot copy a conversation"),
        History::Back(_) => anyhow::bail!("Antigravity cannot go back in a conversation"),
        History::Empty => {
            let opened = rpc
                .call(
                    "session/new",
                    json!({ "cwd": launch.cwd, "mcpServers": [] }),
                )
                .await?;
            opened["sessionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("agy did not return a session id"))?
                .to_string()
        }
    };
    let _ = events.send(AgentEvent::CliSession(session.clone()));
    if launch.permission == PermissionMode::Auto {
        rpc.request(
            "session/set_mode",
            json!({ "sessionId": session, "modeId": "accept-edits" }),
        )
        .await?;
    }

    let mut adapter = Adapter {
        rpc,
        events,
        session,
        pictures: takes_pictures,
        prompting: None,
        open: None,
        pending: HashMap::new(),
        nonce: nonce(),
        items: 0,
    };
    loop {
        tokio::select! {
            incoming = adapter.rpc.next() => adapter.handle(incoming?).await?,
            cmd = cmds.recv() => match cmd {
                None => return Ok(()),
                Some(AgentCmd::Prompt { text, attachments }) => {
                    let shown = match adapter.pictures {
                        true => pictures(&attachments).await,
                        false => Vec::new(),
                    };
                    let is_shown = |file: &Attachment| shown.iter().any(|picture| picture.path == file.path);
                    let text = with_files(&text, &attachments, is_shown);
                    let mut prompt: Vec<Value> = shown
                        .iter()
                        .map(|picture| json!({ "type": "image", "mimeType": picture.mime, "data": picture.data }))
                        .collect();
                    prompt.push(json!({ "type": "text", "text": text }));
                    let params = json!({ "sessionId": adapter.session, "prompt": prompt });
                    adapter.prompting = Some(adapter.rpc.request("session/prompt", params).await?);
                }
                Some(AgentCmd::Interrupt) => {
                    let params = json!({ "sessionId": adapter.session });
                    adapter.rpc.notify("session/cancel", params).await?;
                }
                Some(AgentCmd::Permission { item_id, option_id }) => {
                    if let Some(request) = adapter.pending.remove(&item_id) {
                        adapter.emit(AgentEvent::chosen(&item_id, &option_id));
                        let outcome = json!({ "outcome": { "outcome": "selected", "optionId": option_id } });
                        adapter.rpc.respond(request, outcome).await?;
                    }
                }
                // The protocol has no questions, so there is nothing to answer.
                Some(AgentCmd::Answer { .. }) => {}
            }
        }
    }
}

impl Adapter {
    async fn handle(&mut self, incoming: Incoming) -> anyhow::Result<()> {
        match incoming {
            Incoming::Response { id, result } => {
                if self.prompting == Some(id) {
                    self.prompting = None;
                    self.close_prose();
                    self.emit(AgentEvent::TurnEnd {
                        error: result.err().map(|e| error_text(&e)),
                    });
                }
            }
            Incoming::Request { id, method, params } => match method.as_str() {
                "session/request_permission" => self.permission(id, &params),
                _ => self.rpc.refuse(id, &method).await?,
            },
            Incoming::Notification { method, params } => {
                if method == "session/update" {
                    self.update(&params["update"]);
                }
            }
        }
        Ok(())
    }

    fn update(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str().unwrap_or("") {
            "agent_message_chunk" => {
                self.prose(update["content"]["text"].as_str().unwrap_or(""), false)
            }
            "agent_thought_chunk" => {
                self.prose(update["content"]["text"].as_str().unwrap_or(""), true)
            }
            "tool_call" => {
                self.close_prose();
                let (output, diffs) = tool_content(&update["content"]);
                self.emit(AgentEvent::Upsert {
                    id: self.tool_id(update),
                    body: ItemBody::Tool {
                        tool: tool_kind(update["kind"].as_str()),
                        title: update["title"].as_str().unwrap_or("tool").to_string(),
                        detail: detail(&update["rawInput"]),
                        output,
                        status: tool_status(update["status"].as_str()),
                        diffs,
                    },
                });
            }
            "tool_call_update" => {
                let update = update.clone();
                self.emit(AgentEvent::Update {
                    id: self.tool_id(&update),
                    apply: Box::new(move |body| {
                        let ItemBody::Tool {
                            title,
                            detail: shown,
                            output,
                            status,
                            diffs,
                            ..
                        } = body
                        else {
                            return;
                        };
                        if let Some(new) = update["title"].as_str() {
                            *title = new.to_string();
                        }
                        if !update["rawInput"].is_null() {
                            *shown = detail(&update["rawInput"]);
                        }
                        if update["status"].is_string() {
                            *status = tool_status(update["status"].as_str());
                        }
                        if update["content"].is_array() {
                            (*output, *diffs) = tool_content(&update["content"]);
                        }
                    }),
                });
            }
            "plan" => {
                let steps = plan_steps(&update["entries"], "content");
                self.emit(AgentEvent::Upsert {
                    id: format!("{}-plan", self.nonce),
                    body: ItemBody::Plan { steps },
                });
            }
            "usage_update" => self.emit(AgentEvent::Usage(Usage {
                input: update["used"].as_u64().unwrap_or(0),
                cached: 0,
                output: 0,
            })),
            "session_info_update" => {
                if let Some(title) = update["title"].as_str() {
                    self.emit(AgentEvent::Title(title.to_string()));
                }
            }
            _ => {}
        }
    }

    /// Appends a chunk of agent text or thought, starting an item if needed.
    fn prose(&mut self, text: &str, thought: bool) {
        if text.is_empty() {
            return;
        }
        if self.open.as_ref().map(|(_, is_thought)| *is_thought) != Some(thought) {
            self.close_prose();
            self.items += 1;
            let id = format!("{}-{}", self.nonce, self.items);
            self.emit(AgentEvent::Upsert {
                id: id.clone(),
                body: prose(thought),
            });
            self.open = Some((id, thought));
        }
        if let Some((id, _)) = &self.open {
            self.emit(AgentEvent::Append {
                id: id.clone(),
                text: text.to_string(),
            });
        }
    }

    fn close_prose(&mut self) {
        if let Some((id, _)) = self.open.take() {
            self.emit(AgentEvent::finished(id));
        }
    }

    /// The agent asks the user to pick one of its options.
    fn permission(&mut self, request: Value, params: &Value) {
        self.close_prose();
        let id = format!("{}-perm-{request}", self.nonce);
        let options: Vec<PermissionOption> = params["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|option| PermissionOption {
                id: option["optionId"].as_str().unwrap_or("").to_string(),
                label: option["name"].as_str().unwrap_or("").to_string(),
                style: match option["kind"].as_str() {
                    Some("allow_once") => OptionStyle::Allow,
                    Some("allow_always") => OptionStyle::AllowAlways,
                    _ => OptionStyle::Deny,
                },
            })
            .collect();
        let call = &params["toolCall"];
        self.pending.insert(id.clone(), request);
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Permission {
                title: call["title"]
                    .as_str()
                    .unwrap_or("Permission needed")
                    .to_string(),
                detail: detail(&call["rawInput"]),
                options,
                chosen: None,
            },
        });
    }

    fn tool_id(&self, update: &Value) -> String {
        format!(
            "{}-{}",
            self.nonce,
            update["toolCallId"].as_str().unwrap_or("tool")
        )
    }

    fn emit(&self, event: AgentEvent) {
        let _ = self.events.send(event);
    }
}

fn tool_kind(kind: Option<&str>) -> ToolKind {
    match kind {
        Some("execute") => ToolKind::Execute,
        Some("edit" | "delete" | "move") => ToolKind::Edit,
        Some("read") => ToolKind::Read,
        Some("search") => ToolKind::Search,
        Some("fetch") => ToolKind::Fetch,
        _ => ToolKind::Other,
    }
}

fn tool_status(status: Option<&str>) -> ToolStatus {
    match status {
        Some("completed") => ToolStatus::Done,
        Some("failed") => ToolStatus::Failed,
        _ => ToolStatus::Running,
    }
}

/// The tool input, formatted for reading. A lone `command` is shown as is.
fn detail(input: &Value) -> String {
    match input {
        Value::Null => String::new(),
        Value::Object(map)
            if map.len() == 1 && map.get("command").is_some_and(Value::is_string) =>
        {
            map["command"].as_str().unwrap_or("").to_string()
        }
        other => pretty(other),
    }
}

/// Splits ACP tool content into output text and diffs.
fn tool_content(content: &Value) -> (String, Vec<FileDiff>) {
    let mut output = String::new();
    let mut diffs = Vec::new();
    for part in content.as_array().into_iter().flatten() {
        match part["type"].as_str() {
            Some("content") => {
                if let Some(text) = part["content"]["text"].as_str() {
                    if !output.is_empty() {
                        output.push('\n');
                    }
                    output.push_str(text);
                }
            }
            Some("diff") => diffs.push(diff(
                part["path"].as_str().unwrap_or(""),
                part["oldText"].as_str().unwrap_or(""),
                part["newText"].as_str().unwrap_or(""),
            )),
            _ => {}
        }
    }
    (clip_output(&output), diffs)
}
