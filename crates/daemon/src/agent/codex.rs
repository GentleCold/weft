//! Codex, driven through `codex app-server`: JSON-RPC over stdio with threads,
//! turns and items.

mod activity;
mod children;
mod commands;
mod requests;

use activity::{Activities, Activity};
use children::Child;

use std::collections::{HashMap, HashSet, VecDeque};

use requests::{Asked, Pending, Steering};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{
    Attachment, Cli, CliSession, FileDiff, ItemBody, NoticeLevel, ToolKind, ToolStatus, Usage,
};

use super::local::{title_of, Continuation, Conversation, Kept, LISTED};
use super::rpc::{error_text, Incoming, Rpc};
use super::{
    clip_output, first_line, is_picture, nonce, plan_steps, pretty, prose, questions, shown_path,
    start, with_files, AgentCmd, AgentEvent, Events, History, Interrupt, Launch, Origin, Outcome,
    SteerResult,
};

struct Adapter {
    rpc: Rpc,
    events: Events,
    cwd: PathBuf,
    thread: String,
    turn: Option<String>,
    /// What every turn is started with, besides the prompt.
    effort: Option<String>,
    model: Option<String>,
    planning: bool,
    review: bool,
    /// The tokens the thread has written so far, and how many of them
    /// before the running turn.
    written: Option<u64>,
    written_before: Option<u64>,
    context: super::context::Pending,
    /// Id of the `turn/start` request in flight.
    starting: Option<(u64, StartKind)>,
    /// One user prompt may span several native turns. Stop must await
    /// both the pause response and the end of any intervening turn.
    active: bool,
    pausing: Option<Pause>,
    outcome: Option<Outcome>,
    interrupt: Option<Interrupt>,
    /// Stop stays in force if the interrupted turn creates an autonomous goal.
    interrupted_turn: Option<(u64, String)>,
    /// Codex may run many native turns for one explicit goal.
    goal: Option<Goal>,
    thoughts: HashMap<String, Thought>,
    replies: HashMap<String, Reply>,
    children: HashMap<String, Child>,
    stopping: HashSet<u64>,
    activities: Activities,
    name_requests: HashMap<u64, String>,
    unnamed: Vec<String>,
    pending: HashMap<String, Pending>,
    asked: HashMap<String, Asked>,
    steering: HashMap<u64, Steering>,
    /// Read-only command requests are completed on the main event loop so a
    /// Stop remains responsive while the app-server answers.
    reads: HashMap<u64, ReadCommand>,
    // RPC id, Weft message id and the native turn that must acknowledge it.
    guide: Option<(u64, String, String)>,
    // Native completion and its final steer receipt can cross on the RPC
    // stream. Hold only this boundary, never the streaming items.
    boundary: Option<(tokio::time::Instant, Box<AgentEvent>)>,
    early: VecDeque<(String, Value)>,
    connection: String,
    /// Scope item ids to a user turn. Requests belong to the whole connection.
    nonce: String,
}

enum Thought {
    Streaming,
    Finished,
}

// A tool-only step can start and finish an empty message. Wait for prose
// before placing a row, preserving indentation across the first deltas.
enum Reply {
    Waiting(String),
    Streaming,
}

impl Reply {
    fn item(
        replies: &mut HashMap<String, Self>,
        id: String,
        text: String,
        done: bool,
        parent: Option<&str>,
    ) -> Option<AgentEvent> {
        if done {
            let previous = replies.remove(&id);
            // A blank completion must not erase text already delivered.
            if text.trim().is_empty() {
                return matches!(previous, Some(Self::Streaming)).then(|| AgentEvent::finished(id));
            }
        } else if text.trim().is_empty() {
            replies.entry(id).or_insert(Self::Waiting(text));
            return None;
        } else {
            replies.insert(id.clone(), Self::Streaming);
        }
        Some(AgentEvent::placed(
            id,
            ItemBody::Agent { text, done },
            parent,
        ))
    }

    fn delta(&mut self, id: String, text: &str, parent: Option<&str>) -> Option<AgentEvent> {
        if text.is_empty() {
            return None;
        }
        match self {
            Self::Waiting(prefix) => {
                prefix.push_str(text);
                if text.trim().is_empty() {
                    return None;
                }
                let text = std::mem::take(prefix);
                *self = Self::Streaming;
                Some(AgentEvent::placed(
                    id,
                    ItemBody::Agent { text, done: false },
                    parent,
                ))
            }
            Self::Streaming => Some(AgentEvent::Append {
                id,
                text: text.to_owned(),
            }),
        }
    }
}

pub enum Control {
    Status,
    Resume,
    Pause,
    Clear,
}

pub(super) enum ReadCommand {
    Status,
    Hooks,
    Permissions,
    Terminals,
    GoalPrompt,
    GoalControl(String),
}

#[derive(Clone, Copy)]
pub(super) enum StartKind {
    Turn,
    Plan,
    Compact,
    Review,
}

impl ReadCommand {
    fn belongs_to_prompt(&self) -> bool {
        !matches!(self, Self::GoalControl(_))
    }
}

struct Pause {
    request: u64,
    /// The user's command, absent for the Stop button.
    item: Option<String>,
}

struct Goal {
    item: String,
    created: Option<i64>,
    updated: Option<i64>,
    last_turn: Option<String>,
    /// Answers submitted between native turns of this goal only.
    replies: Vec<(String, Vec<String>)>,
}

impl Goal {
    fn new(goal: &Value) -> Self {
        Self {
            item: format!("goal-{}", nonce()),
            created: goal["createdAt"].as_i64(),
            updated: goal["updatedAt"].as_i64(),
            last_turn: None,
            replies: Vec::new(),
        }
    }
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
    initialize(start(launch, &all, env)?).await
}

