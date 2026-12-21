//! Small independent frames keep large drafts from monopolizing the tunnel.
//! The reconstructed command follows the same checks as a single frame.

use anyhow::ensure;
use flate2::{Decompress, FlushDecompress, Status};
use weft_proto::{ClientToDaemon as Command, CommandLane, MachineQuery, Transfer};

const DIRECT_LIMIT: usize = weft_proto::PROMPT_LIMIT + 4096;

/// Only these three operations carry raw bytes. Parse the header first
/// so that neither command text nor untrusted metadata can choose a lane
/// for a binary payload. Newlines inside the bytes have no special meaning.
pub(super) fn decode(frame: &[u8], binary: bool) -> anyhow::Result<Command> {
    let (header, payload) = if binary {
        let end = frame
            .iter()
            .take(weft_proto::UPLOAD_HEADER + 1)
            .position(|&byte| byte == b'\n')
            .ok_or_else(|| anyhow::anyhow!("missing upload header"))?;
        let payload = &frame[end + 1..];
        ensure!(payload.len() <= weft_proto::UPLOAD_PART, "part too large");
        (&frame[..end], Some(payload))
    } else {
        ensure!(frame.len() <= DIRECT_LIMIT, "direct command too large");
        (frame, None)
    };
    let mut command: Command = serde_json::from_slice(header)?;
    let target = match &mut command {
        Command::Upload { part, .. } => Some((&mut part.data, part.size == 0 && part.offset == 0)),
        Command::CommandPart { data, .. }
        | Command::Ask {
            query:
                MachineQuery::Archive {
                    action: Transfer::Write { data, .. },
                    ..
                }
                | MachineQuery::ProjectTransfer {
                    action: Transfer::Write { data, .. },
                    ..
                },
            ..
        } => Some((data, false)),
        _ => None,
    };
    match (target, payload) {
        (Some((data, empty)), Some(bytes)) if empty == bytes.is_empty() => {
            data.extend_from_slice(bytes)
        }
        (None, None) => (),
        _ => anyhow::bail!("unexpected upload payload"),
    }
    Ok(command)
}

