//! Codex, driven through `codex app-server`: JSON-RPC over stdio with threads,
//! turns and items.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{
    Cli, CliSession, FileDiff, ItemBody, NoticeLevel, OptionStyle, PermissionOption, ToolKind,
    ToolStatus, Usage,
};

use super::local::{title_of, Conversation, Kept, LISTED};
use super::rpc::{error_text, Incoming, Rpc};
use super::{
    clip_output, first_line, is_picture, nonce, option, plan_steps, pretty, prose, questions,
    shown_path, start, with_files, AgentCmd, AgentEvent, Events, History, Launch, Origin, BRIEFING,
};

/// An approval Codex is waiting on: the request id and what each option
/// answers with.
struct Pending {
    request: Value,
    decisions: HashMap<String, Value>,
}

/// Questions Codex is waiting on: the request id and the id of each question.
struct Asked {
    request: Value,
    ids: Vec<String>,
}

struct Adapter {
    rpc: Rpc,
    events: Events,
    cwd: PathBuf,
    thread: String,
    turn: Option<String>,
    /// What every turn is started with, besides the prompt.
    effort: Option<&'static str>,
    /// The tokens the thread has written so far, and how many of them
    /// before the running turn.
    written: u64,
    written_before: u64,
    /// Id of the `turn/start` request in flight.
    starting: Option<u64>,
    /// One user prompt may span several native turns. Stop must await
    /// both the pause response and the end of any intervening turn.
    active: bool,
    pausing: Option<u64>,
    pause_error: Option<String>,
    stop_pending: bool,
    /// Codex may run many native turns for one explicit goal.
    goal: Option<String>,
    /// Reasoning items that have produced text and therefore an item.
    thoughts: HashSet<String>,
    children: HashMap<String, String>,
    activities: Activities,
    pending: HashMap<String, Pending>,
    asked: HashMap<String, Asked>,
    /// Makes the ids of permission and question items unique across
    /// restarts of the CLI.
    nonce: String,
}

pub(super) fn config_dir(launch: &Launch) -> PathBuf {
    launch
        .env_dir("CODEX_HOME")
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"))
}

