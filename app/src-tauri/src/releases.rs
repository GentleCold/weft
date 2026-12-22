//! The WebView can request a version, never a URL. Discovery is independent
//! of the Hub connection and does not authorize installation.
use std::time::Duration;

use semver::Version;

const REPO: &str = env!("CARGO_PKG_REPOSITORY");
const INVALID: &str = "Invalid release metadata.";

fn stable(text: &str) -> Result<Version, String> {
    Version::parse(text)
        .ok()
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
        .ok_or_else(|| INVALID.into())
}

pub fn client() -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20));
    // Use the same roots as the socket transport. Android's platform
    // verifier would require a separate JVM integration.
    #[cfg(target_os = "android")]
    let builder = builder.tls_backend_preconfigured(
        rustls::ClientConfig::builder_with_provider(
            rustls::crypto::aws_lc_rs::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(rustls::RootCertStore::from_iter(
            webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
        ))
        .with_no_client_auth(),
    );
    builder.build().map_err(|e| e.to_string())
}

pub async fn fetch(
    request: reqwest::RequestBuilder,
    limit: usize,
    report: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, String> {
    let response = request
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    bounded(response, limit, report).await
}

async fn bounded(
    response: reqwest::Response,
    limit: usize,
    mut report: impl FnMut(u64, Option<u64>),
) -> Result<Vec<u8>, String> {
    let error = |e: reqwest::Error| e.without_url().to_string();
    let mut response = response.error_for_status().map_err(error)?;
    let size = response.content_length();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(error)? {
        if chunk.len() > limit - bytes.len() {
            return Err("Release download too large.".into());
        }
        bytes.extend_from_slice(&chunk);
        report(bytes.len() as u64, size);
    }
    Ok(bytes)
}

fn manifest_version(bytes: &[u8]) -> Result<Version, String> {
    let json: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let version = json["version"].as_str().ok_or(INVALID)?;
    stable(version.strip_prefix('v').unwrap_or(version))
}

/// Return the highest confirmed version and any newer hints that could
/// not be checked. Separate invalid responses from network failures so
/// an unverified hint cannot promote a malformed manifest.
#[tauri::command]
pub async fn check_app_update(
    announced: Vec<String>,
) -> Result<(Option<String>, Vec<String>, Vec<String>), String> {
    let client = client()?;
    let request = |url: String| {
        client
            .get(url)
            .header(reqwest::header::CACHE_CONTROL, "no-cache")
    };
    let url = format!("{REPO}/releases/latest/download/latest.json");
    let latest = fetch(request(url), 64 << 10, |_, _| {})
        .await
        .and_then(|bytes| manifest_version(&bytes));

    // A cached latest redirect can trail a real release. Check the small,
    // bounded set of pinned manifests in parallel, newest first.
    let candidates = announced
        .iter()
        .take(4)
        .filter_map(|v| stable(v).ok())
        .filter(|v| latest.as_ref().ok().is_none_or(|release| v > release))
        .collect::<std::collections::BTreeSet<_>>();
    let checks = candidates.iter().rev().map(|candidate| async move {
        let url = asset(&candidate.to_string(), "latest.json");
        let response = request(url).send().await.ok()?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Some(Ok(false));
        }
        let bytes = bounded(response, 64 << 10, |_, _| {}).await.ok()?;
        Some(match manifest_version(&bytes) {
            Ok(version) if &version == candidate => Ok(true),
            _ => Err(INVALID),
        })
    });
    let results = futures_util::future::join_all(checks).await;
    let mut unavailable = Vec::new();
    let mut invalid = Vec::new();
    for (candidate, result) in candidates.into_iter().rev().zip(results) {
        match result {
            Some(Ok(true)) => return Ok((Some(candidate.to_string()), unavailable, invalid)),
            Some(Ok(false)) => {}
            Some(Err(_)) => invalid.push(candidate.to_string()),
            None => unavailable.push(candidate.to_string()),
        }
    }
    // Even when the latest redirect fails, keep confirmed 404s distinct
    // from hints that could not be checked.
    Ok((latest.ok().map(|v| v.to_string()), unavailable, invalid))
}

#[cfg(not(target_os = "ios"))]
pub fn require_upgrade(app: &tauri::AppHandle, version: &str) -> Result<(), String> {
    if stable(version)? <= app.package_info().version {
        return Err("Select a newer release.".into());
    }
    Ok(())
}

pub fn asset(version: &str, name: &str) -> String {
    format!("{REPO}/releases/download/v{version}/{name}")
}

#[cfg(not(target_os = "ios"))]
pub fn progress(channel: tauri::ipc::Channel<f64>) -> impl FnMut(u64, Option<u64>) {
    let mut percent = 0;
    move |received, size| {
        if let Some(total) = size.filter(|n| *n > 0) {
            let next = (100 * received / total).min(100);
            if next > percent {
                percent = next;
                let _ = channel.send(next as f64 / 100.0);
            }
        }
    }
}

#[cfg(not(target_os = "ios"))]
pub fn signature(
    encoded: &str,
    name: &str,
    version: &str,
) -> Result<minisign_verify::Signature, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let decoded = STANDARD.decode(encoded.trim()).map_err(|_| INVALID)?;
    let signature =
        minisign_verify::Signature::decode(std::str::from_utf8(&decoded).map_err(|_| INVALID)?)
            .map_err(|_| INVALID)?;
    let comment = signature.trusted_comment();
    let field = |key: &str| comment.split('\t').find_map(|v| v.strip_prefix(key));
    if field("file:") != Some(name) || field("version:") != Some(version) {
        return Err(INVALID.into());
    }
    Ok(signature)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_manifests_must_name_a_stable_version() {
        let expected = stable("0.1.32").unwrap();
        assert_eq!(
            manifest_version(br#"{"version":"v0.1.32"}"#).unwrap(),
            expected
        );
        assert_ne!(
            manifest_version(br#"{"version":"0.1.31"}"#).unwrap(),
            expected
        );
        for text in ["", "{}", r#"{"version":32}"#, r#"{"version":"0.1.32-rc"}"#] {
            assert!(manifest_version(text.as_bytes()).is_err());
        }
    }

    #[test]
    fn versions_are_stable_and_ordered_across_skipped_releases() {
        assert!(stable("0.1.32").unwrap() > stable("0.1.9").unwrap());
        for bad in [
            "0.1",
            "0.01.2",
            "1.0.0-rc",
            "1.0.0+1",
            "1.0.0/other",
            "../1.0.0",
        ] {
            assert!(stable(bad).is_err());
        }
    }
}
