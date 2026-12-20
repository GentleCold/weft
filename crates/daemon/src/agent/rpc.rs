//! Line-delimited JSON-RPC over a child's stdio, as spoken by `codex
//! app-server` and by ACP agents.

use std::collections::VecDeque;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout};

use super::{pipes, write_line};

pub enum Incoming {
    /// The peer answered request `id`. `Err` carries its error object.
    Response {
        id: u64,
        result: Result<Value, Value>,
    },
    /// The peer asks something and waits for `respond`.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
}

pub struct Rpc {
    // Held so the process is killed when the adapter returns.
    _child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    next_id: u64,
    /// ACP wants `"jsonrpc": "2.0"` on every message; Codex leaves it out.
    tagged: bool,
    /// Messages read while waiting for a specific response.
    backlog: VecDeque<Incoming>,
}

impl Rpc {
    pub fn new(mut child: Child, tagged: bool) -> anyhow::Result<Self> {
        let (stdin, stdout) = pipes(&mut child)?;
        Ok(Self {
            _child: child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
            next_id: 0,
            tagged,
            backlog: VecDeque::new(),
        })
    }

    /// Sends a request and returns its id; the answer arrives through `next`.
    pub async fn request(&mut self, method: &str, params: Value) -> anyhow::Result<u64> {
        self.next_id += 1;
        let id = self.next_id;
        self.write(json!({ "id": id, "method": method, "params": params }))
            .await?;
        Ok(id)
    }

    /// Sends a request and waits for its answer. Anything else that arrives
    /// meanwhile is kept for `next`.
    pub async fn call(&mut self, method: &str, params: Value) -> anyhow::Result<Value> {
        let wanted = self.request(method, params).await?;
        loop {
            match self.read().await? {
                Incoming::Response { id, result } if id == wanted => {
                    return result
                        .map_err(|err| anyhow::anyhow!("{method} failed: {}", error_text(&err)));
                }
                other => self.backlog.push_back(other),
            }
        }
    }

    /// Consume notifications that complete a response, leaving other messages in order.
    pub fn take_notifications(&mut self, mut take: impl FnMut(&str, &Value) -> bool) {
        self.backlog.retain(|message| match message {
            Incoming::Notification { method, params } => !take(method, params),
            _ => true,
        });
    }

    /// Sends a notification. `Value::Null` sends it without `params`.
    pub async fn notify(&mut self, method: &str, params: Value) -> anyhow::Result<()> {
        let mut message = json!({ "method": method });
        if !params.is_null() {
            message["params"] = params;
        }
        self.write(message).await
    }

    pub async fn respond(&mut self, id: Value, result: Value) -> anyhow::Result<()> {
        self.write(json!({ "id": id, "result": result })).await
    }

    pub async fn refuse(&mut self, id: Value, method: &str) -> anyhow::Result<()> {
        let error = json!({ "code": -32601, "message": format!("{method} is not supported") });
        self.write(json!({ "id": id, "error": error })).await
    }

    /// The next message from the peer. Errors when the process has exited.
    /// Cancel safe: a line is either fully read or left in the pipe.
    pub async fn next(&mut self) -> anyhow::Result<Incoming> {
        match self.backlog.pop_front() {
            Some(message) => Ok(message),
            None => self.read().await,
        }
    }

    async fn read(&mut self) -> anyhow::Result<Incoming> {
        loop {
            let Some(line) = self.stdout.next_line().await? else {
                anyhow::bail!("the CLI exited");
            };
            let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let method = message["method"].as_str().map(str::to_string);
            let id = message.get("id").filter(|id| !id.is_null()).cloned();
            return Ok(match (method, id) {
                (Some(method), Some(id)) => Incoming::Request {
                    id,
                    method,
                    params: message["params"].take(),
                },
                (Some(method), None) => Incoming::Notification {
                    method,
                    params: message["params"].take(),
                },
                (None, Some(id)) => Incoming::Response {
                    id: id.as_u64().unwrap_or(0),
                    result: match message.get("error") {
                        Some(error) if !error.is_null() => Err(error.clone()),
                        _ => Ok(message["result"].take()),
                    },
                },
                (None, None) => continue,
            });
        }
    }

    async fn write(&mut self, mut message: Value) -> anyhow::Result<()> {
        if self.tagged {
            message["jsonrpc"] = json!("2.0");
        }
        write_line(&mut self.stdin, &message).await
    }
}

/// The readable part of a JSON-RPC error object.
pub fn error_text(error: &Value) -> String {
    error["message"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| error.to_string())
}
