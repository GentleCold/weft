//! Side questions: a question about a session that the session itself never
//! sees. The CLI answers once from a copy of its conversation, without
//! changing anything, while the session carries on.
//!

use std::time::Duration;

use serde_json::{json, Value};
use weft_proto::Cli;

use super::rpc::Incoming;
use super::{claude, codex, Launch, Origin};

/// A side answer is short; a CLI that takes longer than this is stuck.
const LIMIT: Duration = Duration::from_secs(180);

/// Asks `text` of a copy of the CLI conversation `from`, or of a fresh
/// conversation when the session has none yet. Returns the answer as
/// Markdown.
pub async fn ask(launch: &Launch, from: Option<&Origin>, text: &str) -> Result<String, String> {
    let _activity = weft_common::release::ACTIVITY
        .try_read()
        .map_err(|_| "an update is in progress")?;
    let asking = async {
        match launch.cli {
            Cli::Claude => from_claude(launch, from, text).await,
            Cli::Codex => from_codex(launch, from, text).await,
            Cli::Agy => super::acp::side(launch, from, text).await,
        }
    };
    tokio::time::timeout(LIMIT, asking)
        .await
        .map_err(|_| "the CLI took too long to answer".to_string())?
        .map_err(|error| format!("{error:#}"))
}

/// One print-mode run on a fork that is never saved, with no tools.
async fn from_claude(launch: &Launch, from: Option<&Origin>, text: &str) -> anyhow::Result<String> {
    let mut args: Vec<String> = [
        "-p",
        text,
        "--output-format",
        "json",
        "--no-session-persistence",
        "--tools",
        "",
    ]
    .map(str::to_string)
    .to_vec();
    if let Some(model) = &launch.model {
        args.extend(["--model".to_string(), model.clone()]);
    }
    if let Some(effort) = launch.effort {
        args.extend(["--effort".to_string(), effort.name().to_string()]);
    }
    if let Some(origin) = from {
        args.extend(claude::copy_args(origin));
    }
    let mut child = claude::spawn(launch, args)?;
    // Print mode reads a piped stdin to its end before it starts.
    drop(child.stdin.take());
    let output = child.wait_with_output().await?;
    let result: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| anyhow::anyhow!("claude gave no answer"))?;
    let answer = result["result"].as_str().unwrap_or("").to_string();
    if result["is_error"] == true {
        anyhow::bail!("{answer}");
    }
    Ok(answer)
}

/// One turn on an ephemeral fork that may read but not write.
async fn from_codex(launch: &Launch, from: Option<&Origin>, text: &str) -> anyhow::Result<String> {
    let (args, env) = codex::provider_settings(launch);
    let mut rpc = codex::connect(launch, &args, &env).await?;
    let mut params = json!({
        "cwd": launch.cwd,
        "model": launch.model,
        "approvalPolicy": "never",
        "sandbox": "read-only",
        "ephemeral": true,
    });
    let opened = match from {
        Some(origin) => {
            codex::copy_params(&mut params, origin);
            // The fork's history is of no use here, only its id.
            params["excludeTurns"] = json!(true);
            rpc.call("thread/fork", params).await?
        }
        None => rpc.call("thread/start", params).await?,
    };
    let thread = opened["thread"]["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing thread id"))?;
    let input = json!([{ "type": "text", "text": text }]);
    let started = rpc
        .call(
            "turn/start",
            json!({ "threadId": thread, "input": input, "effort": launch.effort }),
        )
        .await?;
    let turn = started["turn"]["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing turn id"))?;
    let mut answer = String::new();
    loop {
        match rpc.next().await? {
            Incoming::Notification { method, params } if params["threadId"] == thread => {
                match method.as_str() {
                    "item/completed"
                        if params["turnId"] == turn && params["item"]["type"] == "agentMessage" =>
                    {
                        answer = params["item"]["text"].as_str().unwrap_or("").to_string();
                    }
                    "turn/completed" if params["turn"]["id"] == turn => {
                        anyhow::ensure!(
                            params["turn"]["status"] == "completed",
                            "{}",
                            params["turn"]["error"]["message"]
                                .as_str()
                                .unwrap_or("Codex did not complete the question.")
                        );
                        anyhow::ensure!(!answer.trim().is_empty(), "Codex gave no answer.");
                        return Ok(answer);
                    }
                    _ => {}
                }
            }
            Incoming::Request { id, method, .. } => rpc.refuse(id, &method).await?,
            _ => {}
        }
    }
}
