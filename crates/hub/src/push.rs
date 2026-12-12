//! Notices about sessions: how they are worded, and the push that carries
//! one to a phone whose app is not running. The push speaks ntfy's HTTP
//! interface: a POST to the topic's address with the text as the body and
//! the title in the `Title` header.

use std::time::Duration;

use base64::Engine;
use weft_proto::SessionState;

/// What a notice says. The text is in the language of the app's interface.
pub struct Notice {
    pub title: String,
    pub text: String,
}

impl Notice {
    /// The notice for a session of `bot` that reached `state`. `None` for a
    /// state that needs no look.
    pub fn about(title: &str, bot: &str, state: SessionState) -> Option<Self> {
        let what = match state {
            SessionState::Idle => "这一轮完成了",
            SessionState::NeedsInput => "在等你回应",
            SessionState::Error => "这一轮出错了",
            SessionState::Running => return None,
        };
        let title = if title.is_empty() { "新会话" } else { title };
        Some(Self {
            title: title.to_string(),
            text: format!("{bot} · {what}"),
        })
    }

    /// What `TestPush` sends.
    pub fn test() -> Self {
        Self {
            title: "Weft".to_string(),
            text: "推送地址可用。没有设备在用时，会话的提醒会发到这里。".to_string(),
        }
    }
}

/// The innermost reason of an error, which is the one that says what went
/// wrong: "connection refused" instead of "error sending request".
fn cause(err: &dyn std::error::Error) -> String {
    let mut inner = err;
    while let Some(source) = inner.source() {
        inner = source;
    }
    inner.to_string()
}

/// True for an address a push can be posted to.
pub fn is_address(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

/// Posts `notice` to the push address. The error never names the address:
/// with ntfy the topic in it is the only secret.
pub async fn post(url: &str, notice: &Notice) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| err.to_string())?;
    // RFC 2047, so a title in any script survives an HTTP header.
    let title = base64::engine::general_purpose::STANDARD.encode(&notice.title);
    let response = client
        .post(url)
        .header("Title", format!("=?UTF-8?B?{title}?="))
        .body(notice.text.clone())
        .send()
        .await
        .map_err(|err| format!("the push address cannot be reached: {}", cause(&err)))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the push address answered {status}"));
    }
    Ok(())
}
