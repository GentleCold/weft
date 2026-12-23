//! One explicit account read. No thread, project settings, model prompt or saved provider.
use std::process::Stdio;
use std::time::Duration;

use anyhow::{ensure, Context};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use weft_proto::{Cli, QuotaWindow};

use super::{codex, pipes, write_line, PROVIDER_KEYS};

pub(crate) async fn read(
    cli: Cli,
    config: &crate::session::Config,
    project: Option<&str>,
    worktree: Option<&str>,
    checkout: Option<&weft_proto::ExistingWorktree>,
) -> anyhow::Result<Vec<QuotaWindow>> {
    ensure!(checkout.is_none() || project.is_some() && worktree.is_none());
    let _active = weft_common::release::ACTIVITY.try_read()?;
    tokio::time::timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir()?;
        let mut command = Command::new(cli.binary());
        command
            .current_dir(dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for key in PROVIDER_KEYS {
            command.env_remove(key);
        }
        // Match the selected native login without loading the project's hooks,
        // executable overrides, or any provider configuration.
        if let Some(key) = super::home_key(cli) {
            let (cwd, env) = match (project, worktree) {
                (None, None) => (
                    dirs::home_dir().context("missing home")?,
                    Default::default(),
                ),
                (Some(id), tree) => {
                    let resolved;
                    let path = if let Some(thread) = tree {
                        let spec = config
                            .available_session(thread, true)
                            .map_err(anyhow::Error::msg)?;
                        ensure!(spec.project_id == id && spec.worktree.is_some());
                        &spec.cwd
                    } else {
                        let project = config
                            .projects
                            .iter()
                            .find(|p| p.id == id)
                            .context("unknown project")?;
                        if let Some(tree) = checkout {
                            resolved = crate::worktree::selected(
                                project,
                                config,
                                &weft_proto::WorktreeSource::Existing(tree.clone()),
                                &tree.branch,
                            )
                            .await
                            .map_err(anyhow::Error::msg)?
                            .0
                            .cwd;
                            &resolved
                        } else {
                            &project.cwd
                        }
                    };
                    let cwd = crate::workspace::expand_home(path);
                    let env = config
                        .profiles
                        .env_at(None, &cwd)
                        .map_err(anyhow::Error::msg)?;
                    (cwd, env)
                }
                _ => anyhow::bail!("missing project"),
            };
            if let Some(home) = super::env_dir(&cwd, &env, key) {
                command.env(key, home);
            }
        }
        let data = match cli {
            Cli::Codex => {
                let child = command
                    .args(["app-server", "-c", r#"model_provider="openai""#])
                    .spawn()?;
                let mut rpc = codex::initialize(child).await?;
                rpc.call(
                    "account/rateLimits/read",
                    json!({"excludeResetCreditDetails":true}),
                )
                .await?
            }
            Cli::Claude => claude(&mut command).await?,
            Cli::Agy => {
                let mut child = command
                    .args(["usage", "--json"])
                    .stdin(Stdio::null())
                    .spawn()?;
                let mut bytes = Vec::new();
                child
                    .stdout
                    .take()
                    .context("missing stdout")?
                    .take(1 << 20)
                    .read_to_end(&mut bytes)
                    .await?;
                ensure!(bytes.len() < 1 << 20 && child.wait().await?.success());
                serde_json::from_slice(&bytes)?
            }
        };
        Ok(windows(cli, &data))
    })
    .await?
}

async fn claude(command: &mut Command) -> anyhow::Result<Value> {
    let mut child = command
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--setting-sources",
            "user",
            "--settings",
            r#"{"disableAllHooks":true}"#,
        ])
        .envs(super::claude::MANAGED_ENV)
        .spawn()?;
    let (mut stdin, stdout) = pipes(&mut child)?;
    let mut lines = BufReader::new(stdout.take(4 << 20)).lines();
    for (id, request) in [
        ("init", json!({"subtype":"initialize"})),
        (
            "quota",
            json!({"subtype":"get_usage", "skip_behaviors":true}),
        ),
    ] {
        write_line(
            &mut stdin,
            &json!({"type":"control_request","request_id":id,"request":request}),
        )
        .await?;
        loop {
            let line = lines.next_line().await?.context("missing usage response")?;
            let mut message: Value = serde_json::from_str(&line)?;
            if message["type"] != "control_response" || message["response"]["request_id"] != id {
                continue;
            }
            let response = &mut message["response"];
            ensure!(response["subtype"] == "success");
            if id == "quota" {
                return Ok(response["response"].take());
            }
            break;
        }
    }
    unreachable!()
}

fn label(value: &Value) -> &str {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| s.len() <= 96 && !s.contains(char::is_control))
        .unwrap_or("")
}

fn reset(value: &Value) -> Option<i64> {
    let time = value.as_str()?.parse::<jiff::Timestamp>().ok()?;
    Some(time.as_millisecond())
}