/// Starts `codex app-server` and completes the handshake.
pub async fn connect(
    launch: &Launch,
    args: &[String],
    env: &[(String, String)],
) -> anyhow::Result<Rpc> {
    let mut all = vec!["app-server".to_string()];
    if launch.native_auth {
        all.extend(["-c".to_string(), r#"model_provider="openai""#.to_string()]);
    }
    all.extend_from_slice(args);
    let mut rpc = Rpc::new(start(launch, &all, env)?, false)?;
    rpc.call(
        "initialize",
        json!({ "clientInfo": { "name": "weft", "title": "Weft", "version": VERSION } }),
    )
    .await?;
    rpc.notify("initialized", Value::Null).await?;
    Ok(rpc)
}

/// The arguments and environment that point Codex at the provider.
pub fn provider_settings(launch: &Launch) -> (Vec<String>, Vec<(String, String)>) {
    let mut args = Vec::new();
    let mut env = Vec::new();
    if let Some(provider) = &launch.provider {
        for setting in [
            "model_provider=\"weft\"".to_string(),
            "model_providers.weft.name=\"Weft\"".to_string(),
            format!(
                "model_providers.weft.base_url={}",
                json!(format!("{}/v1", provider.root()))
            ),
            "model_providers.weft.env_key=\"WEFT_PROVIDER_KEY\"".to_string(),
            "model_providers.weft.wire_api=\"responses\"".to_string(),
        ] {
            args.extend(["-c".to_string(), setting]);
        }
        env.push(("WEFT_PROVIDER_KEY".to_string(), provider.api_key.clone()));
    }
    (args, env)
}

/// Adds what makes `thread/fork` copy the conversation up to `origin`.
pub fn copy_params(params: &mut Value, origin: &Origin) {
    params["threadId"] = json!(origin.session);
    if let Some(at) = &origin.at {
        params["lastTurnId"] = json!(at);
    }
}

/// The turn of a resumed thread that follows the turn `at`, if one does.
fn turn_after(opened: &Value, at: Option<&str>) -> anyhow::Result<Option<String>> {
    let Some(at) = at else { return Ok(None) };
    let turns = opened["thread"]["turns"].as_array();
    let mut ids = turns.into_iter().flatten().map(|turn| turn["id"].as_str());
    if !ids.any(|id| id == Some(at)) {
        anyhow::bail!("Codex no longer has the turn to go back to");
    }
    Ok(ids.next().flatten().map(str::to_string))
}

pub async fn run(
    launch: Launch,
    history: History,
    mut cmds: mpsc::UnboundedReceiver<AgentCmd>,
    events: Events,
) -> anyhow::Result<()> {
    let (args, env) = provider_settings(&launch);
    let mut rpc = connect(&launch, &args, &env).await?;

    let mut params = json!({
        "cwd": launch.cwd,
        "model": launch.model,
        "approvalPolicy": "never",
        "sandbox": "danger-full-access",
        "developerInstructions": BRIEFING,
    });
    let opened = match &history {
        History::Empty => rpc.call("thread/start", params).await?,
        History::Resume(id) => {
            params["threadId"] = json!(id);
            rpc.call("thread/resume", params).await?
        }
        History::Back(origin) => {
            params["threadId"] = json!(origin.session);
            let opened = rpc.call("thread/resume", params).await?;
            if let Some(after) = turn_after(&opened, origin.at.as_deref())? {
                let params = json!({ "threadId": origin.session, "beforeTurnId": after });
                rpc.call("thread/revert", params).await?;
            }
            opened
        }
        History::Copy(origin) => {
            copy_params(&mut params, origin);
            rpc.call("thread/fork", params).await?
        }
    };
    if let Some(model) = opened["model"].as_str() {
        let _ = events.send(AgentEvent::Model(model.to_string()));
    }
    let thread = opened["thread"]["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("codex did not return a thread id"))?
        .to_string();
    let _ = events.send(AgentEvent::CliSession(thread.clone()));

    let mut adapter = Adapter {
        rpc,
        events,
        cwd: launch.cwd.clone(),
        thread,
        turn: None,
        effort: launch.effort.map(|effort| effort.name()),
        written: 0,
        written_before: 0,
        starting: None,
        active: false,
        pausing: None,
        pause_error: None,
        stop_pending: false,
        goal: None,
        thoughts: HashSet::new(),
        children: HashMap::new(),
        activities: Activities::default(),
        pending: HashMap::new(),
        asked: HashMap::new(),
        nonce: nonce(),
    };
    loop {
        tokio::select! {
            incoming = adapter.rpc.next() => adapter.handle(incoming?).await?,
            cmd = cmds.recv() => match cmd {
                None => return Ok(()),
                Some(AgentCmd::Prompt { text, attachments }) => {
                    adapter.active = true;
                    adapter.reset_items();
                    adapter.stop_pending = false;
                    adapter.written_before = adapter.written;
                    if let Some(action) = goal_action(&text) {
                        if !attachments.is_empty() {
                            adapter.finish(Some("Send /goal without attachments.".into()));
                        } else if let Err(error) = adapter.goal_command(action).await {
                            adapter.finish(Some(error.to_string()));
                        }
                        continue;
                    }
                    if text.trim() == "/compact" && attachments.is_empty() {
                        let params = json!({ "threadId": adapter.thread });
                        adapter.starting = Some(adapter.rpc.request("thread/compact/start", params).await?);
                        continue;
                    }
                    // Codex reads a picture from where it lies.
                    let mut input: Vec<Value> = attachments
                        .iter()
                        .filter(|attachment| is_picture(attachment))
                        .map(|picture| json!({ "type": "localImage", "path": picture.path }))
                        .collect();
                    let text = with_files(&text, &attachments, is_picture);
                    input.push(json!({ "type": "text", "text": text }));
                    let mut params = json!({ "threadId": adapter.thread, "input": input });
                    if let Some(effort) = adapter.effort {
                        params["effort"] = json!(effort);
                    }
                    adapter.starting = Some(adapter.rpc.request("turn/start", params).await?);
                }
                Some(AgentCmd::Interrupt) => {
                    if !adapter.active || adapter.pausing.is_some() {
                        continue;
                    }
                    adapter.stop_pending = true;
                    if adapter.goal.is_some() {
                        // Process incoming native turns in wire order while the goal pauses.
                        let params = json!({"threadId": adapter.thread, "origin":"user","status":"paused"});
                        adapter.pausing = Some(adapter.rpc.request("thread/goal/set", params).await?);
                    }
                }
                Some(AgentCmd::Permission { item_id, option_id }) => {
                    adapter.answer(&item_id, &option_id).await?;
                }
                Some(AgentCmd::Answer { item_id, answers }) => {
                    adapter.reply(&item_id, answers).await?;
                }
            }
        }
        if adapter.stop_pending && adapter.pausing.is_none() {
            if let Some(turn) = &adapter.turn {
                let params = json!({ "threadId": adapter.thread, "turnId": turn });
                adapter.rpc.request("turn/interrupt", params).await?;
                adapter.stop_pending = false;
            }
        }
    }
}

fn goal_action(text: &str) -> Option<&str> {
    let rest = text.trim().strip_prefix("/goal")?;
    (rest.is_empty() || rest.starts_with(char::is_whitespace)).then(|| rest.trim())
}

impl Launch {
    /// Goal management can succeed without starting a native turn. Every
    /// completed Codex turn, including one run for a goal, supplies a mark.
    pub(crate) fn can_finish_without_turn(&self, text: &str) -> bool {
        self.cli == Cli::Codex && goal_action(text).is_some()
    }
}

impl Adapter {
    fn reset_items(&mut self) {
        self.nonce = nonce();
        self.children.clear();
        self.activities.0.clear();
        self.thoughts.clear();
    }

    fn finish(&mut self, error: Option<String>) {
        if !self.active {
            return;
        }
        self.active = false;
        self.stop_pending = false;
        self.turn = None;
        self.starting = None;
        self.pausing = None;
        self.goal = None;
        let error = error.or(self.pause_error.take());
        self.emit(AgentEvent::TurnEnd { error });
    }

    async fn goal_command(&mut self, action: &str) -> anyhow::Result<()> {
        let mut params = json!({"threadId": self.thread, "origin": "user"});
        let method = match action {
            "" | "status" => {
                params = json!({"threadId": self.thread});
                "thread/goal/get"
            }
            "clear" => "thread/goal/clear",
            objective => {
                match objective {
                    "pause" => params["status"] = json!("paused"),
                    "resume" => params["status"] = json!("active"),
                    _ => {
                        params["objective"] = json!(objective);
                        params["status"] = json!("active");
                    }
                }
                "thread/goal/set"
            }
        };
        let result = self.rpc.call(method, params).await?;
        self.goal = Some(format!("goal-{}", nonce()));
        self.report_goal(&result["goal"]);
        if method != "thread/goal/set" || result["goal"]["status"] != "active" {
            self.finish(None);
        }
        Ok(())
    }

    fn report_goal(&self, goal: &Value) {
        let Some(id) = &self.goal else { return };
        let text = match goal["objective"].as_str() {
            Some(objective) => format!(
                "Goal · {} · {} tokens · {}",
                goal["status"].as_str().unwrap_or_default(),
                goal["tokensUsed"].as_u64().unwrap_or_default(),
                objective
            ),
            None => "No goal set".to_string(),
        };
        self.emit(AgentEvent::Upsert {
            id: id.clone(),
            body: ItemBody::Notice {
                level: NoticeLevel::Info,
                text,
            },
        });
    }

    async fn handle(&mut self, incoming: Incoming) -> anyhow::Result<()> {
        match incoming {
            Incoming::Response { id, result } => {
                if self.pausing == Some(id) {
                    self.pausing = None;
                    let result =
                        result.map_err(|error| anyhow::anyhow!("{}", error_text(&error)))?;
                    let goal = &result["goal"];
                    anyhow::ensure!(goal["status"] != "active", "Codex did not pause the goal");
                    self.report_goal(goal);
                    self.goal = None;
                    if self.turn.is_none() {
                        self.finish(None);
                    }
                } else if self.starting == Some(id) {
                    self.starting = None;
                    match result {
                        Ok(result) => {
                            if let Some(turn) = result["turn"]["id"].as_str() {
                                self.turn = Some(turn.to_string());
                            }
                        }
                        Err(error) => self.finish(Some(error_text(&error))),
                    }
                }
            }
            Incoming::Request { id, method, params } => match method.as_str() {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    self.approval(id, &method, &params);
                }
                "item/tool/requestUserInput" => self.ask(id, &params),
                _ => self.rpc.refuse(id, &method).await?,
            },
            Incoming::Notification { method, params } => self.notification(&method, &params),
        }
        Ok(())
    }

    fn notification(&mut self, method: &str, params: &Value) {
        if let Some(thread) = params["threadId"].as_str().filter(|id| *id != self.thread) {
            if let Some(parent) = self.children.get(thread).cloned() {
                if matches!(
                    method,
                    "item/agentMessage/delta" | "item/commandExecution/outputDelta"
                ) {
                    if let (Some(id), Some(text)) =
                        (params["itemId"].as_str(), params["delta"].as_str())
                    {
                        self.append(&format!("{thread}:{id}"), text);
                    }
                } else if matches!(method, "item/started" | "item/completed") {
                    self.item(
                        &params["item"],
                        method == "item/completed",
                        Some((thread, &parent)),
                    );
                }
            }
            return;
        }
        let item_id = params["itemId"].as_str().unwrap_or("");
        let delta = params["delta"].as_str().unwrap_or("");
        match method {
            "thread/goal/updated" | "thread/goal/cleared" if self.goal.is_some() => {
                let goal = &params["goal"];
                self.report_goal(goal);
                if goal["status"] != "active" && self.pausing.is_none() {
                    self.goal = None;
                    if self.turn.is_none() {
                        self.finish(None);
                    }
                }
            }
            "turn/started" if self.active => {
                if let Some(id) = params["turn"]["id"].as_str() {
                    if self.goal.is_some() && self.turn.as_deref() != Some(id) {
                        // The mark of a previous turn in this goal no longer
                        // bounds the reply if Codex exits during this one.
                        self.emit(AgentEvent::Mark(None));
                        self.reset_items();
                    }
                    self.turn = Some(id.to_owned());
                }
            }
            "item/started" => self.item(&params["item"], false, None),
            "item/completed" => self.item(&params["item"], true, None),
            "item/agentMessage/delta" | "item/commandExecution/outputDelta" => {
                self.append(item_id, delta);
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if self.thoughts.insert(item_id.to_string()) {
                    self.emit(AgentEvent::Upsert {
                        id: self.item_id(item_id),
                        body: prose(true),
                    });
                }
                self.append(item_id, delta);
            }
            "item/reasoning/summaryPartAdded" => {
                if self.thoughts.contains(item_id) {
                    self.append(item_id, "\n\n");
                }
            }
            "turn/plan/updated" => {
                let steps = plan_steps(&params["plan"], "step");
                self.emit(AgentEvent::Upsert {
                    id: self.item_id(&format!("plan-{}", params["turnId"].as_str().unwrap_or(""))),
                    body: ItemBody::Plan { steps },
                });
            }
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                self.written = usage["total"]["outputTokens"].as_u64().unwrap_or(0);
                self.emit(AgentEvent::Usage(Usage {
                    input: usage["last"]["inputTokens"].as_u64().unwrap_or(0),
                    cached: usage["last"]["cachedInputTokens"].as_u64().unwrap_or(0),
                    output: self.written.saturating_sub(self.written_before),
                }));
            }
            "serverRequest/resolved" => {
                // Codex settled a request itself, for example on interrupt.
                let id = self.request_id(&params["requestId"]);
                if self.pending.remove(&id).is_some() {
                    self.emit(AgentEvent::chosen(&id, "cancelled"));
                }
                if self.asked.remove(&id).is_some() {
                    self.emit(AgentEvent::answered(&id, Vec::new()));
                }
            }
            "turn/completed" => {
                let turn = &params["turn"];
                if !self.active
                    || self.turn.is_none()
                    || self.turn.as_deref() != turn["id"].as_str()
                {
                    return;
                }
                let error = (turn["status"] == "failed").then(|| {
                    turn["error"]["message"]
                        .as_str()
                        .unwrap_or("the turn failed")
                        .to_string()
                });
                self.turn = None;
                self.starting = None;
                if let Some(id) = turn["id"].as_str() {
                    self.emit(AgentEvent::Mark(Some(id.to_string())));
                }
                if self.pausing.is_some() {
                    if error.is_some() {
                        self.pause_error = error;
                    }
                    return;
                }
                if self.goal.is_some() && turn["status"] == "completed" {
                    return;
                }
                self.finish(error);
            }
            _ => {}
        }
    }

    /// An item started or completed. Both carry the whole item, so both
    /// replace it.
    fn item(&mut self, item: &Value, done: bool, nested: Option<(&str, &str)>) {
        let Some(raw) = item["id"].as_str() else {
            return;
        };
        if item["type"] == "reasoning" {
            if nested.is_none() && done && self.thoughts.contains(raw) {
                self.emit(AgentEvent::finished(self.item_id(raw)));
            }
            return;
        }
        let mut id = match nested {
            Some((thread, _)) => self.item_id(&format!("{thread}:{raw}")),
            None => self.item_id(raw),
        };
        let body = if let Some((child, card)) = self.activities.record(item, &id) {
            id = card.id.clone();
            self.children.insert(child.to_string(), id.clone());
            card.body()
        } else if let Some(body) = item_body(item, &self.cwd, done) {
            if item["type"] == "collabAgentToolCall" {
                for child in item["receiverThreadIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    self.children
                        .entry(child.to_owned())
                        .or_insert_with(|| id.clone());
                }
            }
            body
        } else {
            return;
        };
        if let Some((_, parent)) = nested {
            if id != parent {
                self.emit(AgentEvent::Inside {
                    parent: parent.to_string(),
                    id,
                    body,
                });
            }
        } else {
            self.emit(AgentEvent::Upsert { id, body });
        }
    }

    /// Codex asks whether it may run a command or apply a patch.
    fn approval(&mut self, request: Value, method: &str, params: &Value) {
        let id = self.request_id(&request);
        let (title, detail) = if method.starts_with("item/commandExecution") {
            let command = command_text(params);
            (first_line(&command), command)
        } else {
            ("Apply file changes".to_string(), String::new())
        };
        let reason = params["reason"].as_str().unwrap_or("");
        let detail = [detail.as_str(), reason]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let offered = params["availableDecisions"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![json!("accept"), json!("acceptForSession"), json!("decline")]);
        let can_decline = offered.iter().any(|d| d == "decline");
        let mut options: Vec<PermissionOption> = Vec::new();
        let mut decisions = HashMap::new();
        for decision in offered {
            // A decision is a string, or an object keyed by its name.
            let name = match &decision {
                Value::String(name) => name.clone(),
                Value::Object(map) => map.keys().next().cloned().unwrap_or_default(),
                _ => continue,
            };
            let choice = option(match name.as_str() {
                "accept" => OptionStyle::Allow,
                "acceptForSession" | "acceptWithExecpolicyAmendment" => OptionStyle::AllowAlways,
                "decline" => OptionStyle::Deny,
                // Cancel also stops the turn; offer it only as the sole way to say no.
                "cancel" if !can_decline => OptionStyle::Deny,
                _ => continue,
            });
            // Codex may offer two decisions of one kind; the first one stands.
            if !decisions.contains_key(&choice.id) {
                decisions.insert(choice.id.clone(), decision);
                options.push(choice);
            }
        }
        self.pending
            .insert(id.clone(), Pending { request, decisions });
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Permission {
                title,
                detail,
                options,
                chosen: None,
            },
        });
    }

    async fn answer(&mut self, item_id: &str, option_id: &str) -> anyhow::Result<()> {
        let Some(mut pending) = self.pending.remove(item_id) else {
            return Ok(());
        };
        let decision = pending
            .decisions
            .remove(option_id)
            .unwrap_or_else(|| json!("decline"));
        self.emit(AgentEvent::chosen(item_id, option_id));
        self.rpc
            .respond(pending.request, json!({ "decision": decision }))
            .await
    }

    /// Codex asks the user something in the middle of a turn.
    fn ask(&mut self, request: Value, params: &Value) {
        let id = self.request_id(&request);
        let asked = params["questions"].as_array().into_iter().flatten();
        let ids = asked
            .map(|question| question["id"].as_str().unwrap_or("").to_string())
            .collect();
        self.asked.insert(id.clone(), Asked { request, ids });
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Question {
                questions: questions(params),
                answers: None,
            },
        });
    }

    /// Hands Codex the answers, keyed by question id. No answers at all
    /// tells it the user dismissed the questions.
    async fn reply(&mut self, item_id: &str, answers: Vec<String>) -> anyhow::Result<()> {
        let Some(asked) = self.asked.remove(item_id) else {
            return Ok(());
        };
        let by_id: serde_json::Map<String, Value> = asked
            .ids
            .into_iter()
            .zip(&answers)
            .map(|(id, answer)| (id, json!({ "answers": [answer] })))
            .collect();
        self.emit(AgentEvent::answered(item_id, answers));
        self.rpc
            .respond(asked.request, json!({ "answers": by_id }))
            .await
    }

    /// The item id for a request Codex made: an approval or a question.
    fn request_id(&self, request: &Value) -> String {
        format!("perm-{}-{request}", self.nonce)
    }

    fn item_id(&self, raw: &str) -> String {
        format!("{}:{raw}", self.nonce)
    }

    fn append(&self, id: &str, text: &str) {
        if !id.is_empty() && !text.is_empty() {
            self.emit(AgentEvent::Append {
                id: self.item_id(id),
                text: text.to_string(),
            });
        }
    }

    fn emit(&self, event: AgentEvent) {
        let _ = self.events.send(event);
    }
}

