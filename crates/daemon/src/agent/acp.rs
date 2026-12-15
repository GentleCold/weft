//! agy, driven through the Agent Client Protocol (`agy acp`): JSON-RPC over
//! stdio with `session/update` notifications.

use super::local::{stamp, Conversation, Kept, LISTED};
use std::collections::{HashMap, HashSet};
use weft_proto::CliSession;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{
    Attachment, FileDiff, ItemBody, OptionStyle, PermissionOption, ToolKind, ToolStatus, Usage,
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
    compactions: HashSet<String>,
    /// Open permission requests: item id to request id.
    pending: HashMap<String, Value>,
    /// Makes item ids unique across restarts of the CLI.
    nonce: String,
    items: u64,
}

async fn connect(launch: &Launch, interactive: bool) -> anyhow::Result<(Rpc, bool)> {
    let mut args = vec!["acp".to_string()];
    if interactive {
        args.push("--dangerously-skip-permissions".into());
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
    }
    if let Some(model) = &launch.model {
        env.push(("AGY_LLM_GATEWAY_MODELS".to_string(), model.clone()));
    }
    let child = start(launch, &args, &env)?;
    let mut rpc = Rpc::new(child, true)?;
    let agent = rpc
        .call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                    "session": { "compaction": {} },
                },
                "clientInfo": { "name": "weft", "title": "Weft", "version": VERSION },
            }),
        )
        .await?;
    let takes_pictures = agent["agentCapabilities"]["promptCapabilities"]["image"] == true;
    Ok((rpc, takes_pictures))
}

