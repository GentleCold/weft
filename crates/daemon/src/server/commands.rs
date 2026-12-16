//! Small independent frames keep large drafts from monopolizing the tunnel.
//! The reconstructed command follows the same checks as a single frame.

use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{Decompress, FlushDecompress, Status};
use weft_proto::ClientToDaemon as Command;

const LIMIT: usize = weft_proto::PROMPT_LIMIT + 4096;

pub async fn append(
    buffer: &mut Vec<u8>,
    interactive: bool,
    offset: usize,
    data: &str,
    last: bool,
    compressed: bool,
) -> Result<Option<Command>, ()> {
    if offset == 0 {
        buffer.clear();
    }
    if offset != buffer.len() || data.is_empty() || data.len() > 64 * 1024 {
        return Err(());
    }
    STANDARD.decode_vec(data, buffer).map_err(|_| ())?;
    if buffer.len() > LIMIT {
        return Err(());
    }
    if !last {
        return Ok(None);
    }
    let bytes = std::mem::take(buffer);
    tokio::task::spawn_blocking(move || {
        let bytes = if compressed {
            let mut decoder = Decompress::new(true);
            let mut plain = Vec::with_capacity(LIMIT + 1);
            let status = decoder
                .decompress_vec(&bytes, &mut plain, FlushDecompress::Finish)
                .map_err(|_| ())?;
            if status != Status::StreamEnd
                || decoder.total_in() != bytes.len() as u64
                || plain.len() > LIMIT
            {
                return Err(());
            }
            plain
        } else {
            bytes
        };
        let command = serde_json::from_slice(&bytes).map_err(|_| ())?;
        match command {
            Command::Prompt { .. }
            | Command::Draft { .. }
            | Command::ChangeFiles { .. }
            | Command::EditNote { .. }
            | Command::TermInput { .. }
                if !interactive =>
            {
                Ok(Some(command))
            }
            Command::Side { .. } | Command::Respond { .. } if interactive => Ok(Some(command)),
            _ => Err(()),
        }
    })
    .await
    .map_err(|_| ())?
}