/// The kinds of thread a person or a program began; the rest are the
/// sub-agents of one.
const BEGUN: [&str; 5] = ["cli", "vscode", "exec", "appServer", "unknown"];
pub async fn threads(
    launch: &Launch,
    skip: &HashSet<String>,
    text: &str,
) -> anyhow::Result<(Vec<CliSession>, bool)> {
    let mut rpc = connect(launch, &[], &[]).await?;
    let mut sessions = Vec::new();
    let mut cursor = Value::Null;
    loop {
        // An empty list of providers is every provider.
        let params = json!({
            "searchTerm": (!text.is_empty()).then_some(text),
            "cursor": cursor,
            "limit": LISTED,
            "sortKey": "updated_at",
            "sourceKinds": BEGUN,
            "modelProviders": [],
        });
        let mut page = rpc.call("thread/list", params).await?;
        for thread in page["data"].as_array().into_iter().flatten() {
            let Some(id) = thread["id"].as_str().filter(|id| !skip.contains(*id)) else {
                continue;
            };
            let named = thread["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty());
            let title = title_of(named.or(thread["preview"].as_str()).unwrap_or(""));
            if title.is_empty() {
                continue;
            }
            if sessions.len() == LISTED {
                return Ok((sessions, true));
            }
            sessions.push(CliSession {
                cwd: thread["cwd"].as_str().unwrap_or_default().to_string(),
                id: id.to_string(),
                title,
                at: thread["updatedAt"].as_u64().unwrap_or(0) * 1000,
            });
        }
        let next = page["nextCursor"].take();
        if next.is_null() || next == cursor {
            return Ok((sessions, false));
        }
        cursor = next;
    }
}

/// The thread `id` as Codex kept it.
pub async fn thread(launch: &Launch, id: &str) -> anyhow::Result<Conversation> {
    let mut rpc = connect(launch, &[], &[]).await?;
    let params = json!({ "threadId": id, "includeTurns": true });
    let read = rpc.call("thread/read", params).await?;
    let mut items: Vec<Kept> = Vec::new();
    // The turn before the one being read: what a copy can be cut after.
    let mut end: Option<String> = None;
    for turn in read["thread"]["turns"].as_array().into_iter().flatten() {
        let mut activities = Activities::default();
        let mut cards = HashMap::<String, usize>::new();
        let at = turn["startedAt"].as_u64().unwrap_or(0) * 1000;
        for item in turn["items"].as_array().into_iter().flatten() {
            if let Some((_, card)) = activities.record(item, item["id"].as_str().unwrap_or("")) {
                let mut body = card.body();
                if let ItemBody::Tool { status, .. } = &mut body {
                    if *status == ToolStatus::Running {
                        *status = ToolStatus::Failed;
                    }
                }
                if let Some(&index) = cards.get(&card.id) {
                    items[index].body = body;
                } else {
                    cards.insert(card.id.clone(), items.len());
                    items.push(Kept::new(at, body, None));
                }
                continue;
            }
            let texts = |key: &str| -> Vec<&str> {
                let parts = item[key].as_array().into_iter().flatten();
                parts
                    .filter_map(|part| part.as_str().or(part["text"].as_str()))
                    .collect()
            };
            let (body, point) = match item["type"].as_str().unwrap_or("") {
                "userMessage" => {
                    let text = texts("content").join("\n").trim().to_string();
                    let point = end.clone().map(|turn| Origin {
                        session: id.to_string(),
                        at: Some(turn),
                    });
                    let attachments = Vec::new();
                    (
                        ItemBody::User {
                            text,
                            attachments,
                            stats: None,
                        },
                        Some(point),
                    )
                }
                "reasoning" => {
                    let summary = texts("summary");
                    let thought = if summary.is_empty() {
                        texts("content")
                    } else {
                        summary
                    };
                    let (text, done) = (thought.join("\n\n"), true);
                    (ItemBody::Thought { text, done }, None)
                }
                _ => match item_body(item, &launch.cwd, true) {
                    Some(body) => (body, None),
                    None => continue,
                },
            };
            let empty = matches!(
                &body,
                ItemBody::User { text, .. } | ItemBody::Agent { text, .. } | ItemBody::Thought { text, .. }
                    if text.trim().is_empty()
            );
            if !empty {
                items.push(Kept::new(at, body, point));
            }
        }
        end = turn["id"].as_str().map(str::to_string);
    }
    let cwd = PathBuf::from(read["thread"]["cwd"].as_str().unwrap_or_default());
    Ok(Conversation { cwd, items, end })
}

/// Activity events have their own item ids. The agent thread identifies
/// the card across start, interaction and completion, even without a spawn.
#[derive(Default)]
struct Activities(HashMap<String, Activity>);

struct Activity {
    id: String,
    path: String,
    model: String,
    kind: String,
}

impl Activities {
    fn record<'a>(&mut self, item: &'a Value, id: &str) -> Option<(&'a str, &Activity)> {
        if item["type"] != "subAgentActivity" {
            return None;
        }
        let child = item["agentThreadId"].as_str().filter(|id| !id.is_empty())?;
        let kind = item["kind"].as_str()?;
        let card = self.0.entry(child.to_owned()).or_insert_with(|| Activity {
            id: format!("activity-{id}"),
            path: item["agentPath"].as_str().unwrap_or(child).to_string(),
            model: String::new(),
            kind: String::new(),
        });
        if kind == "started" && !item["model"].is_null() {
            card.model = ["model", "reasoningEffort"]
                .iter()
                .filter_map(|key| item[*key].as_str())
                .collect::<Vec<_>>()
                .join(" · ");
        }
        if !matches!(card.kind.as_str(), "interrupted" | "completed") {
            card.kind = kind.to_owned();
        }
        Some((child, card))
    }
}

