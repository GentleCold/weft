//! Exercise the actual supervisor binary with private, local pipes.
#![cfg(unix)]

use sha2::{Digest, Sha256};
use std::{os::unix::fs::MetadataExt, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

#[tokio::test]
async fn both_streams_close_when_the_daemon_control_pipe_is_lost() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let meta = path.metadata().unwrap();
    let node = (meta.dev(), meta.ino());
    #[derive(serde::Serialize)]
    struct Identity {
        path: std::path::PathBuf,
        node: (u64, u64),
    }
    let key = weft_common::relay::hex(&Sha256::digest(
        serde_json::to_vec(&Identity { path, node }).unwrap(),
    ));
    let argv = [
        "sh",
        "-c",
        "sleep 15 & echo ready; echo diagnostic >&2; wait",
    ];
    let mut child = Command::new(env!("CARGO_BIN_EXE_weftd"))
        .arg("supervise")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let request = serde_json::to_string(&(key, argv)).unwrap();
    input
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut errors = child.stderr.take().unwrap();
    timeout(Duration::from_secs(5), async {
        assert_eq!(output.next_line().await.unwrap().as_deref(), Some("ready"));
        drop(input);
        assert!(child.wait().await.unwrap().success());
        // Both fds are inherited by the background sleep. Waiting for EOF
        // catches killing just the shell while leaving the child alive.
        assert!(output.next_line().await.unwrap().is_none());
        let mut report = String::new();
        errors.read_to_string(&mut report).await.unwrap();
        assert_eq!(report, "diagnostic\n");
    })
    .await
    .unwrap();
}
