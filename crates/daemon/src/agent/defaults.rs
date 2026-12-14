use std::path::PathBuf;

use serde_json::Value;
use weft_proto::Cli;

use super::{claude, Launch};

pub async fn model(launch: &Launch) -> Option<String> {
    let env = |name: &str| {
        launch
            .env
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok())
    };
    let configured = match launch.cli {
        Cli::Claude => {
            let mut model = env("ANTHROPIC_MODEL");
            for path in [
                claude::config_dir(launch).join("settings.json"),
                launch.cwd.join(".claude/settings.json"),
                launch.cwd.join(".claude/settings.local.json"),
            ] {
                if let Ok(text) = tokio::fs::read_to_string(path).await {
                    if let Ok(config) = serde_json::from_str::<Value>(&text) {
                        if let Some(name) = config["env"]["ANTHROPIC_MODEL"]
                            .as_str()
                            .or(config["model"].as_str())
                        {
                            model = Some(name.to_string());
                        }
                    }
                }
            }
            model?
        }
        Cli::Codex => {
            let home = env("CODEX_HOME")
                .map(PathBuf::from)
                .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))?;
            let text = tokio::fs::read_to_string(home.join("config.toml"))
                .await
                .ok()?;
            let config: Value = toml::from_str(&text).ok()?;
            let profile = config["profile"]
                .as_str()
                .and_then(|name| config["profiles"][name]["model"].as_str());
            profile.or(config["model"].as_str())?.to_string()
        }
        Cli::Agy => env("AGY_LLM_GATEWAY_MODELS")?
            .split(',')
            .next()?
            .to_string(),
    };
    let model = configured.trim();
    (!model.is_empty()).then(|| model.to_string())
}
