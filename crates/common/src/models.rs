//! Model discovery: asks the provider which models it serves.

use std::time::Duration;

use weft_proto::Provider;

/// Local provider endpoints and the daemon's forwarding door may use
/// cleartext HTTP. Their requests must never leave through an HTTP proxy.
pub fn local(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| {
        host.trim_end_matches('.') == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.to_canonical().is_loopback())
    })
}

/// Returns the ids from the provider's `GET /v1/models`, sorted.
///
/// Gateways that describe each model's endpoints get filtered down to models
/// with a chat-style endpoint, which drops image, audio and embedding models.
pub async fn list(provider: &Provider) -> anyhow::Result<Vec<String>> {
    let url = reqwest::Url::parse(&format!("{}/v1/models", provider.root()))?;
    let mut client = reqwest::Client::builder();
    if local(&url) {
        client = client.no_proxy();
    }
    let response = client
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("weft/{}", crate::VERSION))
        .build()?
        .get(url)
        .bearer_auth(&provider.api_key)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    let status = response.status();
    if !status.is_success() {
        anyhow::bail!("provider answered {status}");
    }
    let body: serde_json::Value = response.json().await.map_err(reqwest::Error::without_url)?;
    let entries = body["data"]
        .as_array()
        .or_else(|| body.as_array())
        .ok_or_else(|| anyhow::anyhow!("provider did not return a model list"))?;
    let mut ids: Vec<String> = entries
        .iter()
        .filter(|entry| match entry["endpoints"].as_array() {
            Some(endpoints) => endpoints
                .iter()
                .any(|e| matches!(e["type"].as_str(), Some("chat" | "responses"))),
            None => true,
        })
        .filter_map(|entry| entry["id"].as_str().map(str::to_string))
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}
