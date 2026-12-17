//! Bounded binary IPC. Android posts JSON only.
use std::borrow::Cow;
use tauri::ipc::{InvokeBody, Request};

pub const LIMIT: usize = (1 << 20) + 16;

pub struct Chunk<'a> {
    pub id: &'a str,
    pub offset: u64,
    pub data: Cow<'a, [u8]>,
}

pub fn read<'a>(request: &'a Request<'_>) -> Result<Chunk<'a>, String> {
    let header = |key: &str| request.headers().get(key).and_then(|v| v.to_str().ok());
    let id = header("x-weft-id")
        .filter(|v| !v.is_empty() && v.len() <= 64)
        .ok_or("missing id")?;
    let offset = header("x-weft-offset")
        .and_then(|v| v.parse().ok())
        .ok_or("missing offset")?;
    let data = bytes(request, LIMIT)?;
    Ok(Chunk { id, offset, data })
}

pub fn bytes<'a>(request: &'a Request<'_>, limit: usize) -> Result<Cow<'a, [u8]>, String> {
    let data = match request.body() {
        InvokeBody::Raw(bytes) => Cow::Borrowed(bytes.as_slice()),
        InvokeBody::Json(value) if value.is_object() => {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let text = value
                .get("base64")
                .and_then(|v| v.as_str())
                .ok_or("expected bytes")?;
            if text.len() > limit.div_ceil(3) * 4 {
                return Err("unexpected chunk".into());
            }
            Cow::Owned(STANDARD.decode(text).map_err(|_| "invalid chunk")?)
        }
        // Tauri retries raw requests over postMessage when the custom
        // protocol is unavailable. Its fallback encodes bytes as numbers.
        InvokeBody::Json(value) => {
            let bytes = value
                .as_array()
                .filter(|a| a.len() <= limit)
                .ok_or("expected bytes")?;
            Cow::Owned(
                bytes
                    .iter()
                    .map(|v| {
                        v.as_u64()
                            .and_then(|n| u8::try_from(n).ok())
                            .ok_or("invalid byte")
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()?,
            )
        }
    };
    if data.is_empty() || data.len() > limit {
        return Err("unexpected chunk".into());
    }
    Ok(data)
}
