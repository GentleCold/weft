//! Commands implemented by the Codex app-server, independent of its TUI.
use std::collections::BTreeMap;

use serde_json::{json, Value};
use weft_proto::{Attachment, ItemBody};

use super::{user_input, Adapter, AgentEvent, ReadCommand, StartKind};
use crate::agent::slash;

fn review_target(args: &str) -> anyhow::Result<Value> {
    let (kind, target) = args.split_once(char::is_whitespace).unwrap_or((args, ""));
    let target = target.trim();
    Ok(match kind {
        "" => json!({"type":"uncommittedChanges"}),
        "base" => {
            anyhow::ensure!(
                !target.starts_with('-')
                    && !target.contains("..")
                    && target.len() <= 512
                    && target
                        .split('/')
                        .all(|s| !s.is_empty() && !s.starts_with('.') && !s.ends_with(".lock"))
                    && !target.ends_with('.')
                    && target
                        .chars()
                        .all(|c| c.is_alphanumeric() || "/_-.".contains(c)),
                "Use /review base <branch> with a branch name."
            );
            json!({"type":"baseBranch", "branch":target})
        }
        "commit" => {
            anyhow::ensure!(
                (4..=64).contains(&target.len()) && target.bytes().all(|b| b.is_ascii_hexdigit()),
                "Use /review commit <sha> with a commit hash."
            );
            json!({"type":"commit", "sha":target})
        }
        _ => json!({"type":"custom", "instructions":args}),
    })
}

/// These commands bypass turn/start. Unlike prompts and plans they can
/// complete without writing a reply or consuming tokens.
pub(super) fn separate_command(name: &str) -> bool {
    matches!(
        name,
        "goal" | "compact" | "review" | "ps" | "status" | "hooks" | "permissions"
    )
}

impl Adapter {
    pub(super) async fn prompt(
        &mut self,
        text: &str,
        files: &[Attachment],
        proposal: Option<String>,
    ) -> anyhow::Result<()> {
        let command = slash::parse(text);
        let mut params = json!({"threadId":self.thread});
        let mut plan = false;
        let mut input = text;
        if let Some((name, args)) = command {
            if separate_command(name) {
                anyhow::ensure!(files.is_empty(), "Send /{name} without attachments.");
            }
            match name {
                "goal" => return self.goal_command(args).await,
                "compact" => {
                    anyhow::ensure!(args.is_empty(), "Codex takes /compact without arguments.");
                    let request = self.rpc.request("thread/compact/start", params).await?;
                    self.starting = Some((request, StartKind::Compact));
                    return Ok(());
                }
                "review" => {
                    params["delivery"] = json!("inline");
                    params["target"] = review_target(args)?;
                    let request = self.rpc.request("review/start", params).await?;
                    self.starting = Some((request, StartKind::Review));
                    self.review = true;
                    return Ok(());
                }
                "plan" => {
                    anyhow::ensure!(!args.is_empty(), "Describe what to plan after /plan.");
                    input = args;
                    plan = true;
                }
                "ps" => {
                    anyhow::ensure!(args.is_empty(), "Use /ps without arguments.");
                    return self.terminals(params).await;
                }
                "status" => {
                    anyhow::ensure!(args.is_empty(), "Use /status without arguments.");
                    let request = self
                        .rpc
                        .request(
                            "thread/read",
                            json!({"threadId":self.thread,"includeTurns":false}),
                        )
                        .await?;
                    self.reads.insert(request, ReadCommand::Status);
                    return Ok(());
                }
                "hooks" => {
                    anyhow::ensure!(args.is_empty(), "Use /hooks without arguments.");
                    let request = self
                        .rpc
                        .request("hooks/list", json!({"threadId":self.thread}))
                        .await?;
                    self.reads.insert(request, ReadCommand::Hooks);
                    return Ok(());
                }
                "permissions" => {
                    anyhow::ensure!(args.is_empty(), "Use /permissions without arguments.");
                    let request = self
                        .rpc
                        .request("permissionProfile/list", json!({"limit":50}))
                        .await?;
                    self.reads.insert(request, ReadCommand::Permissions);
                    return Ok(());
                }
                _ => {}
            }
        }
        params["input"] = json!(user_input(input, files));
        params["additionalContext"] = match proposal {
            Some(value) => json!({"weft": {"kind":"application", "value":value}}),
            None => json!({}),
        };
        // Collaboration mode persists on the app-server. Restore the
        // ordinary mode on the first regular prompt after a plan.
        if plan || self.planning {
            let model = self.model.as_deref().ok_or_else(|| {
                anyhow::anyhow!("Select a model for this thread before using /plan.")
            })?;
            params["collaborationMode"] = json!({
                "mode": if plan { "plan" } else { "default" },
                "settings": {"model":model, "reasoning_effort":self.effort, "developer_instructions":null}
            });
        } else if let Some(effort) = &self.effort {
            params["effort"] = json!(effort);
        }
        let request = self.rpc.request("turn/start", params).await?;
        self.starting = Some((
            request,
            if plan {
                StartKind::Plan
            } else {
                StartKind::Turn
            },
        ));
        Ok(())
    }

