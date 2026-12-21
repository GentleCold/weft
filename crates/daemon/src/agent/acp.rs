//! agy, driven through the Agent Client Protocol (`agy acp`): JSON-RPC over
//! stdio with `session/update` notifications.

use super::input::{self, Form};
use super::local::{stamp, Continuation, Conversation, Kept, LISTED};
use std::collections::{BTreeMap, HashMap};
use weft_proto::{Cli, CliSession, EffortOptions};

use serde_json::{json, Value};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{
    Attachment, FileDiff, ItemBody, OptionStyle, PermissionOption, PlanStep, ToolKind, ToolStatus,
    Usage,
};

use super::rpc::{error_text, Incoming, Rpc};
use super::{
    diff, nonce, pictures, plan_steps, pretty, prose, start, with_files, AgentCmd, AgentEvent,
    Events, History, Launch, Origin, Outcome,
};

#[derive(Hash, PartialEq, Eq)]
struct Prose {
    thought: bool,
    message: Option<String>,
    parent: Option<String>,
}

struct Adapter {
    rpc: Rpc,
    events: Events,
    session: String,
    /// Whether the agent takes pictures inside a prompt.
    pictures: bool,
    /// Id of the `session/prompt` request in flight.
    prompting: Option<u64>,
    cancelling: bool,
    configuration: Option<Value>,
    active_model: Option<String>,
    open: HashMap<Prose, String>,
    structured: StructuredCalls,
    forms: HashMap<String, (Value, Form)>,
    last_message: Option<String>,
    context: super::context::Pending,
    cursor: Option<String>,
    checkpoints: super::history::Checkpoints,
    compactions: HashMap<(Option<String>, String), String>,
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
    if let Some(limit) = launch.compact_at {
        env.push((
            "AGY_CLI_AUTO_COMPACT_OVERRIDE".to_string(),
            limit.to_string(),
        ));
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
                    "session": { "compaction": {}, "cursors": {} },
                    "elicitation": if interactive { json!({"form": {}, "url": {}}) } else { Value::Null },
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
            let opened = fork(&mut rpc, &launch, &origin).await?;
            let id = opened["sessionId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing fork id"))?;
            (id.to_string(), opened)
        }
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
    let opened = session_options(&mut rpc, &session, opened);
    let mut active_model = None;
    configure(
        &mut rpc,
        &launch,
        &session,
        opened,
        &events,
        &mut active_model,
    )
    .await?;

    let mut adapter = Adapter {
        rpc,
        events,
        session,
        pictures: takes_pictures,
        prompting: None,
        cancelling: false,
        configuration: None,
        active_model,
        open: HashMap::new(),
        structured: StructuredCalls::default(),
        forms: HashMap::new(),
        last_message: None,
        context: Default::default(),
        cursor: None,
        checkpoints: Default::default(),
        compactions: HashMap::new(),
        pending: HashMap::new(),
        nonce: nonce(),
        items: 0,
    };
    let mut instructions = Some(launch.briefing());
    loop {
        tokio::select! {
            incoming = async { adapter.events.ready().await; adapter.rpc.next().await } => adapter.handle(incoming?).await?,
            cmd = cmds.recv() => match cmd {
                None => return Ok(()),
                Some(AgentCmd::Steer { id, .. }) => adapter.emit(AgentEvent::Steered {
                    id, result: super::SteerResult::Refused,
                }),
                Some(AgentCmd::Prompt { text, attachments, proposal }) => {
                    if let Some(updated) = adapter.configuration.take() {
                        configure(
                            &mut adapter.rpc, &launch, &adapter.session, updated,
                            &adapter.events, &mut adapter.active_model,
                        ).await?;
                    }
                    let shown = match adapter.pictures {
                        true => pictures(&attachments).await,
                        false => Vec::new(),
                    };
                    let is_shown = |file: &Attachment| shown.iter().any(|picture| picture.path == file.path);
                    // A native /plan may follow images but must be the first text
                    // block. Identify it before expanding any file markers.
                    let command = super::slash::parse(&text)
                        .is_some_and(|(name, _)| attachments.is_empty() || name == "plan");
                    let text = with_files(&text, &attachments, is_shown);
                    let mut prompt: Vec<Value> = shown
                        .iter()
                        .map(|picture| json!({ "type": "image", "mimeType": picture.mime, "data": picture.data }))
                        .collect();
                    if !command {
                        for brief in instructions.take().into_iter().chain(proposal) {
                            prompt.push(json!({ "type": "text", "text": brief }));
                        }
                    }
                    let text = if command { text.trim() } else { &text };
                    prompt.push(json!({ "type": "text", "text": text }));
                    let params = json!({ "sessionId": adapter.session, "prompt": prompt });
                    adapter.cancelling = false;
                    adapter.last_message = None;
                    adapter.context = Default::default();
                    adapter.cursor = None;
                    adapter.prompting = Some(adapter.rpc.request("session/prompt", params).await?);
                }
                Some(AgentCmd::StopTask { .. } | AgentCmd::Goal { .. }) => {}
                Some(AgentCmd::Interrupt(_)) if adapter.prompting.is_none() || adapter.cancelling => {}
                Some(AgentCmd::Interrupt(_)) => {
                    let params = json!({ "sessionId": adapter.session });
                    adapter.cancelling = true;
                    adapter.rpc.notify("session/cancel", params).await?;
                    for (_, request) in adapter.pending.drain() {
                        adapter.rpc.respond(request, cancelled()).await?;
                    }
                    for (_, (request, _)) in adapter.forms.drain() {
                        adapter.rpc.respond(request, json!({"action": "cancel"})).await?;
                    }
                }
                Some(AgentCmd::Permission { item_id, option_id }) => {
                    if let Some(request) = adapter.pending.remove(&item_id) {
                        let outcome = json!({ "outcome": { "outcome": "selected", "optionId": option_id } });
                        adapter.rpc.respond(request, outcome).await?;
                        adapter.emit(AgentEvent::chosen(&item_id, &option_id));
                    } else {
                        adapter.emit(AgentEvent::withdrawn(&item_id));
                    }
                }
                Some(AgentCmd::Answer { item_id, answers }) => {
                    if let Some((request, form)) = adapter.forms.get(&item_id) {
                        if let Some(result) = form.reply(&answers) {
                            adapter.rpc.respond(request.clone(), result).await?;
                            adapter.forms.remove(&item_id);
                            adapter.emit(AgentEvent::answered(&item_id, answers));
                        } else {
                            adapter.emit(AgentEvent::rejected(&item_id, input::INVALID));
                        }
                    } else {
                        adapter.emit(AgentEvent::withdrawn(&item_id));
                    }
                }
            }
        }
    }
}

fn cancelled() -> Value {
    json!({"outcome": {"outcome": "cancelled"}})
}