pub async fn run(
    launch: Launch,
    history: History,
    mut cmds: mpsc::UnboundedReceiver<AgentCmd>,
    events: Events,
) -> anyhow::Result<()> {
    let (mut rpc, takes_pictures) = connect(&launch, true).await?;
    let (session, opened) = match history {
        History::Resume(id) => {
            let params = json!({ "sessionId": id, "cwd": launch.cwd, "mcpServers": [] });
            (id, rpc.call("session/resume", params).await?)
        }
        History::Copy(origin) => {
            let opened = fork(&mut rpc, &launch, &origin.session).await?;
            let id = opened["sessionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing fork id"))?;
            (id.to_string(), opened)
        }
        History::Back(_) => anyhow::bail!("Antigravity cannot go back in a conversation"),
        History::Empty => {
            let opened = rpc
                .call(
                    "session/new",
                    json!({ "cwd": launch.cwd, "mcpServers": [] }),
                )
                .await?;
            let id = opened["sessionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("agy did not return a session id"))?
                .to_string();
            (id, opened)
        }
    };
    let _ = events.send(AgentEvent::CliSession(session.clone()));
    if let Some(model) = opened["models"]["currentModelId"].as_str() {
        if let Some(chosen) = &launch.model {
            if chosen != model {
                rpc.call(
                    "session/set_model",
                    json!({"sessionId": session, "modelId": chosen}),
                )
                .await?;
            }
        } else {
            let _ = events.send(AgentEvent::Model(model.to_string()));
        }
    }

    let mut adapter = Adapter {
        rpc,
        events,
        session,
        pictures: takes_pictures,
        prompting: None,
        open: None,
        compactions: HashSet::new(),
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

fn compaction(update: &Value) -> Option<(&str, ToolStatus)> {
    let id = update["compactionId"]
        .as_str()
        .filter(|id| !id.is_empty())?;
    let status = match update["sessionUpdate"].as_str()? {
        "compaction_summary_chunk" => ToolStatus::Running,
        "compaction_update" => match update["status"].as_str()? {
            "in_progress" => ToolStatus::Running,
            "completed" => ToolStatus::Done,
            "failed" | "cancelled" => ToolStatus::Failed,
            _ => return None,
        },
        _ => return None,
    };
    Some((id, status))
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
                if method == "session/update" && params["sessionId"] == self.session {
                    self.update(&params["update"]);
                }
            }
        }
        Ok(())
    }

    fn update(&mut self, update: &Value) {
        if let Some((id, status)) = compaction(update) {
            if self.compactions.insert(id.to_owned()) {
                self.close_prose();
            } else if status == ToolStatus::Running {
                return;
            }
            self.emit(AgentEvent::Upsert {
                id: format!("compact-{}-{id}", self.nonce),
                body: ItemBody::compaction(status),
            });
            return;
        }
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
                let id = self.tool_id(update);
                let body = ItemBody::Tool {
                    agent_path: None,
                    tool: tool_kind(update["kind"].as_str()),
                    title: update["title"].as_str().unwrap_or("tool").to_string(),
                    detail: detail(&update["rawInput"]),
                    output,
                    status: tool_status(update["status"].as_str()),
                    diffs,
                };
                let parent = update["parentToolCallId"]
                    .as_str()
                    .or_else(|| update["_meta"]["parentToolCallId"].as_str());
                if let Some(parent) = parent {
                    self.emit(AgentEvent::Inside {
                        parent: format!("{}-{parent}", self.nonce),
                        id,
                        body,
                    });
                } else {
                    self.emit(AgentEvent::Upsert { id, body });
                }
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

async fn fork(rpc: &mut Rpc, launch: &Launch, id: &str) -> anyhow::Result<Value> {
    let params = json!({"sessionId": id, "cwd": launch.cwd, "mcpServers": []});
    let opened = rpc.call("session/fork", params).await?;
    anyhow::ensure!(
        opened["sessionId"].as_str().is_some_and(|new| new != id),
        "agy did not make a copy"
    );
    Ok(opened)
}

pub async fn sessions(
    launch: &Launch,
    skip: &HashSet<String>,
    text: &str,
) -> anyhow::Result<(Vec<CliSession>, bool)> {
    let (mut rpc, _) = connect(launch, false).await?;
    let mut sessions = Vec::new();
    let needle = text.to_lowercase();
    let mut cursor = Value::Null;
    loop {
        let page = rpc.call("session/list", json!({"cursor": cursor})).await?;
        for entry in page["sessions"].as_array().into_iter().flatten() {
            let Some(id) = entry["sessionId"].as_str().filter(|id| !skip.contains(*id)) else {
                continue;
            };
            let title = entry["title"].as_str().unwrap_or(id);
            let cwd = entry["cwd"].as_str().unwrap_or_default();
            if !format!("{title} {cwd}").to_lowercase().contains(&needle) {
                continue;
            }
            sessions.push(CliSession {
                id: id.to_owned(),
                title: title.to_owned(),
                cwd: cwd.to_owned(),
                at: stamp(entry["updatedAt"].as_str().unwrap_or_default()),
            });
            if sessions.len() > LISTED {
                sessions.truncate(LISTED);
                return Ok((sessions, true));
            }
        }
        if !page["nextCursor"].is_string() || page["nextCursor"] == cursor {
            break;
        }
        cursor = page["nextCursor"].clone();
    }
    Ok((sessions, false))
}

pub async fn read(launch: &Launch, id: &str) -> anyhow::Result<Conversation> {
    let (mut rpc, _) = connect(launch, false).await?;
    let wanted = rpc
        .request(
            "session/load",
            json!({"sessionId": id, "cwd": launch.cwd, "mcpServers": []}),
        )
        .await?;
    let mut items: Vec<Kept> = Vec::new();
    let mut compactions = HashMap::new();
    loop {
        match rpc.next().await? {
            Incoming::Response { id, result } if id == wanted => {
                result.map_err(|err| anyhow::anyhow!(error_text(&err)))?;
                break;
            }
            Incoming::Notification { method, params }
                if method == "session/update" && params["sessionId"] == id =>
            {
                let update = &params["update"];
                if let Some((id, status)) = compaction(update) {
                    let at = *compactions.entry(id.to_owned()).or_insert_with(|| {
                        items.push(Kept::new(0, ItemBody::compaction(ToolStatus::Failed), None));
                        items.len() - 1
                    });
                    if status != ToolStatus::Running {
                        items[at].body = ItemBody::compaction(status);
                    }
                    continue;
                }
                let text = update["content"]["text"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let body = match update["sessionUpdate"].as_str() {
                    Some("user_message_chunk") => ItemBody::User {
                        text,
                        attachments: Vec::new(),
                        stats: None,
                    },
                    Some("agent_message_chunk") => ItemBody::Agent { text, done: true },
                    Some("agent_thought_chunk") => ItemBody::Thought { text, done: true },
                    Some("tool_call") => {
                        let (output, diffs) = tool_content(&update["content"]);
                        ItemBody::Tool {
                            agent_path: None,
                            tool: tool_kind(update["kind"].as_str()),
                            title: update["title"].as_str().unwrap_or("tool").to_owned(),
                            detail: detail(&update["rawInput"]),
                            output,
                            diffs,
                            status: ToolStatus::Done,
                        }
                    }
                    _ => continue,
                };
                items.push(Kept::new(0, body, None));
            }
            Incoming::Request { id, method, .. } => rpc.refuse(id, &method).await?,
            _ => {}
        }
    }
    Ok(Conversation {
        items,
        end: None,
        cwd: Default::default(),
    })
}

pub async fn side(
    launch: &Launch,
    from: Option<&super::Origin>,
    text: &str,
) -> anyhow::Result<String> {
    let (mut rpc, _) = connect(launch, false).await?;
    let opened = match from {
        Some(from) => fork(&mut rpc, launch, &from.session).await?,
        None => {
            rpc.call("session/new", json!({"cwd": launch.cwd, "mcpServers": []}))
                .await?
        }
    };
    let session = opened["sessionId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing session id"))?;
    let question = format!("Answer in text only, without running tools or editing files.\n{text}");
    let wanted = rpc
        .request(
            "session/prompt",
            json!({"sessionId": session, "prompt":[{"type":"text","text": question}]}),
        )
        .await?;
    let mut answer = String::new();
    loop {
        match rpc.next().await? {
            Incoming::Response { id, result } if id == wanted => {
                result.map_err(|err| anyhow::anyhow!(error_text(&err)))?;
                return Ok(answer);
            }
            Incoming::Notification { params, .. }
                if params["sessionId"] == session
                    && params["update"]["sessionUpdate"] == "agent_message_chunk" =>
            {
                answer.push_str(
                    params["update"]["content"]["text"]
                        .as_str()
                        .unwrap_or_default(),
                );
            }
            Incoming::Request { id, method, .. } => rpc.refuse(id, &method).await?,
            _ => {}
        }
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