fn windows(cli: Cli, data: &Value) -> Vec<QuotaWindow> {
    let mut rows = Vec::new();
    let mut add =
        |name: &str, minutes: Option<u32>, percent: Option<f64>, amount: Option<u64>, resets_at| {
            let percent = percent.filter(|v| (0.0..=100.0).contains(v));
            if percent.is_none() && amount.is_none() {
                return;
            }
            let row = QuotaWindow {
                label: name.to_owned(),
                minutes,
                remaining_percent: percent,
                remaining_amount: amount,
                resets_at,
            };
            if rows.len() < 32 && !rows.contains(&row) {
                rows.push(row);
            }
        };
    match cli {
        Cli::Codex => {
            let limits = &data["rateLimits"];
            for bucket in std::iter::once(limits).chain(
                data["rateLimitsByLimitId"]
                    .as_object()
                    .into_iter()
                    .flat_map(|map| map.values()),
            ) {
                let name = match label(&bucket["limitName"]) {
                    "" => label(&bucket["limitId"]),
                    name => name,
                };
                for key in ["primary", "secondary"] {
                    let window = &bucket[key];
                    add(
                        name,
                        window["windowDurationMins"]
                            .as_u64()
                            .and_then(|v| u32::try_from(v).ok())
                            .filter(|v| *v > 0),
                        window["usedPercent"].as_f64().map(|v| 100.0 - v),
                        None,
                        window["resetsAt"]
                            .as_i64()
                            .and_then(|v| v.checked_mul(1000)),
                    );
                }
            }
        }
        Cli::Claude => {
            if data["rate_limits_available"] == false {
                return rows;
            }
            let limits = &data["rate_limits"];
            let mut window = |name: &str, minutes, item: &Value| {
                let Some(used) = item["utilization"].as_f64() else {
                    return;
                };
                let used = if used >= 100.0 {
                    100.0
                } else {
                    item["utilization_precise"].as_f64().unwrap_or(used)
                };
                add(
                    name,
                    Some(minutes),
                    Some(100.0 - used),
                    None,
                    reset(&item["resets_at"]),
                );
            };
            for (key, name, minutes) in [
                ("five_hour", "", 300),
                ("seven_day", "", 10080),
                ("seven_day_opus", "Opus", 10080),
                ("seven_day_sonnet", "Sonnet", 10080),
                ("seven_day_oauth_apps", "OAuth", 10080),
            ] {
                window(name, minutes, &limits[key]);
            }
            for item in limits["model_scoped"].as_array().into_iter().flatten() {
                window(label(&item["display_name"]), 10080, item);
            }
        }
        Cli::Agy => {
            for group in data["groups"].as_array().into_iter().flatten() {
                for bucket in group["buckets"].as_array().into_iter().flatten() {
                    if bucket["disabled"] == true {
                        continue;
                    }
                    let mut labels = Vec::new();
                    for part in [&group["name"], &bucket["name"], &bucket["window"]] {
                        let text = label(part);
                        if !text.is_empty() && !labels.contains(&text) {
                            labels.push(text);
                        }
                    }
                    add(
                        &labels.join(" · "),
                        None,
                        bucket["remaining_fraction"].as_f64().map(|v| v * 100.0),
                        bucket["remaining_amount"]
                            .as_u64()
                            .filter(|v| *v <= 9_007_199_254_740_991),
                        reset(&bucket["reset_time"]),
                    );
                }
            }
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_converts_used_windows_once_and_omits_account_metadata() {
        let main = json!({"limitId":"codex","primary":{"usedPercent":24,"windowDurationMins":300,
            "resetsAt":1900000000},"secondary":{"usedPercent":100,"windowDurationMins":10080}});
        let rows = windows(
            Cli::Codex,
            &json!({"accountId":"private","rateLimits":main,
            "rateLimitsByLimitId":{"codex":main,"other":{"limitName":"Other","primary":{"usedPercent":0}}}}),
        );
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].remaining_percent, Some(76.0));
        assert_eq!(rows[0].resets_at, Some(1_900_000_000_000));
        assert_eq!(rows[1].remaining_percent, Some(0.0));
        assert_eq!(rows[2].remaining_percent, Some(100.0));
        assert!(!serde_json::to_string(&rows).unwrap().contains("private"));
    }

    #[test]
    fn claude_uses_plan_limits_not_the_session_context() {
        let data = json!({"session":{"total_cost_usd": 3},"rate_limits_available":true,
            "rate_limits":{"five_hour":{"utilization":51,"utilization_precise":51.5,
                "resets_at":"2030-03-17T17:46:40Z"},"seven_day":{"utilization":null},
                "seven_day_opus":{"utilization":100},"model_scoped":[{"display_name":"Model","utilization":5}]}});
        let rows = windows(Cli::Claude, &data);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].remaining_percent, Some(48.5));
        assert_eq!(rows[0].resets_at, Some(1_900_000_000_000));
        assert_eq!(rows[1].label, "Opus");
        assert_eq!(rows[2].minutes, Some(10080));
        assert!(windows(Cli::Claude, &json!({"rate_limits":null})).is_empty());
    }

    #[test]
    fn agy_preserves_amount_only_buckets_and_skips_disabled_or_invalid_data() {
        let rows = windows(
            Cli::Agy,
            &json!({"groups":[{"name":"Group","buckets":[
                {"name":"Fast","window":"Weekly","remaining_fraction":0.25, "reset_time":"2030-03-17T17:46:40Z"},
                {"name":"Credits","remaining_amount":0},{"name":"Hidden","disabled":true,"remaining_amount":4},
                {"remaining_fraction":2.0},{"remaining_fraction":null}
            ]}]}),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].label, "Group · Fast · Weekly");
        assert_eq!(rows[0].remaining_percent, Some(25.0));
        assert_eq!(rows[0].resets_at, Some(1_900_000_000_000));
        assert_eq!(rows[1].remaining_amount, Some(0));
        assert_eq!(rows[1].remaining_percent, None);
    }
}