pub async fn append(
    buffer: &mut Vec<u8>,
    lane: CommandLane,
    offset: usize,
    data: &[u8],
    last: bool,
    compressed: bool,
) -> Result<Option<Command>, ()> {
    let limit = match lane {
        CommandLane::Archive => weft_proto::INDEX_REQUEST_LIMIT,
        _ => DIRECT_LIMIT,
    };
    if offset == 0 {
        buffer.clear();
    }
    if offset != buffer.len()
        || data.is_empty()
        || data.len() > weft_proto::UPLOAD_PART
        || data.len() > limit.saturating_sub(offset)
    {
        return Err(());
    }
    buffer.extend_from_slice(data);
    if !last {
        return Ok(None);
    }
    let bytes = std::mem::take(buffer);
    tokio::task::spawn_blocking(move || {
        let bytes = if compressed {
            let mut decoder = Decompress::new(true);
            let mut plain = Vec::with_capacity(limit + 1);
            let status = decoder
                .decompress_vec(&bytes, &mut plain, FlushDecompress::Finish)
                .map_err(|_| ())?;
            if status != Status::StreamEnd
                || decoder.total_in() != bytes.len() as u64
                || plain.len() > limit
            {
                return Err(());
            }
            plain
        } else {
            bytes
        };
        let command = serde_json::from_slice(&bytes).map_err(|_| ())?;
        let expected = match &command {
            Command::Prompt { .. }
            | Command::Draft { .. }
            | Command::ChangeFiles { .. }
            | Command::Retired { .. }
            | Command::Request { query: weft_proto::Query::Stash { .. }, .. }
            | Command::TermInput { .. } => CommandLane::Bulk,
            Command::Respond { .. } => CommandLane::Interactive,
            // Never let a wrapped upload bypass the write queue's byte limit.
            Command::Ask {
                query: MachineQuery::Archive { action, .. } | MachineQuery::ProjectTransfer { action, .. },
                ..
            } if matches!(action, Transfer::PrepareArchive { .. } | Transfer::Prepare { .. }
                | Transfer::Receive { .. } | Transfer::Finish { .. } | Transfer::CheckArchive { .. }
                | Transfer::CheckProject { .. }) =>
                CommandLane::Archive,
            _ => return Err(()),
        };
        if expected != lane {
            return Err(());
        }
        Ok(Some(command))
    })
    .await
    .map_err(|_| ())?
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use flate2::{write::ZlibEncoder, Compression};

    use super::*;

    #[test]
    fn retired_requests_keep_their_receipt_but_discard_the_payload() {
        let input = br#"{"type":"edit_note","request_id":"k","change":{"insert":"old"}}"#;
        assert!(
            matches!(decode(input, false), Ok(Command::Retired { request_id }) if request_id=="k")
        );
        for kind in ["note", "article"] {
            let query: weft_proto::Query =
                serde_json::from_value(serde_json::json!({"kind":kind})).unwrap();
            assert!(matches!(query, weft_proto::Query::Retired));
        }
        assert!(matches!(
            serde_json::from_str::<MachineQuery>(r#"{"kind":"notes"}"#),
            Ok(MachineQuery::Retired)
        ));
    }

    #[test]
    fn only_upload_headers_accept_binary_and_only_empty_files_can_be_empty() {
        let part = br#"{"type":"command_part","request_id":"r","lane":"bulk","offset":0,"last":true,"compressed":false}"#;
        let upload = br#"{"type":"upload","request_id":"r","session_id":"s","part":{"id":"i","name":"x","size":0,"offset":0}}"#;
        let write = br#"{"type":"ask","request_id":"r","query":{"kind":"archive","index":"i","action":{"step":"write","id":"i","offset":0}}}"#;
        let ping = br#"{"type":"ping"}"#;
        let frame = |head: &[u8], bytes: &[u8]| [head, b"\n", bytes].concat();
        let body = [0, 10, 255, 92, 13, 10];
        for header in [part.as_slice(), upload, write] {
            assert!(decode(header, false).is_err());
            assert!(decode(header, true).is_err());
        }
        assert!(decode(ping, false).is_ok());
        assert!(decode(&frame(ping, &body), true).is_err());
        assert!(decode(&frame(upload, &[]), true).is_ok());
        assert!(decode(&frame(upload, &body), true).is_err());
        assert!(decode(&frame(write, &[]), true).is_err());
        assert!(decode(&frame(part, &[]), true).is_err());
        assert!(
            matches!(decode(&frame(part, &body), true), Ok(Command::CommandPart {data, ..}) if data == body)
        );
        assert!(
            matches!(decode(&frame(write, &body), true), Ok(Command::Ask{query:MachineQuery::Archive{action:Transfer::Write{data,..},..},..}) if data == body)
        );
        let mut header = part.to_vec();
        header.resize(weft_proto::UPLOAD_HEADER, b' ');
        let mut large = vec![0; weft_proto::UPLOAD_PART];
        assert!(decode(&frame(&header, &large), true).is_ok());
        header.push(b' ');
        assert!(decode(&frame(&header, &large), true).is_err());
        large.push(0);
        assert!(decode(&frame(part, &large), true).is_err());
    }

    #[tokio::test]
    async fn archive_indexes_have_a_separate_limit_and_cannot_wrap_writes() {
        use CommandLane::*;
        let request = Command::Ask {
            request_id: "a".into(),
            query: MachineQuery::Archive {
                index: "index".into(),
                action: Transfer::PrepareArchive {
                    space: r#"{"example":"index"}"#.repeat(120_000),
                },
            },
        };
        let json = serde_json::to_vec(&request).unwrap();
        assert!(json.len() > DIRECT_LIMIT);
        assert!(decode(&json, false).is_err());
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&json).unwrap();
        let data = encoder.finish().unwrap();
        let (start, end) = data.split_at(data.len() / 2);
        let mut buffer = Vec::new();
        assert!(append(&mut buffer, Archive, 0, start, false, true)
            .await
            .unwrap()
            .is_none());
        let command = append(&mut buffer, Archive, start.len(), end, true, true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_vec(&command).unwrap(), json);
        for lane in [Bulk, Interactive] {
            assert!(append(&mut buffer, lane, 0, &data, true, true)
                .await
                .is_err());
        }
        let write = br#"{"type":"ask","request_id":"w","query":{"kind":"archive","index":"i","action":{"step":"write","id":"i","offset":0}}}"#;
        assert!(serde_json::from_slice::<Command>(write).is_ok());
        for lane in [Archive, Bulk, Interactive] {
            for message in [write.as_slice(), br#"{"type":"ping"}"#] {
                assert!(append(&mut buffer, lane, 0, message, true, false)
                    .await
                    .is_err());
            }
        }
    }
}
