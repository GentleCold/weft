use serde_json::Value;
use weft_proto::Cli;

use super::{claude, codex, Launch};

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
            let home = codex::config_dir(launch);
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

/// Read the CLI's local suggestions without starting a model session.
pub async fn native_models(launch: &Launch) -> Vec<String> {
    let mut models = model(launch).await.into_iter().collect::<Vec<_>>();
    let mut add = |id: &str| {
        let id = id.trim();
        if !id.is_empty()
            && id.len() <= 512
            && !id.chars().any(char::is_control)
            && !models.iter().any(|m| m == id)
        {
            models.push(id.to_owned());
        }
    };
    match launch.cli {
        Cli::Claude => ["sonnet", "opus", "haiku"].into_iter().for_each(add),
        Cli::Codex => {
            use tokio::io::{AsyncReadExt, BufReader};
            let path = codex::config_dir(launch).join("models_cache.json");
            if let Ok(file) = tokio::fs::File::open(path).await {
                let mut bytes = Vec::new();
                if BufReader::new(file)
                    .take(4 << 20)
                    .read_to_end(&mut bytes)
                    .await
                    .is_ok()
                {
                    if let Ok(cache) = serde_json::from_slice::<Value>(&bytes) {
                        for row in cache["models"].as_array().into_iter().flatten().take(256) {
                            if row["visibility"] == "list" {
                                if let Some(slug) = row["slug"].as_str() {
                                    add(slug);
                                }
                            }
                        }
                    }
                }
            }
        }
        Cli::Agy => {
            if let Some(list) = launch
                .env
                .get("AGY_LLM_GATEWAY_MODELS")
                .cloned()
                .or_else(|| std::env::var("AGY_LLM_GATEWAY_MODELS").ok())
            {
                list.split(',').take(256).for_each(add);
            }
        }
    }
    models
}