impl Activity {
    fn body(&self) -> ItemBody {
        ItemBody::Tool {
            tool: ToolKind::Other,
            agent_path: Some(self.path.clone()),
            title: self.path.clone(),
            detail: self.model.clone(),
            output: self.kind.clone(),
            status: match self.kind.as_str() {
                "completed" => ToolStatus::Done,
                "interrupted" => ToolStatus::Failed,
                _ => ToolStatus::Running,
            },
            diffs: Vec::new(),
        }
    }
}

/// What a thread item other than a thought or a message of the user is
/// shown as, `done` telling whether it is complete.
pub(super) fn item_body(item: &Value, cwd: &Path, done: bool) -> Option<ItemBody> {
    let status = match item["status"].as_str() {
        Some("inProgress") | None if !done => ToolStatus::Running,
        Some("failed" | "declined") => ToolStatus::Failed,
        _ => ToolStatus::Done,
    };
    let tool = |tool, title: String, detail: String, output: String, diffs| ItemBody::Tool {
        tool,
        agent_path: None,
        title,
        detail,
        output: clip_output(&output),
        status,
        diffs,
    };
    Some(match item["type"].as_str().unwrap_or("") {
        "contextCompaction" => ItemBody::compaction(status),
        "agentMessage" | "plan" => ItemBody::Agent {
            text: item["text"].as_str().unwrap_or("").to_string(),
            done,
        },
        "commandExecution" => {
            let command = command_text(item);
            tool(
                ToolKind::Execute,
                first_line(&command),
                command,
                item["aggregatedOutput"].as_str().unwrap_or("").to_string(),
                Vec::new(),
            )
        }
        "fileChange" => {
            let diffs: Vec<FileDiff> = item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|change| FileDiff {
                    path: shown_path(change["path"].as_str().unwrap_or(""), cwd),
                    patch: change["diff"].as_str().unwrap_or("").to_string(),
                })
                .collect();
            let title = diffs
                .iter()
                .map(|d| d.path.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            tool(ToolKind::Edit, title, String::new(), String::new(), diffs)
        }
        "collabAgentToolCall" => tool(
            ToolKind::Other,
            item["tool"].as_str().unwrap_or("agent").to_string(),
            item["prompt"].as_str().unwrap_or_default().to_string(),
            pretty(&item["agentsStates"]),
            Vec::new(),
        ),
        "dynamicToolCall" => tool(
            ToolKind::Other,
            item["tool"].as_str().unwrap_or("tool").to_string(),
            pretty(&item["arguments"]),
            pretty(&item["contentItems"]),
            Vec::new(),
        ),
        "mcpToolCall" => {
            let output = match (&item["result"], &item["error"]) {
                (result, _) if !result.is_null() => pretty(result),
                (_, error) if !error.is_null() => pretty(error),
                _ => String::new(),
            };
            tool(
                ToolKind::Other,
                format!(
                    "{}.{}",
                    item["server"].as_str().unwrap_or(""),
                    item["tool"].as_str().unwrap_or("")
                ),
                pretty(&item["arguments"]),
                output,
                Vec::new(),
            )
        }
        "webSearch" => tool(
            ToolKind::Fetch,
            item["query"].as_str().unwrap_or("").to_string(),
            String::new(),
            String::new(),
            Vec::new(),
        ),
        _ => return None,
    })
}

/// The command as the user would type it, without the `bash -lc` wrapper.
fn command_text(value: &Value) -> String {
    match value["commandActions"].as_array().map(Vec::as_slice) {
        Some([only]) if only["command"].is_string() => {
            only["command"].as_str().unwrap_or("").to_string()
        }
        _ => value["command"].as_str().unwrap_or("").to_string(),
    }
}