pub(super) async fn initialize(child: tokio::process::Child) -> anyhow::Result<Rpc> {
    let mut rpc = Rpc::new(child, false)?;
    rpc.call(
        "initialize",
        json!({ "clientInfo": { "name": "weft", "title": "Weft", "version": VERSION },
            "capabilities": { "experimentalApi": true, "requiredHumanApproval": true } }),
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

// Only lower a supported total-context trigger. Respect project settings
// and leave the actual model window and prefix accounting alone.
async fn compact_earlier(rpc: &mut Rpc, cwd: &Path, limit: u32) -> bool {
    let read = rpc.call("config/read", json!({ "cwd": cwd }));
    let Ok(Ok(reply)) = tokio::time::timeout(std::time::Duration::from_secs(2), read).await else {
        return false;
    };
    let config = &reply["config"];
    let Some(native) = config.get("model_auto_compact_token_limit") else {
        return false;
    };
    let window = &config["model_context_window"];
    let scope = &config["model_auto_compact_token_limit_scope"];
    (scope.is_null() || scope == "total")
        && (native.is_null() || native.as_u64().is_some_and(|n| n > limit.into()))
        && (window.is_null() || window.as_u64().is_some_and(|n| n > limit.into()))
}

pub async fn run(
    launch: Launch,
    history: History,
    note: Option<&str>,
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
        "developerInstructions": format!("{}{}", launch.briefing(), note.unwrap_or_default()),
    });
    if let Some(effort) = launch.effort {
        params["config"] = json!({"model_reasoning_effort": effort.name()});
    }
    if let Some(limit) = launch.compact_at {
        if compact_earlier(&mut rpc, &launch.cwd, limit).await {
            params["config"]["model_auto_compact_token_limit"] = json!(limit);
        }
    }
    let opened = match &history {
        History::Empty => rpc.call("thread/start", params).await?,
        History::Resume(id) => {
            params["threadId"] = json!(id);
            rpc.call("thread/resume", params).await?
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
        effort: launch
            .effort
            .map(|effort| effort.name().to_owned())
            .or_else(|| opened["reasoningEffort"].as_str().map(str::to_owned)),
        model: opened["model"].as_str().map(str::to_owned).or(launch.model),
        planning: false,
        review: false,
        written: matches!(history, History::Empty).then_some(0),
        written_before: None,
        context: Default::default(),
        starting: None,
        active: false,
        pausing: None,
        outcome: None,
        interrupt: None,
        interrupted_turn: None,
        goal: None,
        thoughts: HashMap::new(),
        replies: HashMap::new(),
        children: HashMap::new(),
        stopping: HashSet::new(),
        activities: Activities::default(),
        name_requests: HashMap::new(),
        unnamed: Vec::new(),
        pending: HashMap::new(),
        asked: HashMap::new(),
        steering: HashMap::new(),
        reads: HashMap::new(),
        guide: None,
        boundary: None,
        early: VecDeque::new(),
        connection: weft_common::new_id(),
        nonce: nonce(),
    };
    loop {
        let deadline = adapter.boundary.as_ref().map(|b| b.0);
        tokio::select! {
            _ = async { tokio::time::sleep_until(deadline.unwrap()).await }, if deadline.is_some() => {
                if let Some((_, id, _)) = adapter.guide.take() {
                    adapter.emit(AgentEvent::Steered {id, result: SteerResult::Unconfirmed});
                }
            }
            incoming = async { adapter.events.ready().await; adapter.rpc.next().await } => adapter.handle(incoming?).await?,
            cmd = cmds.recv() => match cmd {
                None => return Ok(()),
                Some(AgentCmd::Prompt { text, attachments, proposal }) => {
                    adapter.active = true;
                    adapter.reset_items();
                    adapter.interrupt = None;
                    adapter.written_before = adapter.written;
                    if let Err(error) = adapter.prompt(&text, &attachments, proposal).await {
                        adapter.finish(Some(error.to_string()));
                    }
                }
                Some(AgentCmd::Steer { id, text, attachments }) => {
                    adapter.guide(id, text, attachments).await?;
                }
                Some(AgentCmd::StopTask { item_id, task }) => adapter.stop_child(&item_id, &task).await?,
                Some(AgentCmd::Goal { id, action }) => {
                    adapter.control(id, action).await?;
                }
                Some(AgentCmd::Interrupt(intent)) => {
                    if !adapter.active || matches!(adapter.interrupt, Some(Interrupt::Stop)) {
                        continue;
                    }
                    adapter.interrupt = Some(intent);
                }
                Some(AgentCmd::Permission { item_id, option_id }) => {
                    adapter.answer(&item_id, &option_id).await?;
                }
                Some(AgentCmd::Answer { item_id, answers }) => {
                    adapter.reply(&item_id, answers).await?;
                }
            }
        }
        if adapter.guide.is_none() {
            if let Some((_, event)) = adapter.boundary.take() {
                adapter.emit(*event);
            }
        }
        if adapter.interrupt.is_some() && adapter.pausing.is_none() {
            if adapter.turn.is_none()
                && adapter.starting.is_none()
                && adapter.reads.values().any(ReadCommand::belongs_to_prompt)
            {
                adapter.outcome = Some(Outcome::Interrupted);
                adapter.finish(None);
            } else if adapter.goal.is_some() {
                // A turn can create a goal after turn/interrupt was sent.
                // Process new native turns in wire order while it pauses.
                adapter.pause(None, false).await?;
            } else if let Some(turn) = adapter.turn.as_ref().filter(|id| {
                adapter
                    .interrupted_turn
                    .as_ref()
                    .is_none_or(|(_, sent)| *id != sent)
            }) {
                let params = json!({ "threadId": adapter.thread, "turnId": turn });
                let request = adapter.rpc.request("turn/interrupt", params).await?;
                adapter.stopping.insert(request);
                adapter.interrupted_turn = Some((request, turn.clone()));
            }
        }
    }
}

fn goal_action(text: &str) -> Option<&str> {
    let (name, args) = super::slash::parse(text)?;
    (name == "goal").then_some(args)
}

pub(super) fn starts_goal(text: &str) -> bool {
    goal_action(text).is_some_and(|action| !matches!(action, "" | "status" | "pause" | "clear"))
}

pub(crate) fn live_control(cli: Cli, text: &str) -> Option<Control> {
    if cli != Cli::Codex {
        return None;
    }
    match goal_action(text)? {
        "" | "status" => Some(Control::Status),
        "pause" => Some(Control::Pause),
        "resume" => Some(Control::Resume),
        "clear" => Some(Control::Clear),
        _ => None,
    }
}

pub(crate) fn expects_output(cli: Cli, text: &str) -> bool {
    cli == Cli::Codex
        && !super::slash::parse(text).is_some_and(|(name, _)| commands::separate_command(name))
}

impl Launch {
    /// Goal management can succeed without starting a native turn. Every
    /// completed Codex turn, including one run for a goal, supplies a mark.
    pub(crate) fn can_finish_without_turn(&self, text: &str) -> bool {
        self.cli == Cli::Codex
            && matches!(
                super::slash::parse(text),
                Some(("goal" | "ps" | "status" | "hooks" | "permissions", _))
            )
    }
}

fn user_input(text: &str, attachments: &[Attachment]) -> Vec<Value> {
    let mut input: Vec<Value> = attachments
        .iter()
        .filter(|a| is_picture(a))
        .map(|a| json!({ "type": "localImage", "path": a.path }))
        .collect();
    let text = with_files(text, attachments, is_picture);
    input.push(json!({ "type": "text", "text": text }));
    input
}

impl Adapter {
    async fn guide(
        &mut self,
        id: String,
        text: String,
        attachments: Vec<Attachment>,
    ) -> anyhow::Result<()> {
        let Some(turn) = self.turn.as_ref().filter(|_| {
            self.active
                && self.interrupt.is_none()
                && self.pausing.is_none()
                && self.guide.is_none()
        }) else {
            self.emit(AgentEvent::Steered {
                id,
                result: SteerResult::Refused,
            });
            return Ok(());
        };
        let request = self
            .rpc
            .request(
                "turn/steer",
                json!({
                    "threadId": self.thread, "expectedTurnId": turn, "clientUserMessageId": id,
                    "input": user_input(&text, &attachments),
                }),
            )
            .await?;
        self.guide = Some((request, id, turn.clone()));
        Ok(())
    }

    fn reset_items(&mut self) {
        self.nonce = nonce();
        self.review = false;
        self.early.retain(|(_, params)| {
            params["threadId"]
                .as_str()
                .is_some_and(|id| self.children.get(id).is_some_and(Child::active))
        });
        self.thoughts.clear();
        self.activities.0.retain(|_, card| !card.finished());
        // The app-server connection outlives a prompt. Keep the finished
        // turn ids so a delayed async question cannot reopen a child.
        for (thread, child) in &mut self.children {
            if !child.active() && !self.activities.0.contains_key(thread) {
                child.parent = None;
            }
        }
    }

    fn end_goal(&mut self) -> Option<Goal> {
        let mut goal = self.goal.take()?;
        for (id, answers) in goal.replies.drain(..) {
            self.emit(AgentEvent::FollowUp { id, answers });
        }
        Some(goal)
    }

    fn finish(&mut self, error: Option<String>) {
        if !self.active {
            return;
        }
        self.active = false;
        for thread in self.activities.0.keys() {
            if !self.live_child(thread) {
                self.refresh_child(thread);
            }
        }
        self.interrupt = None;
        self.interrupted_turn = None;
        self.turn = None;
        self.starting = None;
        self.pausing = None;
        self.review = false;
        self.reads
            .retain(|_, command| matches!(command, ReadCommand::GoalControl(_)));
        self.end_goal();
        let continuing: HashSet<_> = self
            .children
            .values()
            .filter(|child| child.active())
            .flat_map(|child| child.open.iter().cloned())
            .chain(self.steering.values().map(|pending| pending.item.clone()))
            .collect();
        self.asked.retain(|id, _| continuing.contains(id));
        self.pending.retain(|id, _| continuing.contains(id));
        self.replies.retain(|id, _| continuing.contains(id));
        let outcome = self.outcome.take().unwrap_or(Outcome::Completed);
        let end = AgentEvent::TurnEnd {
            outcome: error.map_or(outcome, Outcome::Failed),
            continuing,
        };
        if self.guide.is_some() {
            self.boundary = Some((
                tokio::time::Instant::now() + std::time::Duration::from_secs(1),
                Box::new(end),
            ));
        } else {
            self.emit(end);
        }
    }

    // A notification can precede or follow the pause RPC. Never let a
    // successful pause mask a failure or release an insertion at a limit.
    fn goal_outcome(&mut self, goal: &Value, requested: bool) {
        if matches!(
            self.outcome,
            Some(Outcome::Failed(_) | Outcome::Limited(_) | Outcome::Blocked(_))
        ) {
            return;
        }
        self.outcome = match goal["status"].as_str() {
            Some("blocked") => Some(Outcome::Blocked("The goal is blocked.".into())),
            Some("budgetLimited" | "usageLimited") => {
                Some(Outcome::Limited("The goal reached its limit.".into()))
            }
            // A goal can finish naturally while an insertion is waiting
            // for a pause. Let normal queue order win that race.
            Some("complete")
                if !requested || matches!(self.interrupt, Some(Interrupt::Insert(_))) =>
            {
                None
            }
            _ if requested => Some(Outcome::Paused),
            Some("paused") | None => Some(Outcome::Interrupted),
            _ => Some(Outcome::Failed("The goal stopped unexpectedly.".into())),
        };
    }

    async fn goal_command(&mut self, action: &str) -> anyhow::Result<()> {
        if matches!(action, "" | "status") {
            return self.goal_status().await;
        }
        let mut params = json!({"threadId": self.thread, "origin": "user"});
        let method = match action {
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
        let result = self
            .rpc
            .call(method, params)
            .await
            .map_err(|_| anyhow::anyhow!("Codex could not update the goal."))?;
        let goal = Goal::new(&result["goal"]);
        self.report_goal(&goal.item, &result["goal"]);
        self.goal = Some(goal);
        if method != "thread/goal/set" || result["goal"]["status"] != "active" {
            // A management command must not wake a paused prompt queue.
            self.goal_outcome(&result["goal"], true);
            self.finish(None);
        }
        Ok(())
    }

    async fn control(&mut self, id: String, action: Control) -> anyhow::Result<()> {
        if matches!(action, Control::Status) {
            let params = json!({"threadId": self.thread});
            match self.rpc.request("thread/goal/get", params).await {
                Ok(request) => {
                    self.reads.insert(request, ReadCommand::GoalControl(id));
                }
                Err(_) => self.control_error(id, "Codex could not read goal status.".into()),
            }
        } else if self.goal.is_none() || self.pausing.is_some() || !self.active {
            self.control_error(
                id,
                "No running goal is available. Check /goal status.".into(),
            );
        } else {
            if self
                .pause(Some(id.clone()), matches!(action, Control::Clear))
                .await
                .is_err()
            {
                self.control_error(id, "Codex could not update the goal.".into());
            }
        }
        Ok(())
    }

    async fn pause(&mut self, item: Option<String>, clear: bool) -> anyhow::Result<()> {
        let mut params = json!({"threadId": self.thread, "origin":"user"});
        let method = if clear {
            "thread/goal/clear"
        } else {
            params["status"] = json!("paused");
            "thread/goal/set"
        };
        let request = self.rpc.request(method, params).await?;
        self.pausing = Some(Pause { request, item });
        Ok(())
    }

    fn control_error(&self, id: String, text: String) {
        self.emit(AgentEvent::Upsert {
            id,
            body: ItemBody::Notice {
                level: NoticeLevel::Warn,
                text,
            },
        });
    }

    fn report_goal(&self, id: &str, goal: &Value) {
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
            id: id.to_owned(),
            body: ItemBody::Notice {
                level: NoticeLevel::Info,
                text,
            },
        });
    }

    async fn handle(&mut self, incoming: Incoming) -> anyhow::Result<()> {
        match incoming {
            Incoming::Response { id, result } => {
                if let Some(command) = self.reads.remove(&id) {
                    self.read_command_result(command, result);
                } else if let Some(thread) = self.name_requests.remove(&id) {
                    if let Ok(data) = result {
                        self.name_child(&thread, &data["thread"]);
                    }
                } else if self.stopping.remove(&id) {
                    if let Err(error) = result {
                        // A child refusal must not unlock its parent. A
                        // concurrent goal pause has its own receipt, and
                        // explicit Stop stays in force until its deadline.
                        if self
                            .interrupted_turn
                            .as_ref()
                            .is_some_and(|(request, _)| *request == id)
                            && self.pausing.is_none()
                            && self.outcome.is_none()
                            && matches!(self.interrupt, Some(Interrupt::Insert(_)))
                        {
                            self.interrupted_turn = None;
                            self.refuse_insert();
                        } else {
                            self.warning(&error_text(&error));
                        }
                    }
                } else if self.guide.as_ref().is_some_and(|(rpc, ..)| *rpc == id) {
                    let (_, id, expected) = self.guide.take().unwrap();
                    let result = match result {
                        Ok(receipt) if receipt["turnId"] == expected => SteerResult::Accepted,
                        Ok(_) => SteerResult::Unconfirmed,
                        Err(_) if self.turn.as_ref() != Some(&expected) => SteerResult::TurnEnded,
                        Err(_) => SteerResult::Refused,
                    };
                    self.emit(AgentEvent::Steered { id, result });
                } else if let Some(pending) = self.steering.remove(&id) {
                    self.steered(pending, result);
                } else if self
                    .pausing
                    .as_ref()
                    .is_some_and(|pause| pause.request == id)
                {
                    let pause = self.pausing.take().unwrap();
                    // An RPC refusal leaves the CLI, its child turns and
                    // their requests alive. Only an explicit Stop can force
                    // an interrupt if pausing the goal did not succeed.
                    let reply = result
                        .map_err(|_| "Codex refused the goal update.".to_owned())
                        .and_then(|reply| {
                            if reply["cleared"] == true
                                || matches!(
                                    reply["goal"]["status"].as_str(),
                                    Some(
                                        "paused"
                                            | "complete"
                                            | "blocked"
                                            | "budgetLimited"
                                            | "usageLimited"
                                    )
                                )
                            {
                                Ok(reply)
                            } else {
                                Err("Codex did not pause the goal.".to_owned())
                            }
                        });
                    match reply {
                        Ok(reply) => {
                            let goal = &reply["goal"];
                            if let Some(item) = pause.item {
                                self.report_goal(&item, goal);
                            }
                            if let Some(active) = self.end_goal() {
                                self.report_goal(&active.item, goal);
                            }
                            self.goal_outcome(goal, true);
                            // A successful /goal pause or clear also stops the
                            // remaining native turn. Keep an insertion's identity.
                            self.interrupt.get_or_insert(Interrupt::Stop);
                        }
                        Err(error) => {
                            if let Some(item) = pause.item {
                                self.control_error(item, error.clone());
                            }
                            if self.goal.is_some() {
                                if matches!(self.interrupt, Some(Interrupt::Stop)) {
                                    anyhow::bail!(
                                        "Stopped Codex after it refused to pause the goal: {error}"
                                    );
                                }
                                self.refuse_insert();
                            }
                        }
                    }
                    if self.goal.is_none() && self.outcome.is_none() {
                        self.refuse_insert();
                    }
                    if self.turn.is_none()
                        && self.starting.is_none()
                        && (self.goal.is_none() || self.outcome.is_some())
                    {
                        self.finish(None);
                    }
                } else if self.starting.is_some_and(|(request, _)| request == id) {
                    let (_, kind) = self.starting.take().unwrap();
                    match result {
                        Ok(result) => {
                            match kind {
                                StartKind::Plan => self.planning = true,
                                StartKind::Turn if self.planning => self.planning = false,
                                _ => {}
                            }
                            if let Some(turn) = result["turn"]["id"].as_str() {
                                self.turn = Some(turn.to_string());
                            }
                        }
                        Err(error) => self.finish(Some(match kind {
                            StartKind::Turn => error_text(&error),
                            StartKind::Plan => "Codex could not start the plan.".into(),
                            StartKind::Compact => "Codex could not start compaction.".into(),
                            StartKind::Review => "Codex could not start review.".into(),
                        })),
                    }
                }
            }
            Incoming::Request { id, method, params }
                if params["threadId"].as_str().is_some_and(|thread| {
                    thread != self.thread
                        && self
                            .children
                            .get(thread)
                            .is_some_and(|child| !child.accepts(params["turnId"].as_str()))
                }) =>
            {
                self.rpc.refuse(id, &method).await?
            }
            Incoming::Request { id, method, params } => match method.as_str() {
                "item/commandExecution/requestApproval"
                | "item/fileChange/requestApproval"
                | "item/permissions/requestApproval" => {
                    self.approval(id, &method, &params).await?;
                }
                "item/tool/requestUserInput" => self.ask(id, &params, false).await?,
                "mcpServer/elicitation/request" => self.ask(id, &params, true).await?,
                _ => self.rpc.refuse(id, &method).await?,
            },
            Incoming::Notification { method, params } => {
                self.notification(&method, &params);
                self.read_names().await?;
            }
        }
        if self.turn.is_some() && self.pausing.is_none() && self.interrupt.is_none() {
            if let Some(goal) = &mut self.goal {
                for (item, answers) in std::mem::take(&mut goal.replies) {
                    self.reply(&item, answers).await?;
                }
            }
        }
        Ok(())
    }

    fn refuse_insert(&mut self) {
        if let Some(Interrupt::Insert(id)) = &self.interrupt {
            self.emit(AgentEvent::InsertRefused { id: id.clone() });
            self.interrupt = None;
        }
    }

    fn notification(&mut self, method: &str, params: &Value) {
        if method == "thread/started" {
            let info = &params["thread"];
            if let Some(thread) = info["id"].as_str().filter(|id| *id != self.thread) {
                if info["parentThreadId"] == self.thread || self.children.contains_key(thread) {
                    self.name_child(thread, info);
                }
            }
            return;
        }
        if method == "serverRequest/resolved" {
            return self.resolved(&params["requestId"]);
        }
        let reasoning = matches!(
            method,
            "item/reasoning/summaryTextDelta"
                | "item/reasoning/textDelta"
                | "item/reasoning/summaryPartAdded"
        ) || method == "item/completed" && params["item"]["type"] == "reasoning";
        if let Some(thread) = params["threadId"].as_str().filter(|id| *id != self.thread) {
            let turn = params["turn"]["id"]
                .as_str()
                .or_else(|| params["turnId"].as_str());
            if method == "turn/started" {
                if let Some(turn) = turn {
                    self.begin_child(thread, turn);
                }
                return;
            }
            if matches!(method, "turn/completed" | "thread/closed") {
                self.expire(thread, turn, params["turn"]["status"].as_str());
                return;
            }
            // Completed steps may arrive late, but a stale start, delta
            // or question must never restore work on an expired turn.
            let question = params["item"]["delivery"] == "async";
            if (method != "item/completed" || question)
                && self
                    .children
                    .get(thread)
                    .is_some_and(|child| !child.accepts(turn))
            {
                return;
            }
            if question {
                if !self.active && !self.live_child(thread) && self.owner(thread).is_none() {
                    return;
                }
                if let Some(turn) = turn {
                    self.begin_child(thread, turn);
                }
                if self.owner(thread).is_none() && self.live_child(thread) {
                    self.child_card(thread);
                }
            }
            if let Some(parent) = self.owner(thread).cloned() {
                if reasoning {
                    self.reasoning(method, params, Some((thread, &parent)));
                } else if matches!(method, "item/agentMessage/delta" | "item/plan/delta") {
                    if let (Some(id), Some(text)) =
                        (params["itemId"].as_str(), params["delta"].as_str())
                    {
                        self.reply_delta(self.child_id(thread, turn, id), text, Some(&parent));
                    }
                } else if matches!(method, "item/started" | "item/completed") {
                    self.item(
                        &params["item"],
                        method == "item/completed",
                        Some((thread, &parent)),
                        params["turnId"].as_str(),
                    );
                }
            } else if self.active
                && (reasoning || matches!(method, "item/started" | "item/completed"))
            {
                if self.early.len() == 32 {
                    self.early.pop_front();
                }
                if params.to_string().len() <= 64 * 1024 {
                    self.early.push_back((method.to_owned(), params.clone()));
                }
            }
            return;
        }
        if reasoning {
            if self.active
                && (self.review
                    || params["turnId"]
                        .as_str()
                        .is_none_or(|id| self.turn.as_deref() == Some(id)))
            {
                self.reasoning(method, params, None);
            }
            return;
        }
        let item_id = params["itemId"].as_str().unwrap_or("");
        let delta = params["delta"].as_str().unwrap_or("");
        match method {
            "thread/goal/updated" | "thread/goal/cleared" if self.active => {
                let goal = &params["goal"];
                let turn = params["turnId"].as_str();
                // A delayed notification for the previous prompt cannot adopt
                // or end this one. Native in-turn creation must name its turn.
                if self.goal.is_none()
                    && !(goal["status"] == "active"
                        && turn.is_some()
                        && turn == self.turn.as_deref()
                        && self.outcome.is_none())
                {
                    return;
                }
                let active = self.goal.get_or_insert_with(|| Goal::new(goal));
                if turn.is_some()
                    && turn != self.turn.as_deref()
                    && turn != active.last_turn.as_deref()
                    || goal["createdAt"]
                        .as_i64()
                        .zip(active.created)
                        .is_some_and(|(a, b)| a != b)
                    || goal["updatedAt"]
                        .as_i64()
                        .zip(active.updated)
                        .is_some_and(|(a, b)| a < b)
                {
                    return;
                }
                active.updated = goal["updatedAt"].as_i64().or(active.updated);
                let id = active.item.clone();
                self.report_goal(&id, goal);
                if goal["status"] != "active" {
                    self.goal_outcome(goal, self.pausing.is_some());
                    self.end_goal();
                    if self.turn.is_none() && self.starting.is_none() && self.pausing.is_none() {
                        self.finish(None);
                    }
                }
            }
            // Inline reviews announce an internal model turn on this
            // thread too. Only the outer review id can finish or stop it.
            "turn/started" if self.active && !self.review => {
                self.context = Default::default();
                if let Some(id) = params["turn"]["id"].as_str() {
                    if self.goal.is_some() && self.turn.as_deref() != Some(id) {
                        // The mark of a previous turn in this goal no longer
                        // bounds the reply if Codex exits during this one.
                        self.emit(AgentEvent::Mark(None));
                        self.thoughts.clear();
                    }
                    self.turn = Some(id.to_owned());
                }
            }
            "item/started" => self.item(&params["item"], false, None, params["turnId"].as_str()),
            "item/completed" => self.item(&params["item"], true, None, params["turnId"].as_str()),
            "item/agentMessage/delta" | "item/plan/delta" => {
                let raw = if self.review && method == "item/agentMessage/delta" {
                    "review"
                } else {
                    item_id
                };
                self.reply_delta(self.item_id(raw), delta, None);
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
                let total = usage["total"]["outputTokens"].as_u64();
                if !self.active || self.turn.is_none() {
                    if self.written.is_none() {
                        self.written = total;
                        self.written_before = total;
                    }
                    return;
                }
                if params["turnId"]
                    .as_str()
                    .is_some_and(|id| Some(id) != self.turn.as_deref())
                {
                    return;
                }
                let last = &usage["last"];
                let input = super::context::tokens(&last["inputTokens"]);
                let used = super::context::tokens(&last["totalTokens"])
                    .filter(|&n| n > 0 && n >= input.unwrap_or(0));
                if let Some(tokens) = used.or(input.filter(|&n| n > 0)) {
                    self.context.record(
                        &self.events,
                        weft_proto::ContextUsage {
                            used: tokens,
                            window: super::context::window(&usage["modelContextWindow"]),
                            input_only: used.is_none(),
                        },
                    );
                }
                // After resume the thread total includes earlier turns.
                // Anchor the first delta to just this request's output.
                if self.written_before.is_none() {
                    self.written_before = total
                        .zip(last["outputTokens"].as_u64())
                        .and_then(|(all, latest)| all.checked_sub(latest));
                }
                self.written = total.or(self.written);
                let Some(input) = input else { return };
                self.emit(AgentEvent::Usage(Usage {
                    input: input.into(),
                    cached: last["cachedInputTokens"].as_u64().unwrap_or(0),
                    output: total
                        .zip(self.written_before)
                        .map_or(0, |(all, before)| all.saturating_sub(before)),
                }));
            }
            "item/mcpToolCall/progress" => {
                if let Some(progress) = params["message"].as_str() {
                    self.append(item_id, &format!("{progress}\n"));
                }
            }
            "item/fileChange/patchUpdated" => {
                let changes = json!({"type":"fileChange","id":item_id,"changes":params["changes"]});
                self.item(&changes, false, None, None);
            }
            "warning" | "guardianWarning" | "configWarning" if self.active => {
                if let Some(text) = params["message"]
                    .as_str()
                    .or_else(|| params["summary"].as_str())
                {
                    self.warning(text);
                }
            }
            "model/rerouted" => {
                if let Some(model) = params["toModel"].as_str() {
                    self.warning(&format!("Model changed to {model}"));
                    self.emit(AgentEvent::Model(model.to_owned()));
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
                let error = turn["error"]["message"].as_str();
                match turn["status"].as_str() {
                    Some("completed") => (),
                    Some("interrupted") if error.is_none() => {
                        self.outcome.get_or_insert(Outcome::Interrupted);
                    }
                    _ => {
                        self.outcome = Some(Outcome::Failed(
                            error.unwrap_or("The turn failed.").to_owned(),
                        ))
                    }
                }
                self.context.finish(&self.events);
                self.turn = None;
                self.starting = None;
                if let Some(id) = turn["id"].as_str() {
                    self.emit(AgentEvent::Mark(Some(id.to_string())));
                }
                if self.goal.is_some() && turn["status"] == "completed" {
                    if let Some(goal) = &mut self.goal {
                        goal.last_turn = turn["id"].as_str().map(str::to_owned);
                    }
                    // Top-level async questions survive native turns in a goal.
                    return;
                }
                if self.pausing.is_none() {
                    self.finish(None);
                }
            }
            _ => {}
        }
    }

    // A completed summary can be the first text, a correction, or an
    // echo of the stream. Reconcile it on the same row, never append it.
    fn reasoning(&mut self, method: &str, params: &Value, nested: Option<(&str, &str)>) {
        let done = method == "item/completed";
        let raw = if done {
            &params["item"]["id"]
        } else {
            &params["itemId"]
        };
        let Some(raw) = raw.as_str().filter(|s| !s.is_empty()) else {
            return;
        };
        let (id, thoughts, open) = match nested {
            Some((thread, _)) => {
                let turn = params["turnId"]
                    .as_str()
                    .or_else(|| self.children.get(thread)?.turn.as_deref());
                let id = self.child_id(thread, turn, raw);
                let Some(child) = self.children.get_mut(thread) else {
                    return;
                };
                (id, &mut child.thoughts, Some(&mut child.open))
            }
            None => (self.item_id(raw), &mut self.thoughts, None),
        };
        let streaming = match thoughts.get(&id) {
            Some(Thought::Finished) => return,
            Some(Thought::Streaming) => true,
            None => false,
        };
        let parent = nested.map(|(_, parent)| parent);
        if done {
            let text = texts(&params["item"]["summary"]).join("\n\n");
            if !streaming && text.trim().is_empty() {
                return;
            }
            thoughts.insert(id.clone(), Thought::Finished);
            if let Some(open) = open {
                open.remove(&id);
            }
            if streaming {
                self.emit(AgentEvent::Update {
                    id,
                    apply: Box::new(move |body| {
                        if let ItemBody::Thought { text: held, done } = body {
                            if !text.trim().is_empty() {
                                *held = text;
                            }
                            *done = true;
                        }
                    }),
                });
            } else {
                self.emit(AgentEvent::placed(
                    id,
                    ItemBody::Thought { text, done },
                    parent,
                ));
            }
            return;
        }
        let text = match method {
            "item/reasoning/summaryPartAdded" if streaming => "\n\n",
            _ => params["delta"].as_str().unwrap_or_default(),
        };
        if text.is_empty() {
            return;
        }
        if !streaming {
            thoughts.insert(id.clone(), Thought::Streaming);
            if let Some(open) = open {
                open.insert(id.clone());
            }
            self.emit(AgentEvent::placed(id.clone(), prose(true), parent));
        }
        self.emit(AgentEvent::Append {
            id,
            text: text.to_owned(),
        });
    }

    /// An item started or completed. Both carry the whole item, so both
    /// replace it.
    fn item(&mut self, item: &Value, done: bool, nested: Option<(&str, &str)>, turn: Option<&str>) {
        let Some(raw) = item["id"].as_str() else {
            return;
        };
        if let Some(targets) =
            self.activities
                .record(item, weft_proto::now_ms(), nested.map(|(_, id)| id))
        {
            self.link_children(targets, item);
            return;
        }
        if self.review
            && nested.is_none()
            && item["type"] == "enteredReviewMode"
            && self.turn.is_none()
        {
            self.turn = turn.map(str::to_owned);
        }
        // A review streams one provisional message. Its final report
        // arrives both as exitedReviewMode and under a new message id.
        let id = match nested {
            None if self.review && item["type"] == "exitedReviewMode" => {
                if done {
                    if let Some(text) = item["review"].as_str().filter(|s| !s.is_empty()) {
                        self.emit(AgentEvent::Upsert {
                            id: self.item_id("review"),
                            body: ItemBody::Agent {
                                text: text.into(),
                                done: true,
                            },
                        });
                    }
                }
                return;
            }
            None if self.review
                && item["type"] == "agentMessage"
                && item["delivery"] != "async" =>
            {
                self.item_id("review")
            }
            Some((thread, _)) => self.child_id(thread, turn, raw),
            None => self.item_id(raw),
        };
        let follow = if done && item["type"] == "agentMessage" && item["delivery"] == "async" {
            let thread = nested
                .map_or(self.thread.as_str(), |(thread, _)| thread)
                .to_owned();
            let turn = turn
                .or_else(|| match nested {
                    Some((thread, _)) => self.children.get(thread)?.turn.as_deref(),
                    None => self.turn.as_deref(),
                })
                .unwrap_or_default()
                .to_owned();
            self.follow_up(&id, item, &thread, &turn)
        } else {
            None
        };
        let Some(body) = follow.or_else(|| item_body(item, &self.cwd, done)) else {
            return;
        };
        if let Some((thread, parent)) = nested {
            if id == parent {
                return;
            }
            if let Some(child) = self.children.get_mut(thread) {
                if !done || self.asked.contains_key(&id) {
                    child.open.insert(id.clone());
                } else {
                    child.open.remove(&id);
                }
            }
        } else if matches!(body, ItemBody::Compaction { .. } | ItemBody::Tool { .. }) {
            self.context.finish(&self.events);
        }
        let parent = nested.map(|(_, parent)| parent);
        if let ItemBody::Agent { text, done } = body {
            let Some(event) = Reply::item(&mut self.replies, id.clone(), text, done, parent) else {
                return;
            };
            self.emit(event);
            if done && parent.is_none() {
                self.context.reply(&self.events, id);
            }
        } else {
            // An asynchronous question can start as an empty agent message.
            if matches!(body, ItemBody::Question { .. }) {
                self.replies.remove(&id);
            }
            self.emit(AgentEvent::placed(id, body, parent));
        }
    }

    fn reply_delta(&mut self, id: String, text: &str, parent: Option<&str>) {
        if let Some(reply) = self.replies.get_mut(&id) {
            if let Some(event) = reply.delta(id, text, parent) {
                self.emit(event);
            }
        }
    }

    fn flush_children(&mut self) {
        if !self.early.is_empty() {
            let (ready, rest) = std::mem::take(&mut self.early)
                .into_iter()
                .partition::<VecDeque<_>, _>(|(_, params)| {
                    params["threadId"]
                        .as_str()
                        .is_some_and(|t| self.owner(t).is_some())
                });
            self.early = rest;
            for (method, params) in ready {
                self.notification(&method, &params);
            }
        }
    }

    fn warning(&self, text: &str) {
        self.emit(AgentEvent::Upsert {
            id: format!("warn-{}", nonce()),
            body: ItemBody::Notice {
                level: NoticeLevel::Warn,
                text: clip_output(text),
            },
        });
    }

    fn child_id(&self, thread: &str, turn: Option<&str>, raw: &str) -> String {
        format!(
            "{}:{thread}:{}:{raw}",
            self.connection,
            turn.unwrap_or_default()
        )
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
pub async fn threads(launch: &Launch, text: &str) -> anyhow::Result<(Vec<CliSession>, bool)> {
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
            let Some(id) = thread["id"].as_str() else {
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

async fn read_thread(launch: &Launch, id: &str) -> anyhow::Result<Value> {
    let mut rpc = connect(launch, &[], &[]).await?;
    rpc.call(
        "thread/read",
        json!({ "threadId": id, "includeTurns": true }),
    )
    .await
}

fn finished_turn(turn: &Value) -> Option<&str> {
    match turn["status"].as_str()? {
        "completed" | "interrupted" | "failed" => turn["id"].as_str().filter(|id| !id.is_empty()),
        _ => None,
    }
}

pub(super) async fn verify_point(launch: &Launch, id: &str, at: &str) -> anyhow::Result<()> {
    let read = read_thread(launch, id).await?;
    anyhow::ensure!(
        read["thread"]["turns"]
            .as_array()
            .is_some_and(|turns| turns.iter().any(|turn| finished_turn(turn) == Some(at))),
        "Codex no longer has the turn to go back to"
    );
    Ok(())
}

/// The thread as Codex kept it.
pub async fn thread(launch: &Launch, id: &str) -> anyhow::Result<Conversation> {
    let read = read_thread(launch, id).await?;
    let mut items: Vec<Kept> = Vec::new();
    // The turn before the one being read: what a copy can be cut after.
    let mut end: Option<String> = None;
    let mut activities = Activities::default();
    let mut cards = HashMap::<String, usize>::new();
    for turn in read["thread"]["turns"].as_array().into_iter().flatten() {
        let current = finished_turn(turn)
            .ok_or_else(|| anyhow::anyhow!("Wait for Codex to finish before importing."))?;
        // Steering messages within a turn do not have separate native boundaries.
        let mut before = Some(end.take().map(|turn| Origin {
            session: id.to_owned(),
            at: Some(turn),
        }));
        activities.0.retain(|_, card| !card.finished());
        let at = turn["startedAt"].as_u64().unwrap_or(0) * 1000;
        for item in turn["items"].as_array().into_iter().flatten() {
            if let Some(targets) = activities.record(item, at, None) {
                for target in targets {
                    let card = &activities.0[&target];
                    let body = card.body(None, false);
                    if let Some(&index) = cards.get(&card.id) {
                        items[index].body = body;
                    } else {
                        cards.insert(card.id.clone(), items.len());
                        items.push(Kept::new(at, body, None));
                    }
                }
                continue;
            }
            let (body, point) = match item["type"].as_str().unwrap_or("") {
                "userMessage" => {
                    let mut text = texts(&item["content"]).join("\n").trim().to_string();
                    if text.is_empty() {
                        // Keep the native turn boundary even when its only
                        // content is not available as a Weft attachment.
                        let picture =
                            item["content"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .any(|part| {
                                    matches!(part["type"].as_str(), Some("image" | "localImage"))
                                });
                        text = if picture { "[picture]" } else { "[attachment]" }.into();
                    }
                    let point = before.take();
                    let attachments = Vec::new();
                    (
                        ItemBody::User {
                            text,
                            attachments,
                            route: point.is_none().then_some(weft_proto::MessageRoute {
                                wake_at: None,
                                source: None,
                                mode: weft_proto::SendMode::Steer,
                            }),
                            references: None,
                            reply_to: None,
                            active: false,
                            stats: point.is_some().then(|| weft_proto::TurnStats {
                                completed: Some(turn["status"] == "completed"),
                                elapsed_ms: turn["durationMs"].as_u64().unwrap_or_default(),
                                usage: None,
                                contexts: None,
                            }),
                        },
                        point,
                    )
                }
                "reasoning" => {
                    let summary = texts(&item["summary"]);
                    let thought = if summary.is_empty() {
                        texts(&item["content"])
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
                ItemBody::Agent { text, .. } | ItemBody::Thought { text, .. }
                    if text.trim().is_empty()
            );
            if !empty {
                items.push(Kept::new(at, body, point));
            }
        }
        end = Some(current.to_owned());
    }
    Ok(Conversation {
        items,
        continuation: Continuation::Bounded {
            session: id.to_owned(),
            at: end.ok_or_else(|| anyhow::anyhow!("There is no completed Codex turn."))?,
        },
    })
}

fn texts(parts: &Value) -> Vec<&str> {
    parts
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part.as_str().or_else(|| part["text"].as_str()))
        .collect()
}

/// What a thread item other than a thought or a message of the user is
/// shown as, `done` telling whether it is complete.
pub(super) fn item_body(item: &Value, cwd: &Path, done: bool) -> Option<ItemBody> {
    let status = match item["status"].as_str() {
        Some("inProgress") | None if !done => ToolStatus::Running,
        Some("failed" | "declined") => ToolStatus::Failed,
        _ => ToolStatus::Done,
    };
    let plain = |kind, name: &str| super::step(kind, name, None, status, Vec::new());
    Some(match item["type"].as_str()? {
        "enteredReviewMode" => plain(ToolKind::Other, "Review"),
        "contextCompaction" => ItemBody::compaction(status),
        "sleep" => plain(ToolKind::Other, "Waiting"),
        "imageView" | "imageGeneration" => plain(ToolKind::Read, ""),
        "agentMessage" | "plan" => ItemBody::Agent {
            text: item["text"].as_str().unwrap_or("").to_string(),
            done,
        },
        "commandExecution" => {
            let actions = item["commandActions"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            let skill = actions
                .iter()
                .filter(|a| a["type"] == "read")
                .find_map(|a| super::skill_file(a["path"].as_str()?));
            let kind = match actions.first().and_then(|a| a["type"].as_str()) {
                Some("read" | "listFiles") => ToolKind::Read,
                Some("search") => ToolKind::Search,
                _ => ToolKind::Execute,
            };
            super::step(kind, "", skill, status, Vec::new())
        }
        "fileChange" => {
            let diffs = item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|change| FileDiff {
                    source: None,
                    path: shown_path(change["path"].as_str().unwrap_or(""), cwd),
                    patch: change["diff"].as_str().unwrap_or("").to_string(),
                })
                .collect();
            super::step(ToolKind::Edit, "", None, status, diffs)
        }
        "dynamicToolCall" | "mcpToolCall" | "collabAgentToolCall" => {
            plain(ToolKind::Other, item["tool"].as_str().unwrap_or(""))
        }
        "webSearch" => plain(ToolKind::Fetch, ""),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_messages_never_create_replies_or_overwrite_streamed_text() {
        let mut replies = HashMap::new();
        let item = |replies: &mut HashMap<_, _>, text: &str, done| {
            Reply::item(replies, "r".into(), text.into(), done, None)
        };
        assert!(item(&mut replies, "", true).is_none());
        assert!(item(&mut replies, "", false).is_none());
        let message = replies.get_mut("r").unwrap();
        assert!(message.delta("r".into(), " \n", None).is_none());
        assert!(item(&mut replies, " \n", true).is_none());
        assert!(replies.is_empty());

        assert!(item(&mut replies, "", false).is_none());
        let message = replies.get_mut("r").unwrap();
        assert!(message.delta("r".into(), "    ", None).is_none());
        let Some(AgentEvent::Upsert { mut body, .. }) = message.delta("r".into(), "code", None)
        else {
            panic!("missing first text");
        };
        let Some(AgentEvent::Append { text, .. }) = message.delta("r".into(), " block", None)
        else {
            panic!("missing continuation");
        };
        assert!(body.append(&text));
        let Some(AgentEvent::Update { apply, .. }) = item(&mut replies, "", true) else {
            panic!("missing completion");
        };
        apply(&mut body);
        assert!(matches!(body, ItemBody::Agent { text, done: true } if text == "    code block"));
        assert!(replies.is_empty());
    }

    #[test]
    fn nested_replies_keep_their_parent_and_accept_final_corrections() {
        let mut replies = HashMap::new();
        let parent = Some("call");
        assert!(Reply::item(&mut replies, "r".into(), "".into(), false, parent).is_none());
        let message = replies.get_mut("r").unwrap();
        assert!(matches!(
            message.delta("r".into(), "draft", parent),
            Some(AgentEvent::Inside { parent, body: ItemBody::Agent { text, done: false }, .. })
                if parent == "call" && text == "draft"
        ));
        assert!(matches!(
            Reply::item(&mut replies, "r".into(), "final".into(), true, parent),
            Some(AgentEvent::Inside { parent, body: ItemBody::Agent { text, done: true }, .. })
                if parent == "call" && text == "final"
        ));
        assert!(replies.is_empty());
    }

    #[test]
    fn silent_completion_is_unexpected_for_prompts_and_delayed_answers() {
        let answer = super::super::input::follow_up(&[], &[]);
        for text in ["", "continue", "/plan test this", "/tmp/file", &answer] {
            assert!(expects_output(Cli::Codex, text));
            assert!(!expects_output(Cli::Claude, text));
            assert!(!expects_output(Cli::Agy, text));
        }
        for command in [
            "/goal",
            "/goal pause",
            "/ps",
            "/status",
            "/hooks",
            "/permissions",
            "/review",
            "/compact",
        ] {
            assert!(!expects_output(Cli::Codex, command));
        }
    }
}