    async fn terminals(&mut self, mut params: Value) -> anyhow::Result<()> {
        params["limit"] = json!(50);
        let request = self
            .rpc
            .request("thread/backgroundTerminals/list", params)
            .await?;
        self.reads.insert(request, ReadCommand::Terminals);
        Ok(())
    }

    pub(super) async fn goal_status(&mut self) -> anyhow::Result<()> {
        let request = self
            .rpc
            .request("thread/goal/get", json!({"threadId":self.thread}))
            .await?;
        self.reads.insert(request, ReadCommand::GoalPrompt);
        Ok(())
    }

    pub(super) fn read_command_result(
        &mut self,
        command: ReadCommand,
        result: Result<Value, Value>,
    ) {
        let result = match result {
            Ok(result) => result,
            Err(_) => {
                match command {
                    ReadCommand::GoalControl(id) => {
                        self.control_error(id, "Codex could not read goal status.".into());
                    }
                    command => self.finish(Some(format!(
                        "Codex could not read {}.",
                        command_name(&command)
                    ))),
                }
                return;
            }
        };

        match command {
            ReadCommand::Status => {
                let thread = &result["thread"];
                let state = match thread["status"]["type"].as_str() {
                    Some("active") => "active",
                    Some("idle") => "idle",
                    Some("notLoaded") => "not loaded",
                    Some("systemError") => "system error",
                    _ => "unknown",
                };
                let model = safe_value(thread["model"].as_str()).unwrap_or("unavailable");
                let effort = safe_value(thread["reasoningEffort"].as_str()).unwrap_or("unset");
                let mode = if self.planning { "plan" } else { "default" };
                self.command_output(
                    "status",
                    format!(
                        "Thread · {state}\nModel · {model}\nReasoning · {effort}\nMode · {mode}"
                    ),
                );
                self.finish(None);
            }
            ReadCommand::Hooks => {
                let hooks: Vec<_> = result["data"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|entry| entry["hooks"].as_array().into_iter().flatten())
                    .collect();
                let enabled = hooks.iter().filter(|hook| hook["enabled"] == true).count();
                let disabled = hooks.len().saturating_sub(enabled);
                let untrusted = hooks
                    .iter()
                    .filter(|hook| {
                        hook["trustStatus"] == "untrusted" || hook["trustStatus"] == "modified"
                    })
                    .count();
                let mut by_event = BTreeMap::<String, usize>::new();
                for hook in &hooks {
                    if let Some(event) = safe_event(hook["eventName"].as_str()) {
                        *by_event.entry(event.to_owned()).or_default() += 1;
                    }
                }
                let mut lines = vec![format!(
                    "Hooks · {} configured · {enabled} enabled · {disabled} disabled",
                    hooks.len()
                )];
                let issues = result["data"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|entry| {
                        entry["errors"].as_array().map_or(0, Vec::len)
                            + entry["warnings"].as_array().map_or(0, Vec::len)
                    })
                    .sum::<usize>();
                if untrusted > 0 {
                    lines.push(format!("Untrusted or modified · {untrusted}"));
                }
                if issues > 0 {
                    lines.push(format!("Configuration issues · {issues}"));
                }
                lines.extend(
                    by_event
                        .into_iter()
                        .map(|(event, count)| format!("{event} · {count}")),
                );
                self.command_output("hooks", lines.join("\n"));
                self.finish(None);
            }
            ReadCommand::Permissions => {
                let profiles = result["data"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let allowed = profiles
                    .iter()
                    .filter(|profile| profile["allowed"] == true)
                    .count();
                let mut text = format!(
                    "Permission profiles · {} listed · {allowed} selectable under current requirements",
                    profiles.len()
                );
                if result["nextCursor"].is_string() {
                    text.push_str("\nShowing the first 50 profiles.");
                }
                text.push_str("\nThe app-server does not expose the selected profile here.");
                self.command_output("permissions", text);
                self.finish(None);
            }
            ReadCommand::Terminals => self.report_terminals(&result),
            ReadCommand::GoalPrompt => {
                self.report_goal(&self.item_id("goal-status"), &result["goal"]);
                self.finish(None);
            }
            ReadCommand::GoalControl(id) => self.report_goal(&id, &result["goal"]),
        }
    }

    fn report_terminals(&mut self, result: &Value) {
        let mut lines = Vec::new();
        for entry in result["data"].as_array().into_iter().flatten().take(50) {
            // Arguments can contain secrets. Only the executable, PID and
            // resource counters are useful in a durable conversation.
            let program = entry["command"]
                .as_str()
                .and_then(|s| s.split_whitespace().next())
                .and_then(|s| s.rsplit(['/', '\\']).next())
                .filter(|s| {
                    s.len() <= 64 && s.chars().all(|c| c.is_alphanumeric() || "-_.".contains(c))
                })
                .unwrap_or("terminal");
            let mut line = format!("- `{program}`");
            if let Some(pid) = entry["osPid"].as_u64() {
                line.push_str(&format!(" · PID {pid}"));
            }
            if let Some(rss) = entry["rssKb"].as_u64() {
                line.push_str(&format!(" · {} MiB", rss / 1024));
            }
            if let Some(cpu) = entry["cpuPercent"].as_f64() {
                line.push_str(&format!(" · {cpu:.1}% CPU"));
            }
            lines.push(line);
        }
        if result["nextCursor"].is_string() {
            lines.push("Showing the first 50 background terminals.".into());
        } else if lines.is_empty() {
            lines.push("No background terminals in this thread.".into());
        }
        self.emit(AgentEvent::Upsert {
            id: self.item_id("terminals"),
            body: ItemBody::Agent {
                text: lines.join("\n"),
                done: true,
            },
        });
        self.finish(None);
    }

    fn command_output(&self, name: &str, text: String) {
        self.emit(AgentEvent::Upsert {
            id: self.item_id(name),
            body: ItemBody::Agent { text, done: true },
        });
    }
}

fn command_name(command: &ReadCommand) -> &'static str {
    match command {
        ReadCommand::Status => "/status",
        ReadCommand::Hooks => "/hooks",
        ReadCommand::Permissions => "/permissions",
        ReadCommand::Terminals => "/ps",
        ReadCommand::GoalPrompt | ReadCommand::GoalControl(_) => "/goal status",
    }
}

fn safe_value(value: Option<&str>) -> Option<&str> {
    value.filter(|value| {
        !value.is_empty()
            && value.len() <= 96
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
    })
}

fn safe_event(event: Option<&str>) -> Option<&str> {
    const EVENTS: &[&str] = &[
        "preModelRequest",
        "postModelRequest",
        "preToolUse",
        "permissionRequest",
        "postToolUse",
        "preCompact",
        "postCompact",
        "sessionStart",
        "sessionEnd",
        "userPromptSubmit",
        "subagentStart",
        "subagentStop",
        "stop",
        "interrupt",
    ];
    event.filter(|event| EVENTS.contains(event))
}