async fn checkpoint(id: &str, cache: &mut super::history::Checkpoints) -> Option<String> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    let path = dirs::home_dir()?
        .join(".gemini/antigravity-cli/conversations")
        .join(format!("{id}.db"));
    let mut state = std::mem::take(cache);
    let (state, digest) = tokio::task::spawn_blocking(move || {
        let digest = state.read(&path);
        (state, digest)
    })
    .await
    .ok()?;
    *cache = state;
    digest
}

fn prompt_outcome(result: Result<Value, Value>) -> Outcome {
    let response = match result {
        Ok(response) => response,
        Err(error) => return Outcome::Failed(error_text(&error)),
    };
    match response["stopReason"].as_str() {
        Some("end_turn") => Outcome::Completed,
        Some("cancelled") => Outcome::Interrupted,
        Some("max_tokens" | "max_turn_requests") => {
            Outcome::Limited("Antigravity reached its limit.".into())
        }
        Some("refusal") => Outcome::Blocked("Antigravity declined the request.".into()),
        _ => Outcome::Failed("Antigravity did not confirm completion.".into()),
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

impl Drop for Adapter {
    fn drop(&mut self) {
        self.interrupt_calls();
    }
}

impl Adapter {
    fn interrupt_calls(&mut self) {
        for (id, owner, body) in self.structured.interrupted() {
            self.place(format!("{}-{id}", self.nonce), body, owner.as_deref());
        }
    }

    async fn handle(&mut self, incoming: Incoming) -> anyhow::Result<()> {
        match incoming {
            Incoming::Response { id, result } => {
                if self.prompting == Some(id) {
                    self.context.finish(&self.events);
                    self.prompting = None;
                    self.cancelling = false;
                    for (_, id) in self.open.drain() {
                        let _ = self.events.send(AgentEvent::finished(id));
                    }
                    self.pending.clear();
                    self.forms.clear();
                    self.interrupt_calls();
                    let outcome = prompt_outcome(result);
                    let mark = self.cursor.take();
                    self.emit(AgentEvent::Mark(mark));
                    if let Some(checkpoint) = checkpoint(&self.session, &mut self.checkpoints).await
                    {
                        self.emit(AgentEvent::Checkpoint(checkpoint));
                    }
                    self.emit(AgentEvent::TurnEnd {
                        outcome,
                        continuing: Default::default(),
                    });
                }
            }
            Incoming::Request { id, method, params } => match method.as_str() {
                "session/request_permission" if self.cancelling || self.prompting.is_none() => {
                    self.rpc.respond(id, cancelled()).await?;
                }
                "elicitation/create"
                    if self.cancelling
                        || self.prompting.is_none()
                        || params["sessionId"]
                            .as_str()
                            .is_some_and(|session| session != self.session) =>
                {
                    self.rpc.respond(id, json!({"action": "cancel"})).await?;
                }
                "session/request_permission" => self.permission(id, &params),
                "elicitation/create" => {
                    let call = params["toolCallId"].as_str();
                    let inherited = call
                        .and_then(|id| self.structured.asking.get(id))
                        .cloned()
                        .flatten();
                    let owner = parent(&params).or(inherited.as_deref());
                    self.close_prose(owner);
                    let item = format!("{}-ask-{id}", self.nonce);
                    if let Some((form, mut body)) = Form::read(&params, &item, &self.events) {
                        if let Some((key, _)) =
                            call.and_then(|id| self.structured.asking.remove_entry(id))
                        {
                            self.structured
                                .published
                                .insert(key, ("ask_question", owner.map(str::to_owned)));
                            form.pair_choices(&mut body);
                        }
                        self.forms.insert(item.clone(), (id, form));
                        self.place(item, body, owner);
                    } else {
                        self.rpc.respond(id, input::decline()).await?;
                        self.emit(AgentEvent::InputError(input::UNSUPPORTED.into()));
                    }
                }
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
            let parent = parent(update);
            let key = (parent.map(str::to_owned), id.to_owned());
            let id = if let Some(id) = self.compactions.get(&key) {
                if status == ToolStatus::Running {
                    return;
                }
                id.clone()
            } else {
                self.close_prose(parent);
                let id = format!("compact-{}", weft_common::new_id());
                self.compactions.insert(key, id.clone());
                id
            };
            if parent.is_none() {
                self.context.finish(&self.events);
            }
            self.place(id, ItemBody::compaction(status), parent);
            return;
        }
        match update["sessionUpdate"].as_str().unwrap_or("") {
            "agent_message_chunk" | "agent_thought_chunk" => self.prose(update),
            "available_commands_update" => {
                let commands = super::slash::acp(&update["availableCommands"]);
                self.emit(AgentEvent::Commands(commands));
            }
            "config_option_update" => {
                let Some(next) = configuration_update(self.configuration.as_ref(), update) else {
                    return;
                };
                if let Some((_, model)) = configuration_model(update) {
                    self.emit(AgentEvent::Model(model.to_owned()));
                }
                self.emit(AgentEvent::Efforts(effort_options(&next)));
                self.configuration = Some(next);
            }
            "cursor_update" => {
                track_cursor(update, self.last_message.as_deref(), &mut self.cursor);
            }
            "tool_call" | "tool_call_update" | "plan" => {
                if update["sessionUpdate"] == "tool_call" {
                    if parent(update).is_none() {
                        self.context.finish(&self.events);
                    }
                    self.close_prose(parent(update));
                }
                match self.structured.live(update) {
                    Activity::Pending => {}
                    Activity::Patch => {
                        let id = self.tool_id(update);
                        let update = update.clone();
                        self.emit(AgentEvent::Update {
                            id,
                            apply: Box::new(move |body| update_tool(body, &update)),
                        });
                    }
                    Activity::Place(parent, body) => {
                        let body = *body;
                        let id = if matches!(body, ItemBody::Plan { .. }) {
                            format!(
                                "{}-plan-{}-{}",
                                self.nonce,
                                self.prompting.unwrap_or(0),
                                parent.as_deref().unwrap_or_default()
                            )
                        } else {
                            self.tool_id(update)
                        };
                        self.place(id, body, parent.as_deref());
                    }
                }
            }
            "usage_update" if self.prompting.is_some() && parent(update).is_none() => {
                let Some(used) = super::context::tokens(&update["used"]) else {
                    return;
                };
                self.emit(AgentEvent::Usage(Usage {
                    input: used.into(),
                    cached: 0,
                    output: 0,
                }));
                self.context.record(
                    &self.events,
                    weft_proto::ContextUsage {
                        used,
                        window: super::context::window(&update["size"]),
                        input_only: false,
                    },
                );
            }
            "session_info_update" => {
                if let Some(title) = update["title"].as_str() {
                    self.emit(AgentEvent::Title(title.to_string()));
                }
            }
            _ => {}
        }
    }

    /// Appends a chunk of agent text or thought, starting an item if needed.
    fn prose(&mut self, update: &Value) {
        let Some(text) = update["content"]["text"].as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let thought = update["sessionUpdate"] == "agent_thought_chunk";
        let message = update["messageId"].as_str();
        let parent = parent(update);
        let key = Prose {
            thought,
            message: message.map(str::to_owned),
            parent: parent.map(str::to_owned),
        };
        // Unidentified chunks form one contiguous block per parent.
        // A later anonymous answer must not jump ahead of an intervening thought.
        if message.is_none() && !self.open.contains_key(&key) {
            self.close_prose(parent);
        }
        let id = if let Some(id) = self.open.get(&key) {
            id.clone()
        } else {
            self.items += 1;
            let id = format!("{}-text-{}", self.nonce, self.items);
            if !thought && parent.is_none() {
                self.last_message = message.map(str::to_owned);
                self.cursor = None;
            }
            self.place(id.clone(), prose(thought), parent);
            if !thought && parent.is_none() {
                self.context.reply(&self.events, id.clone());
            }
            self.open.insert(key, id.clone());
            id
        };
        self.emit(AgentEvent::Append {
            id,
            text: text.to_owned(),
        });
    }

    fn place(&self, id: String, body: ItemBody, parent: Option<&str>) {
        let parent = parent.map(|key| format!("{}-{key}", self.nonce));
        self.emit(AgentEvent::placed(id, body, parent.as_deref()));
    }

    fn close_prose(&mut self, parent: Option<&str>) {
        self.open.retain(|key, id| {
            if key.parent.as_deref() != parent {
                return true;
            }
            let _ = self.events.send(AgentEvent::finished(id.clone()));
            false
        });
    }

    /// The agent asks the user to pick one of its options.
    fn permission(&mut self, request: Value, params: &Value) {
        self.close_prose(parent(&params["toolCall"]));
        let id = format!("{}-perm-{request}", self.nonce);
        let options: Vec<PermissionOption> = params["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|option| PermissionOption {
                grant: None,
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
        self.place(
            id,
            ItemBody::Permission {
                proposal: None,
                title: call["title"]
                    .as_str()
                    .unwrap_or("Permission needed")
                    .to_string(),
                detail: detail(&call["rawInput"]),
                options,
                chosen: None,
            },
            parent(call),
        );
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

async fn fork(rpc: &mut Rpc, launch: &Launch, origin: &Origin) -> anyhow::Result<Value> {
    let id = &origin.session;
    let mut params = json!({"sessionId": id, "cwd": launch.cwd, "mcpServers": []});
    if let Some(cursor) = &origin.at {
        params["cursorId"] = json!(cursor);
    }
    let opened = rpc.call("session/fork", params).await?;
    anyhow::ensure!(
        opened["sessionId"].as_str().is_some_and(|new| new != id),
        "agy did not make a copy"
    );
    Ok(opened)
}

pub async fn sessions(launch: &Launch, text: &str) -> anyhow::Result<(Vec<CliSession>, bool)> {
    let (mut rpc, _) = connect(launch, false).await?;
    let needle = text.to_lowercase();
    let mut sessions = Vec::new();
    let mut cursor = Value::Null;
    loop {
        let page = rpc.call("session/list", json!({"cursor": cursor})).await?;
        for entry in page["sessions"].as_array().into_iter().flatten() {
            let Some(id) = entry["sessionId"].as_str() else {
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
    // ACP may not expose a cursor. Capture an independent copy before
    // replay, even if the original and the project share a directory.
    let copy = fork(
        &mut rpc,
        launch,
        &Origin {
            session: id.to_owned(),
            at: None,
        },
    )
    .await?;
    let id = copy["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing Antigravity copy id"))?
        .to_owned();
    let before = checkpoint(&id, &mut Default::default()).await;
    let wanted = rpc
        .request(
            "session/load",
            json!({"sessionId": id, "cwd": launch.cwd, "mcpServers": []}),
        )
        .await?;
    let mut items: Vec<Kept> = Vec::new();
    let mut compactions = HashMap::new();
    let mut calls: HashMap<String, usize> = HashMap::new();
    let mut last_message = None;
    let mut cursor = None;
    let mut chunks = HashMap::new();
    let mut plans: HashMap<Option<usize>, usize> = HashMap::new();
    let mut structured = StructuredCalls::default();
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
                let mut parent = parent(update).and_then(|id| calls.get(id).copied());
                if let Some((id, status)) = compaction(update) {
                    let at = *compactions
                        .entry((parent, id.to_owned()))
                        .or_insert_with(|| {
                            let mut item =
                                Kept::new(0, ItemBody::compaction(ToolStatus::Failed), None);
                            item.parent = parent;
                            items.push(item);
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
                let kind = update["sessionUpdate"].as_str();
                let message = update["messageId"].as_str();
                let mut point = None;
                let boundary = message
                    .filter(|_| {
                        matches!(
                            kind,
                            Some(
                                "user_message_chunk"
                                    | "agent_message_chunk"
                                    | "agent_thought_chunk"
                            )
                        )
                    })
                    .map(|key| (key.to_owned(), kind.unwrap_or_default().to_owned(), parent));
                if let Some(key) = &boundary {
                    if let Some(&at) = chunks.get(key) {
                        if let Some(Kept {
                            body:
                                ItemBody::Agent { text: held, .. }
                                | ItemBody::Thought { text: held, .. }
                                | ItemBody::User { text: held, .. },
                            ..
                        }) = items.get_mut(at)
                        {
                            held.push_str(&text);
                            continue;
                        }
                    }
                }
                let body = match kind {
                    Some("user_message_chunk") => {
                        if parent.is_none() {
                            plans.clear();
                            interrupt_history_plans(&mut structured, &mut calls, &mut items);
                            point = cursor.take().map(|at| {
                                Some(Origin {
                                    session: id.to_owned(),
                                    at: Some(at),
                                })
                            });
                            last_message = None;
                        }
                        ItemBody::User {
                            text,
                            attachments: Vec::new(),
                            route: None,
                            references: None,
                            reply_to: None,
                            active: false,
                            stats: None,
                        }
                    }
                    Some("agent_message_chunk") => {
                        if parent.is_none() {
                            last_message = message.map(str::to_owned);
                            cursor = None;
                        }
                        ItemBody::Agent { text, done: true }
                    }
                    Some("agent_thought_chunk") => ItemBody::Thought { text, done: true },
                    Some("plan" | "tool_call" | "tool_call_update") => {
                        let key = update["toolCallId"].as_str();
                        match activity(update, &mut structured) {
                            Activity::Pending => continue,
                            Activity::Patch => {
                                if let Some(at) = key.and_then(|key| calls.get(key)) {
                                    update_tool(&mut items[*at].body, update);
                                }
                                continue;
                            }
                            Activity::Place(owner, body) => {
                                let body = *body;
                                parent = owner.as_ref().and_then(|id| calls.get(id).copied());
                                if matches!(body, ItemBody::Plan { .. }) {
                                    if let Some(&at) = plans.get(&parent) {
                                        items[at].body = body;
                                        continue;
                                    }
                                    plans.insert(parent, items.len());
                                } else if let Some(key) = key {
                                    calls.insert(key.to_owned(), items.len());
                                }
                                body
                            }
                        }
                    }
                    Some("cursor_update") => {
                        track_cursor(update, last_message.as_deref(), &mut cursor);
                        continue;
                    }
                    _ => continue,
                };
                if let Some(key) = boundary {
                    chunks.insert(key, items.len());
                }
                let mut item = Kept::new(0, body, point);
                item.parent = parent;
                items.push(item);
            }
            Incoming::Request { id, method, .. } => rpc.refuse(id, &method).await?,
            _ => {}
        }
    }
    interrupt_history_plans(&mut structured, &mut calls, &mut items);
    for item in &mut items {
        if let ItemBody::Thought { done, .. } = &mut item.body {
            *done = true;
        }
        if let ItemBody::Tool { status, .. } = &mut item.body {
            if *status == ToolStatus::Running {
                *status = ToolStatus::Done;
            }
        }
    }
    let after = checkpoint(&id, &mut Default::default()).await;
    let continuation = match (before, after) {
        (Some(before), Some(checkpoint)) => {
            anyhow::ensure!(
                before == checkpoint,
                "Antigravity history changed during import. Try again."
            );
            Continuation::Owned {
                session: id,
                mark: cursor,
                checkpoint,
            }
        }
        _ => {
            for item in &mut items {
                item.point = None;
            }
            Continuation::Transcript
        }
    };
    Ok(Conversation {
        items,
        continuation,
    })
}

fn model_option(snapshot: &Value) -> Option<&Value> {
    snapshot["configOptions"].as_array()?.iter().find(|option| {
        option["type"] == "select" && (option["category"] == "model" || option["id"] == "model")
    })
}

fn configuration_model(snapshot: &Value) -> Option<(&str, &str)> {
    let option = model_option(snapshot)?;
    Some((option["id"].as_str()?, option["currentValue"].as_str()?))
}

fn current_model(snapshot: &Value) -> Option<&str> {
    configuration_model(snapshot)
        .map(|(_, model)| model)
        .or_else(|| snapshot["models"]["currentModelId"].as_str())
}

fn effort_option(snapshot: &Value) -> Option<&Value> {
    snapshot["configOptions"].as_array()?.iter().find(|row| {
        row["type"] == "select"
            && row["id"].is_string()
            && (row["category"] == "thought_level"
                || matches!(row["id"].as_str(), Some("thought_level" | "thinking_level")))
    })
}

// Keep the latest model until the next prompt, even if a mode update
// withdraws the level selector. Levels only come from the newest update.
fn configuration_update(pending: Option<&Value>, update: &Value) -> Option<Value> {
    update["configOptions"].as_array()?;
    let mut next = update.clone();
    if configuration_model(update).is_none() {
        if let Some(model) = pending.and_then(model_option) {
            next["configOptions"]
                .as_array_mut()?
                .insert(0, model.clone());
        }
    }
    Some(next)
}

// ACP may announce selectors before answering new, resume or set_config_option.
// A selector in the reply wins. Never replay an earlier value after applying an override.
fn session_options(rpc: &mut Rpc, session: &str, reply: Value) -> Value {
    let mut pending = None;
    rpc.take_notifications(|method, params| {
        let update = &params["update"];
        if method != "session/update"
            || params["sessionId"] != session
            || update["sessionUpdate"] != "config_option_update"
        {
            return false;
        }
        if let Some(next) = configuration_update(pending.as_ref(), update) {
            pending = Some(next);
        }
        true
    });
    match pending {
        Some(early) => complete_options(reply, &early),
        None => reply,
    }
}

fn complete_options(mut reply: Value, early: &Value) -> Value {
    if !reply.is_object() {
        reply = json!({});
    }
    if current_model(&reply)
        .is_some_and(|model| current_model(early).is_some_and(|old| old != model))
    {
        return reply;
    }
    // A model-only answer may complement an effort notification. An
    // explicitly empty list or a mode-only answer withdraws the selector.
    let levels = if reply.get("configOptions").is_some() && model_option(&reply).is_none() {
        effort_option(&reply)
    } else {
        effort_option(&reply).or_else(|| effort_option(early))
    };
    let options = [model_option(&reply).or_else(|| model_option(early)), levels];
    reply["configOptions"] = Value::Array(options.into_iter().flatten().cloned().collect());
    reply
}

fn effort_options(snapshot: &Value) -> Option<EffortOptions> {
    let row = effort_option(snapshot)?;
    // ACP selectors can list values directly or in named groups.
    let offered = row["options"].as_array()?.iter().flat_map(|item| {
        item["options"]
            .as_array()
            .map_or_else(|| std::slice::from_ref(item), Vec::as_slice)
    });
    let levels: Vec<_> = Cli::Agy
        .efforts()
        .iter()
        .copied()
        .filter(|level| offered.clone().any(|o| o["value"] == level.name()))
        .collect();
    let current = levels
        .iter()
        .copied()
        .find(|level| row["currentValue"] == level.name());
    Some(EffortOptions { current, levels })
}

async fn configure(
    rpc: &mut Rpc,
    launch: &Launch,
    session: &str,
    mut snapshot: Value,
    events: &Events,
    active_model: &mut Option<String>,
) -> anyhow::Result<()> {
    let model = if snapshot["sessionUpdate"] == "config_option_update"
        && current_model(&snapshot).is_none()
    {
        // A level-only notification still applies to the last confirmed model.
        active_model.clone()
    } else {
        select_model(rpc, launch, session, &mut snapshot).await?
    };
    let result = select_effort(rpc, launch, session, &mut snapshot).await;
    // Applying a level can also select a different model family.
    if let Some(active) = current_model(&snapshot).or(model.as_deref()) {
        if launch
            .model
            .as_deref()
            .or(model.as_deref())
            .is_some_and(|chosen| chosen != active)
        {
            let _ = events.send(AgentEvent::Efforts(None));
            anyhow::bail!(
                "Antigravity changed models. Check the model and thinking level before retrying."
            );
        }
        *active_model = Some(active.to_owned());
        let _ = events.send(AgentEvent::Model(active.to_owned()));
    }
    // A rejected override must leave the new choices available for recovery.
    let _ = events.send(AgentEvent::Efforts(effort_options(&snapshot)));
    result
}

async fn select_effort(
    rpc: &mut Rpc,
    launch: &Launch,
    session: &str,
    snapshot: &mut Value,
) -> anyhow::Result<()> {
    if let Some(level) = launch.effort {
        let Some((row, offered)) = effort_option(snapshot)
            .zip(effort_options(snapshot))
            .filter(|(_, o)| o.levels.contains(&level))
        else {
            anyhow::bail!("Antigravity does not offer {} for this model. Reset the thinking level to the CLI default.", level.name());
        };
        if offered.current != Some(level) {
            let updated = rpc
                .call(
                    "session/set_config_option",
                    json!({
                        "sessionId": session, "configId": row["id"], "value": level.name()
                    }),
                )
                .await?;
            *snapshot = session_options(rpc, session, updated);
            anyhow::ensure!(
                effort_options(snapshot).and_then(|o| o.current) == Some(level),
                "Antigravity did not confirm the selected thinking level."
            );
        }
    }
    Ok(())
}

async fn select_model(
    rpc: &mut Rpc,
    launch: &Launch,
    session: &str,
    opened: &mut Value,
) -> anyhow::Result<Option<String>> {
    let config = configuration_model(opened);
    let current = current_model(opened);
    let Some(chosen) = &launch.model else {
        return Ok(current.map(str::to_owned));
    };
    if current != Some(chosen) {
        if let Some((id, _)) = config {
            let updated = rpc
                .call(
                    "session/set_config_option",
                    json!({
                        "sessionId":session, "configId":id, "value":chosen,
                    }),
                )
                .await?;
            let updated = session_options(rpc, session, updated);
            anyhow::ensure!(
                configuration_model(&updated) == Some((id, chosen.as_str())),
                "Antigravity did not confirm the selected model."
            );
            *opened = updated;
        } else if current.is_some() {
            let updated = rpc
                .call(
                    "session/set_model",
                    json!({"sessionId": session, "modelId": chosen}),
                )
                .await?;
            *opened = session_options(rpc, session, updated);
            // Legacy set_model can return an empty acknowledgement, but a
            // conflicting selector must fail before an effort RPC replaces it.
            anyhow::ensure!(
                current_model(opened).is_none_or(|active| active == chosen),
                "Antigravity did not confirm the selected model."
            );
        } else {
            // A custom gateway advertises only the requested model via
            // AGY_LLM_GATEWAY_MODELS. Account sessions have no such fallback.
            anyhow::ensure!(
                launch.provider.is_some() && !launch.native_auth,
                "Antigravity cannot select this model. Choose the CLI default or update agy."
            );
        }
    }
    Ok(Some(chosen.clone()))
}

fn parent(update: &Value) -> Option<&str> {
    update["parentToolCallId"]
        .as_str()
        .or_else(|| update["_meta"]["parentToolCallId"].as_str())
}

// A message id alone is not a checkpoint. Only fork at the exact position
// the agent identified and authorized for the last reply.
fn track_cursor(update: &Value, message: Option<&str>, cursor: &mut Option<String>) {
    let Some(id) = update["cursorId"].as_str() else {
        return;
    };
    if cursor.as_deref() == Some(id)
        && update.get("capabilities").is_some()
        && !update["capabilities"]["fork"].is_object()
    {
        *cursor = None;
    }
    let anchor = &update["anchor"];
    if update["capabilities"]["fork"].is_object()
        && anchor["position"] == "after"
        && anchor["type"] == "agent_message"
        && message.is_some_and(|m| anchor["messageId"] == m)
    {
        *cursor = Some(id.to_owned());
    }
}

fn skill(update: &Value, previous: Option<ToolKind>) -> Option<String> {
    let raw = &update["rawInput"];
    let name = update["kind"].as_str().unwrap_or(match previous {
        Some(ToolKind::Read) => "read",
        Some(ToolKind::Skill) => "skill",
        _ => "",
    });
    if name == "skill" {
        return raw["skill"]
            .as_str()
            .or_else(|| raw["name"].as_str())
            .map(str::to_owned);
    }
    if name != "read" {
        return None;
    }
    [
        &raw["Path"],
        &raw["path"],
        &raw["file_path"],
        &raw["AbsolutePath"],
    ]
    .iter()
    .filter_map(|v| v.as_str())
    .find_map(super::skill_file)
    .or_else(|| {
        update["locations"]
            .as_array()?
            .iter()
            .find_map(|loc| super::skill_file(loc["path"].as_str()?))
    })
}

// Structured calls can split the name, input and terminal status across
// notifications. Publish successful updates under the native plan identity
// for the turn and parent. Failures still belong to the individual call.
#[derive(Default)]
struct PlanCall {
    parent: Option<String>,
    steps: Option<Vec<PlanStep>>,
}

#[derive(Default)]
struct StructuredCalls {
    pending: BTreeMap<String, PlanCall>,
    // Only live transports receive elicitation requests. Native history
    // without a form retains the ordinary tool instead.
    asking: HashMap<String, Option<String>>,
    // A structured row replaces the original tool. Keep its identity for
    // amendments that can arrive even after the prompt reply.
    published: HashMap<String, (&'static str, Option<String>)>,
}

impl StructuredCalls {
    // A suppressed call that never produced its structured row still needs
    // an item for later amendments. Leave published IDs intact.
    fn interrupted(&mut self) -> impl Iterator<Item = (String, Option<String>, ItemBody)> + use<> {
        let plans = std::mem::take(&mut self.pending);
        let questions = std::mem::take(&mut self.asking);
        plans
            .into_iter()
            .map(|(id, plan)| (id, plan.parent, "update_steps"))
            .chain(
                questions
                    .into_iter()
                    .map(|(id, owner)| (id, owner, "ask_question")),
            )
            .map(|(id, owner, name)| {
                let body = super::step(ToolKind::Other, name, None, ToolStatus::Failed, Vec::new());
                (id, owner, body)
            })
    }

    fn live(&mut self, update: &Value) -> Activity {
        if let Some(id) = update["toolCallId"].as_str() {
            if update["sessionUpdate"] == "tool_call" {
                self.asking.remove(id);
                if update["name"] == "ask_question" && update["kind"] == "other" {
                    self.pending.remove(id);
                    self.published.remove(id);
                    self.asking.insert(id.to_owned(), None);
                }
            }
            if let Some(owner) = self.asking.get_mut(id) {
                if let Some(parent) = parent(update) {
                    *owner = Some(parent.to_owned());
                }
                let status = tool_status(update["status"].as_str());
                let diffs = tool_content(&update["content"]);
                if status == ToolStatus::Running && diffs.is_empty() {
                    return Activity::Pending;
                }
                let parent = self.asking.remove(id).flatten();
                return step_activity("ask_question", parent, status, diffs);
            }
        }
        activity(update, self)
    }
}

fn interrupt_history_plans(
    plans: &mut StructuredCalls,
    calls: &mut HashMap<String, usize>,
    items: &mut Vec<Kept>,
) {
    for (id, owner, body) in plans.interrupted() {
        let mut item = Kept::new(0, body, None);
        item.parent = owner.as_ref().and_then(|id| calls.get(id).copied());
        calls.insert(id, items.len());
        items.push(item);
    }
}

enum Activity {
    Pending,
    Patch,
    Place(Option<String>, Box<ItemBody>),
}

fn activity(update: &Value, plans: &mut StructuredCalls) -> Activity {
    let owner = parent(update).map(str::to_owned);
    if update["sessionUpdate"] == "plan" {
        let steps = plan_steps(&update["entries"], "content");
        return Activity::Place(owner, Box::new(ItemBody::Plan { steps }));
    }
    let start = update["sessionUpdate"] == "tool_call";
    if let Some(id) = update["toolCallId"].as_str() {
        if start {
            plans.pending.remove(id);
            plans.published.remove(id);
            if update["name"] == "update_steps"
                && matches!(update["kind"].as_str(), None | Some("other"))
            {
                plans.pending.insert(id.to_owned(), PlanCall::default());
            }
        }
        if let Some(plan) = plans.pending.get_mut(id) {
            if owner.is_some() {
                plan.parent = owner;
            }
            if let Some(entries) = update["rawInput"].get("steps") {
                plan.steps = step_list(entries);
            }
            let status = tool_status(update["status"].as_str());
            let diffs = tool_content(&update["content"]);
            if status == ToolStatus::Running && diffs.is_empty() {
                return Activity::Pending;
            }
            let (key, plan) = plans.pending.remove_entry(id).unwrap();
            if status == ToolStatus::Done && diffs.is_empty() {
                if let Some(steps) = plan.steps {
                    plans
                        .published
                        .insert(key, ("update_steps", plan.parent.clone()));
                    return Activity::Place(plan.parent, Box::new(ItemBody::Plan { steps }));
                }
            }
            return step_activity("update_steps", plan.parent, status, diffs);
        }
        if plans.published.contains_key(id) {
            let status = tool_status(update["status"].as_str().or(Some("completed")));
            let diffs = tool_content(&update["content"]);
            if status != ToolStatus::Failed && diffs.is_empty() {
                return Activity::Pending;
            }
            let (name, initial) = plans.published.remove(id).unwrap();
            return step_activity(name, owner.or(initial), status, diffs);
        }
    }
    if start {
        Activity::Place(owner, Box::new(tool(update)))
    } else {
        Activity::Patch
    }
}

fn step_activity(
    name: &str,
    parent: Option<String>,
    status: ToolStatus,
    diffs: Vec<FileDiff>,
) -> Activity {
    Activity::Place(
        parent,
        Box::new(super::step(ToolKind::Other, name, None, status, diffs)),
    )
}

fn step_list(entries: &Value) -> Option<Vec<PlanStep>> {
    let rows = entries.as_array()?;
    if rows.is_empty()
        || rows.len() > 12
        || rows.iter().any(|row| {
            !matches!(
                row["status"].as_str(),
                Some("pending" | "in_progress" | "done" | "completed")
            ) || row["title"].as_str().is_none_or(|s| s.trim().is_empty())
        })
    {
        return None;
    }
    Some(plan_steps(entries, "title"))
}

fn tool(update: &Value) -> ItemBody {
    let kind = update["kind"].as_str();
    let status = tool_status(update["status"].as_str());
    let diffs = tool_content(&update["content"]);
    if kind == Some("think") && status != ToolStatus::Failed && diffs.is_empty() {
        return ItemBody::Thought {
            text: update["title"].as_str().unwrap_or_default().to_string(),
            done: status == ToolStatus::Done,
        };
    }
    let name = update["name"].as_str().or(kind).unwrap_or_default();
    let mut body = super::step(tool_kind(kind), name, skill(update, None), status, diffs);
    subagent(&mut body, update);
    body
}

// The name, role and model may arrive separately. Never copy the prompt
// or free-form role instructions into the public tool label.
fn subagent(body: &mut ItemBody, update: &Value) {
    let ItemBody::Tool { agent, label, .. } = body else {
        return;
    };
    if agent.is_none() && update["name"] != "invoke_subagent" {
        return;
    }
    let info = agent.get_or_insert_default();
    let field = |key: &str| {
        update["rawInput"][key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    if let Some(role) = field("TypeName") {
        info.path = super::clip(role, 80);
        label.clone_from(&info.path);
    } else if info.path.is_empty() {
        "invoke_subagent".clone_into(label);
    }
    if let Some(model) = field("Model") {
        info.model = super::clip(model, 80);
    }
}

fn update_tool(body: &mut ItemBody, update: &Value) {
    if let ItemBody::Thought { text, done } = body {
        if let Some(title) = update["title"].as_str().filter(|s| !s.is_empty()) {
            title.clone_into(text);
        }
        let diffs = tool_content(&update["content"]);
        let status = update["status"]
            .as_str()
            .map(|s| tool_status(Some(s)))
            .unwrap_or(if *done {
                ToolStatus::Done
            } else {
                ToolStatus::Running
            });
        if !diffs.is_empty() || status == ToolStatus::Failed {
            *body = super::step(ToolKind::Other, "think", None, status, diffs);
        } else {
            *done = status == ToolStatus::Done;
        }
        return;
    }
    subagent(body, update);
    let ItemBody::Tool {
        tool,
        label,
        status,
        diffs,
        ..
    } = body
    else {
        return;
    };
    if let Some(name) = skill(update, Some(*tool)) {
        *tool = ToolKind::Skill;
        *label = super::clip(&name, 100);
    }
    if update["status"].is_string() {
        *status = tool_status(update["status"].as_str());
    }
    if update["content"].is_array() {
        let changes = tool_content(&update["content"]);
        if !changes.is_empty() {
            *diffs = changes;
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
        Some("failed" | "cancelled") => ToolStatus::Failed,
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

fn tool_content(content: &Value) -> Vec<FileDiff> {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "diff")
        .map(|part| {
            diff(
                part["path"].as_str().unwrap_or(""),
                part["oldText"].as_str().unwrap_or(""),
                part["newText"].as_str().unwrap_or(""),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use weft_proto::{Effort, StepStatus};

    #[test]
    fn native_tools_use_skill_and_agent_names_without_prompt_details() {
        for path in [
            "/sample/.agent/skills/check/SKILL.md",
            r"C:\sample\check\SKILL.md",
        ] {
            let item = tool(&json!({"name":"read_file","kind":"read","rawInput":{"Path":path}}));
            assert!(
                matches!(item, ItemBody::Tool { tool:ToolKind::Skill, label, .. } if label=="check")
            );
        }
        let item = tool(&json!({"name":"invoke_subagent","kind":"other",
            "rawInput":{"TypeName":"Explorer","Model":"small","Prompt":"hidden","Role":"hidden"}}));
        assert!(!serde_json::to_string(&item).unwrap().contains("hidden"));
        assert!(matches!(item, ItemBody::Tool { agent:Some(a), label, .. }
            if label=="Explorer" && a.path==label && a.model=="small"));
    }

    #[test]
    fn subagent_labels_survive_partial_updates() {
        let mut item = tool(&json!({"name":"invoke_subagent","kind":"other"}));
        assert!(
            matches!(&item, ItemBody::Tool { label, agent:Some(_), .. } if label == "invoke_subagent")
        );
        update_tool(
            &mut item,
            &json!({"rawInput":{"TypeName":"Explorer","Prompt":"hidden"}}),
        );
        update_tool(
            &mut item,
            &json!({"rawInput":{"Model":"small","Role":"hidden"}}),
        );
        update_tool(&mut item, &json!({"status":"completed"}));
        assert!(!serde_json::to_string(&item).unwrap().contains("hidden"));
        assert!(
            matches!(item, ItemBody::Tool { label, status: ToolStatus::Done, agent:Some(a), .. }
            if label == "Explorer" && a.path == label && a.model == "small")
        );
    }

    #[test]
    fn levels_follow_the_active_acp_model() {
        let custom = json!({"configOptions":[{"category":"thought_level", "id":"vendor_budget",
            "type":"select","currentValue":"high","options":[{"value":"high"}]}]});
        assert_eq!(effort_options(&custom).unwrap().current, Some(Effort::High));
        assert_eq!(effort_options(&json!({"configOptions":[]})), None);
        let options = json!([{"value":"low"},{"value":"other"},{"value":"high"},{"value":"high"}]);
        let grouped = json!([{"group":"Reasoning","options":options}]);
        for (id, choices) in [("thought_level", options), ("thinking_level", grouped)] {
            let snapshot = json!({"configOptions":[
                {"id":"model","type":"select","currentValue":"test"},
                {"id":id,"type":"select","currentValue":"high",
                 "options":choices}
            ]});
            assert_eq!(
                effort_options(&snapshot),
                Some(EffortOptions {
                    current: Some(Effort::High),
                    levels: vec![Effort::Low, Effort::High],
                })
            );
        }
    }

    #[test]
    fn effort_notifications_can_arrive_separately_from_model_changes() {
        let model = json!({"sessionUpdate":"config_option_update","configOptions":[
            {"id":"engine","category":"model","type":"select","currentValue":"test"}
        ]});
        let levels = json!({"sessionUpdate":"config_option_update","configOptions":[
            {"id":"thought_level","type":"select","currentValue":"low","options":[{"value":"low"}]}
        ]});
        let alone = configuration_update(None, &levels).unwrap();
        assert_eq!(effort_options(&alone).unwrap().current, Some(Effort::Low));
        assert!(configuration_model(&alone).is_none());
        let both = configuration_update(Some(&model), &levels).unwrap();
        assert_eq!(configuration_model(&both), Some(("engine", "test")));
        assert_eq!(effort_options(&both), effort_options(&alone));
        let reset = configuration_update(Some(&both), &model).unwrap();
        assert!(effort_options(&reset).is_none());
        for options in [json!([]), json!([{"id":"mode","type":"select"}])] {
            let reply = json!({"configOptions":options});
            let cleared = configuration_update(Some(&both), &reply).unwrap();
            assert!(effort_options(&cleared).is_none());
            assert_eq!(configuration_model(&cleared), Some(("engine", "test")));
            assert!(effort_options(&complete_options(reply, &both)).is_none());
        }
        assert_eq!(
            effort_options(&complete_options(json!({}), &both)),
            effort_options(&both)
        );
        let opened = complete_options(model.clone(), &alone);
        assert_eq!(effort_options(&opened), effort_options(&alone));
        assert_eq!(configuration_model(&opened), Some(("engine", "test")));
        let mut other = model;
        other["configOptions"][0]["currentValue"] = json!("other");
        assert!(effort_options(&complete_options(other, &both)).is_none());
        let confirmed = json!({"configOptions":[
            {"id":"thought_level","type":"select","currentValue":"high","options":[{"value":"high"}]}
        ]});
        assert_eq!(
            effort_options(&complete_options(confirmed, &both))
                .unwrap()
                .current,
            Some(Effort::High)
        );
    }

    fn placed(update: &Value, pending: &mut StructuredCalls) -> (Option<String>, ItemBody) {
        let Activity::Place(parent, body) = activity(update, pending) else {
            panic!("missing activity");
        };
        (parent, *body)
    }

    #[test]
    fn interrupted_steps_do_not_replace_confirmed_plans() {
        let mut pending = StructuredCalls::default();
        let start = json!({"sessionUpdate":"tool_call","toolCallId":"call","name":"update_steps",
            "parentToolCallId":"child","rawInput":{"steps":[{"title":"Check","status":"done"}]}});
        assert!(matches!(activity(&start, &mut pending), Activity::Pending));
        let mut calls = HashMap::from([("child".to_string(), 0)]);
        let mut items = vec![Kept::new(0, ItemBody::Plan { steps: vec![] }, None)];
        interrupt_history_plans(&mut pending, &mut calls, &mut items);
        interrupt_history_plans(&mut pending, &mut calls, &mut items);
        assert_eq!(items.len(), 2);
        assert_eq!(items[1].parent, Some(0));
        let late = json!({"sessionUpdate":"tool_call_update","toolCallId":"call",
            "content":[{"type":"diff","path":"note.md","oldText":"before","newText":"after"}]});
        assert!(matches!(activity(&late, &mut pending), Activity::Patch));
        update_tool(&mut items[calls["call"]].body, &late);
        assert!(matches!(&items[1].body,
            ItemBody::Tool { status: ToolStatus::Failed, diffs, .. } if diffs.len() == 1));
    }

    #[test]
    fn file_changes_stay_reviewable_when_calls_resemble_steps_or_thoughts() {
        let mut pending = StructuredCalls::default();
        let content =
            json!([{"type":"diff","path":"note.md","oldText":"before","newText":"after"}]);
        let end = json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"completed"});
        for kind in ["other", "think"] {
            let mut start = json!({"sessionUpdate":"tool_call","toolCallId":"a","name":"update_steps",
                "kind":kind,"status":"in_progress","rawInput":{"steps":[{"title":"Check","status":"done"}]}});
            start["content"] = content.clone();
            let (_, mut body) = placed(&start, &mut pending);
            assert!(matches!(activity(&end, &mut pending), Activity::Patch));
            update_tool(&mut body, &end);
            assert!(
                matches!(body, ItemBody::Tool { status: ToolStatus::Done, diffs, .. } if diffs.len() == 1)
            );
            start["content"] = json!([]);
            let late =
                json!({"toolCallId":"a","sessionUpdate":"tool_call_update","content":content});
            let mut body = match activity(&start, &mut pending) {
                Activity::Pending => placed(&late, &mut pending).1,
                Activity::Place(_, mut body) => {
                    update_tool(&mut body, &late);
                    *body
                }
                Activity::Patch => panic!("unexpected patch"),
            };
            update_tool(&mut body, &end);
            assert!(
                matches!(body, ItemBody::Tool { status: ToolStatus::Done, diffs, .. } if diffs.len() == 1)
            );
        }
    }

    #[test]
    fn steps_can_arrive_after_the_tool_name() {
        let mut pending = StructuredCalls::default();
        for id in ["first", "second"] {
            let start = json!({"sessionUpdate":"tool_call","toolCallId":id,
                "parentToolCallId":"child","name":"update_steps"});
            assert!(matches!(activity(&start, &mut pending), Activity::Pending));
            let end = json!({"sessionUpdate":"tool_call_update","toolCallId":id,"status":"completed",
                "rawInput":{"steps":[{"title":"Test","status":"done"}]}});
            assert!(matches!(placed(&end, &mut pending),
                (Some(parent), ItemBody::Plan { steps }) if parent == "child" && steps[0].text == "Test"));
            assert!(matches!(activity(&end, &mut pending), Activity::Pending));
        }
    }

    #[test]
    fn native_questions_preserve_late_edits_failures_and_calls_without_forms() {
        let mut calls = StructuredCalls::default();
        let start = json!({"sessionUpdate":"tool_call","toolCallId":"a","name":"ask_question",
            "kind":"other","parentToolCallId":"child","status":"in_progress"});
        let done =
            json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"completed"});
        assert!(matches!(calls.live(&start), Activity::Pending));
        assert!(matches!(calls.live(&done), Activity::Place(_, _)));
        assert!(matches!(calls.live(&start), Activity::Pending));
        let (id, owner, body) = calls.interrupted().next().unwrap();
        assert_eq!(id, "a");
        assert_eq!(owner.as_deref(), Some("child"));
        assert!(
            matches!(body, ItemBody::Tool { label, status: ToolStatus::Failed, .. } if label == "ask_question")
        );
        assert!(matches!(calls.live(&done), Activity::Patch));
        for late in [
            json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"failed"}),
            json!({"sessionUpdate":"tool_call_update","toolCallId":"a",
                "content":[{"type":"diff","path":"example.md","oldText":"a","newText":"b"}]}),
        ] {
            assert!(matches!(calls.live(&start), Activity::Pending));
            let (key, owner) = calls.asking.remove_entry("a").unwrap();
            calls.published.insert(key, ("ask_question", owner));
            assert!(matches!(calls.live(&done), Activity::Pending));
            assert!(calls.interrupted().next().is_none());
            let Activity::Place(parent, body) = calls.live(&late) else {
                panic!("missing late update")
            };
            assert_eq!(parent.as_deref(), Some("child"));
            assert!(matches!(*body, ItemBody::Tool { label, status, diffs, .. }
                if label == "ask_question" && (status == ToolStatus::Failed ||
                    status == ToolStatus::Done && diffs.len() == 1)));
            assert!(matches!(calls.live(&late), Activity::Patch));
        }
    }

    #[test]
    fn completed_plan_can_gain_a_reviewable_diff_after_the_prompt_reply() {
        let mut calls = StructuredCalls::default();
        let start = json!({"sessionUpdate":"tool_call","toolCallId":"a","name":"update_steps",
            "parentToolCallId":"child","status":"completed","rawInput":{"steps":[{"title":"Test","status":"done"}]}});
        let late = json!({"sessionUpdate":"tool_call_update","toolCallId":"a",
            "content":[{"type":"diff","path":"note.md","oldText":"before","newText":"after"}]});
        assert!(matches!(
            placed(&start, &mut calls).1,
            ItemBody::Plan { .. }
        ));
        assert!(calls.pending.is_empty());
        assert!(matches!(placed(&late, &mut calls),
            (Some(parent), ItemBody::Tool { status: ToolStatus::Done, diffs, .. })
                if parent == "child" && diffs.len() == 1));
        assert!(matches!(activity(&late, &mut calls), Activity::Patch));
        assert!(matches!(
            placed(&start, &mut calls).1,
            ItemBody::Plan { .. }
        ));
        let mut items = Vec::new();
        interrupt_history_plans(&mut calls, &mut HashMap::new(), &mut items);
        assert!(items.is_empty());
        assert!(matches!(
            placed(&late, &mut calls),
            (Some(_), ItemBody::Tool { .. })
        ));
        assert!(matches!(activity(&late, &mut calls), Activity::Patch));
    }

    #[test]
    fn thinking_plans_and_generic_tools_stay_distinct() {
        let mut pending = StructuredCalls::default();
        let mut thought = tool(&json!({"kind":"think","title":"Progress","status":"in_progress"}));
        update_tool(
            &mut thought,
            &json!({"status":"completed","title":"Reviewed"}),
        );
        assert!(matches!(thought, ItemBody::Thought { text, done: true } if text == "Reviewed"));
        let mut split = tool(&json!({"kind":"think","status":"in_progress"}));
        update_tool(&mut split, &json!({"status":"failed"}));
        let failed = tool(&json!({"kind":"think","status":"failed"}));
        for item in [split, failed] {
            assert!(matches!(
                item,
                ItemBody::Tool {
                    status: ToolStatus::Failed,
                    ..
                }
            ));
        }
        let start = json!({"sessionUpdate":"tool_call","toolCallId":"a","name":"update_steps","status":"in_progress",
            "rawInput":{"steps":[{"title":"Review","status":"done"},{"title":"Test","status":"in_progress"}]}});
        let end = json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"completed"});
        assert!(matches!(activity(&start, &mut pending), Activity::Pending));
        let other = json!({"sessionUpdate":"tool_call","toolCallId":"b","title":"Think","status":"completed"});
        assert!(matches!(
            placed(&other, &mut pending),
            (None, ItemBody::Tool { .. })
        ));
        assert!(matches!(placed(&end, &mut pending),
            (None, ItemBody::Plan { steps }) if steps[0].status == StepStatus::Done
            && steps[1].status == StepStatus::Active));
        assert!(matches!(activity(&start, &mut pending), Activity::Pending));
        let failed = json!({"sessionUpdate":"tool_call_update","toolCallId":"a","status":"failed"});
        assert!(matches!(
            placed(&failed, &mut pending),
            (
                None,
                ItemBody::Tool {
                    status: ToolStatus::Failed,
                    ..
                }
            )
        ));
        assert!(pending.pending.is_empty() && pending.published.is_empty());
    }
}
