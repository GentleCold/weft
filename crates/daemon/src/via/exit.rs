//! The exit accepts only a registered destination. It streams the request
//! directly to that provider and returns the answer as it arrives.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use axum::http::header;
use futures_util::{stream, SinkExt, StreamExt};
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore, SemaphorePermit};
use tokio::task::JoinHandle;
use tokio::time::{timeout, timeout_at, Instant};
use weft_common::release::ACTIVITY;
use weft_common::VERSION;
use weft_proto::{DaemonToExit as Ask, ExitToDaemon as Answer, Payload, ProviderError};

use super::{
    carried, chunk, credit, encode, pack, restore, BATCH, CHUNK, FRAME_LIMIT, IDLE_LIMIT, REQUESTS,
    TICK, WINDOW, WRITE_LIMIT,
};
use crate::access::Grants;
use crate::server::Server;
use crate::session::Config;

const CONNECT_LIMIT: Duration = Duration::from_secs(15);
const GATHER: Duration = Duration::from_millis(20);
const HEADER_LEAD: Duration = Duration::from_millis(2);
static SLOTS: Semaphore = Semaphore::const_new(REQUESTS);

// Keep a place for every caller's terminal reply. Sharing one FIFO ensures
// that a timeout can never pass its own response headers or body chunks.
type Frame = (String, Option<OwnedSemaphorePermit>);

#[derive(Clone)]
struct Out {
    queue: mpsc::Sender<Frame>,
    data: Arc<Semaphore>,
}

impl Out {
    fn new() -> (Self, mpsc::Receiver<Frame>) {
        let (queue, receiver) = mpsc::channel(2 * REQUESTS);
        let data = Arc::new(Semaphore::new(REQUESTS));
        (Self { queue, data }, receiver)
    }

    async fn send(&self, text: String) -> Result<(), ProviderError> {
        let slot = self
            .data
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ProviderError::Interrupted)?;
        self.queue
            .send((text, Some(slot)))
            .await
            .map_err(|_| ProviderError::Interrupted)
    }

    async fn end(&self, id: String, error: Option<ProviderError>) -> anyhow::Result<()> {
        let text = encode(&Answer::End { id, error })?;
        self.queue
            .send((text, None))
            .await
            .map_err(|_| anyhow::anyhow!("provider tunnel closed"))
    }
}

#[derive(Clone)]
struct Clients {
    local: reqwest::Client,
    remote: reqwest::Client,
}

impl Clients {
    fn new() -> reqwest::Result<Self> {
        let builder = || {
            reqwest::Client::builder()
                .connect_timeout(CONNECT_LIMIT)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
        };
        Ok(Self {
            // An environment proxy must never see a loopback provider's
            // plaintext traffic or keep a cancelled upload alive.
            local: builder().no_proxy().build()?,
            remote: builder().build()?,
        })
    }
}

pub async fn serve(
    mut socket: WebSocket,
    server: Arc<Server>,
    refused: Option<String>,
    token: String,
    mut permissions: watch::Receiver<Grants>,
) -> anyhow::Result<()> {
    if let Some(reason) = refused {
        let text = encode(&Answer::Rejected { reason })?;
        timeout(WRITE_LIMIT, socket.send(Message::Text(text.into()))).await??;
        return Ok(());
    }
    let client = Clients::new()?;
    let (mut sink, mut stream) = socket.split();
    let (out, mut outbox) = Out::new();
    let welcome = encode(&Answer::Welcome {
        version: VERSION.to_string(),
    })?;
    let writer = async {
        timeout(WRITE_LIMIT, sink.send(Message::Text(welcome.into()))).await??;
        while let Some((text, slot)) = outbox.recv().await {
            drop(slot);
            timeout(WRITE_LIMIT, sink.send(Message::Text(text.into()))).await??;
        }
        Ok(())
    };
    let reader = async {
        let mut running: HashMap<String, Request> = HashMap::new();
        let mut tick = tokio::time::interval_at(Instant::now() + TICK, TICK);
        let mut heard = Instant::now();
        loop {
            let message = tokio::select! {
                _ = tick.tick() => {
                    if heard.elapsed() >= IDLE_LIMIT && running.is_empty() {
                        break;
                    }
                    for (id, request) in running.extract_if(|_, request| request.expired()) {
                        if request.cancel().await {
                            out.end(id, Some(ProviderError::Timeout)).await?;
                        }
                    }
                    continue;
                }
                message = stream.next() => match message {
                    Some(Ok(message)) => message,
                    _ => break,
                },
            };
            let text = match message {
                Message::Text(text) if text.len() <= FRAME_LIMIT => text,
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => break,
            };
            heard = Instant::now();
            let Ok(message) = serde_json::from_str::<Ask>(&text) else {
                break;
            };
            match message {
                Ask::Fetch {
                    id,
                    target,
                    method,
                    path,
                    headers,
                    length,
                } => {
                    if id.len() != 32
                        || !id.bytes().all(|b| b.is_ascii_hexdigit())
                        || running.contains_key(&id)
                    {
                        break;
                    }
                    let Ok(slot) = SLOTS.try_acquire() else {
                        out.end(id, Some(ProviderError::Busy)).await?;
                        continue;
                    };
                    let Ok(activity) = ACTIVITY.try_read() else {
                        out.end(id, Some(ProviderError::Busy)).await?;
                        continue;
                    };
                    let (send, receive) = mpsc::channel(WINDOW + 1);
                    let progress = Arc::new(Mutex::new(Progress::new()));
                    let window = Arc::new(Semaphore::new(WINDOW));
                    let reply = Reply {
                        id: id.clone(),
                        out: out.clone(),
                        progress: progress.clone(),
                        window: window.clone(),
                    };
                    let asked = Asked {
                        target,
                        method,
                        path,
                        headers,
                        length,
                        receive,
                    };
                    let client = client.clone();
                    let server = server.clone();
                    let caller = token.clone();
                    let mut grant = server.access.watch();
                    let task = tokio::spawn(async move {
                        tokio::select! {
                            biased;
                            _ = grant.wait_for(|g| !g.allows(&caller, true)) => {}
                            _ = reply.answer(client, server, asked) => {}
                        }
                    });
                    running.insert(
                        id,
                        Request {
                            task,
                            send,
                            left: length,
                            progress,
                            window,
                            _slot: slot,
                            _activity: activity,
                        },
                    );
                }
                Ask::Upload { id, data } => {
                    if let Some(request) = running.get_mut(&id) {
                        request.upload(Some(chunk(data)?.into()))?;
                    }
                }
                Ask::Finish { id } => {
                    if let Some(request) = running.get_mut(&id) {
                        request.upload(None)?;
                    }
                }
                Ask::Received { id } => {
                    if let Some(request) = running.get(&id) {
                        credit(&request.window)?;
                        request.progress.lock().unwrap().last = Instant::now();
                    }
                }
                Ask::Release { id } => {
                    running.remove(&id);
                }
                Ask::Hello { .. } => break,
            }
        }
        Ok(())
    };
    // Dropping the reader aborts every HTTP request and releases every
    // activity guard, including a reply blocked in the writer.
    let mut online = server.node.clock.online.subscribe();
    tokio::select! {
        biased;
        _ = permissions.wait_for(|g| !g.allows(&token, true)) => Ok(()),
        _ = online.wait_for(|up| !*up) => Ok(()),
        result = writer => result,
        result = reader => result,
    }
}

struct Progress {
    last: Instant,
    responding: bool,
}

impl Progress {
    fn new() -> Self {
        Self {
            last: Instant::now(),
            responding: false,
        }
    }
}

struct Request {
    task: JoinHandle<()>,
    send: mpsc::Sender<Option<Bytes>>,
    left: Option<u64>,
    progress: Arc<Mutex<Progress>>,
    window: Arc<Semaphore>,
    _slot: SemaphorePermit<'static>,
    _activity: tokio::sync::RwLockReadGuard<'static, ()>,
}

impl Request {
    fn expired(&self) -> bool {
        self.progress.lock().unwrap().last.elapsed() >= IDLE_LIMIT
    }

    // The provider may have queued End just as the timer fired. Stop its
    // writer before appending a timeout and keep an already completed End.
    async fn cancel(mut self) -> bool {
        self.task.abort();
        (&mut self.task).await.is_err()
    }

    /// Never block the socket reader on a full body pipe. Honest senders
    /// have credit for each chunk and a separate place for EOF.
    fn upload(&mut self, bytes: Option<Bytes>) -> anyhow::Result<()> {
        let mut progress = self.progress.lock().unwrap();
        if progress.responding || self.send.is_closed() {
            return Ok(());
        }
        match (self.left, &bytes) {
            (Some(left), Some(bytes)) if left >= bytes.len() as u64 => {
                self.left = Some(left - bytes.len() as u64);
            }
            (None, None) => self.left = Some(0),
            (None, Some(_)) => {}
            _ => anyhow::bail!("invalid provider upload length"),
        }
        progress.last = Instant::now();
        if let Some(bytes) = bytes {
            self.enqueue(Some(bytes))?;
        }
        if self.left == Some(0) {
            self.enqueue(None)?;
        }
        Ok(())
    }

    fn enqueue(&self, bytes: Option<Bytes>) -> anyhow::Result<()> {
        if let Err(mpsc::error::TrySendError::Full(_)) = self.send.try_send(bytes) {
            anyhow::bail!("provider upload window exceeded");
        }
        Ok(())
    }
}

impl Drop for Request {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Asked {
    target: String,
    method: String,
    path: String,
    headers: Vec<(String, Payload)>,
    length: Option<u64>,
    receive: mpsc::Receiver<Option<Bytes>>,
}

impl Asked {
    /// Validate the entire destination, method and headers before exposing
    /// any request bytes or credentials to an HTTP connection.
    fn build(
        self,
        clients: Clients,
        config: &Config,
        reply: &Reply,
    ) -> Result<reqwest::RequestBuilder, ProviderError> {
        if config.via {
            return Err(ProviderError::Chained);
        }
        let root = config
            .profiles
            .approved_root(&self.target)
            .ok_or(ProviderError::Unapproved)?;
        let url = endpoint(&root, &self.path).map_err(|_| ProviderError::Invalid)?;
        let method = reqwest::Method::from_bytes(self.method.as_bytes())
            .map_err(|_| ProviderError::Invalid)?;
        if method == reqwest::Method::CONNECT || method == reqwest::Method::TRACE {
            return Err(ProviderError::Invalid);
        }
        let headers = restore(self.headers).map_err(|_| ProviderError::Invalid)?;
        let client = if weft_common::models::local(&url) {
            clients.local
        } else {
            clients.remote
        };
        let mut request = client.request(method, url).headers(headers);
        if let Some(length) = self.length {
            request = request.header(header::CONTENT_LENGTH, length);
            if length == 0 {
                return Ok(request);
            }
        } else {
            // Hyper otherwise assumes an empty GET or HEAD.
            request = request.header(header::TRANSFER_ENCODING, "chunked");
        }
        let upload = ProviderBody {
            receive: self.receive,
            progress: reply.progress.clone(),
            out: reply.out.clone(),
            ack: encode(&Answer::Uploaded {
                id: reply.id.clone(),
            })
            .map_err(|_| ProviderError::Invalid)?,
            count: 0,
            flush_headers: self.length.is_none_or(|n| n > CHUNK as u64),
        };
        let body = stream::try_unfold(upload, ProviderBody::next);
        Ok(request.body(reqwest::Body::wrap_stream(body)))
    }
}

struct ProviderBody {
    receive: mpsc::Receiver<Option<Bytes>>,
    progress: Arc<Mutex<Progress>>,
    out: Out,
    ack: String,
    count: usize,
    flush_headers: bool,
}

impl ProviderBody {
    async fn next(mut self) -> std::io::Result<Option<(Bytes, Self)>> {
        if self.flush_headers {
            // Give HTTP a chance to flush the head and read an immediate
            // refusal before a burst of queued data can reset the socket.
            // A small fixed-size request goes out with its headers.
            self.flush_headers = false;
            tokio::time::sleep(HEADER_LEAD).await;
        }
        let cancelled = || std::io::Error::other("upload cancelled");
        let next = self.receive.recv().await.ok_or_else(cancelled)?;
        if next.is_some() {
            self.count += 1;
            if self.count == BATCH {
                self.out
                    .send(self.ack.clone())
                    .await
                    .map_err(|_| cancelled())?;
                self.count = 0;
            }
        }
        if self.progress.lock().unwrap().responding {
            // HTTP can keep polling the upload after an early answer.
            // Hold the write side until Release so neither a queued write
            // nor an upload error can truncate the answer still coming in.
            while self.receive.recv().await.is_some() {}
        }
        // A dropped sender can leave bytes in the queue. Only an explicit
        // EOF on a live pipe may complete a chunked request.
        if self.receive.is_closed() {
            return Err(cancelled());
        }
        Ok(next.map(|bytes| (bytes, self)))
    }
}

/// A peer selects a registered provider and a path below its root. Check
/// both raw components and the URL reqwest will actually send.
fn endpoint(root: &str, resource: &str) -> anyhow::Result<reqwest::Url> {
    let path = resource
        .split('?')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    anyhow::ensure!(
        path.starts_with('/')
            && !path.starts_with("//")
            && !path.contains('\\')
            && !resource.contains('#')
            && !resource.chars().any(char::is_control)
            && !["%2f", "%5c", "%25"].iter().any(|s| path.contains(s))
            && !path
                .replace("%2e", ".")
                .split('/')
                .any(|s| s == ".." || s == "."),
        "invalid provider path"
    );
    let base = reqwest::Url::parse(&format!("{root}/"))?;
    let url = reqwest::Url::parse(&format!("{root}{resource}"))?;
    anyhow::ensure!(
        url.origin() == base.origin() && url.path().starts_with(base.path()),
        "path outside the configured provider"
    );
    Ok(url)
}

struct Reply {
    id: String,
    out: Out,
    progress: Arc<Mutex<Progress>>,
    window: Arc<Semaphore>,
}

impl Reply {
    async fn answer(self, client: Clients, server: Arc<Server>, asked: Asked) {
        let result = self.carry(client, &server, asked).await;
        self.progress.lock().unwrap().responding = true;
        if self.out.end(self.id, result.err()).await.is_ok() {
            self.progress.lock().unwrap().last = Instant::now();
        }
    }

    async fn send(&self, message: Answer) -> Result<(), ProviderError> {
        let text = encode(&message).map_err(|_| ProviderError::Invalid)?;
        self.out.send(text).await?;
        self.progress.lock().unwrap().last = Instant::now();
        Ok(())
    }

    async fn carry(
        &self,
        client: Clients,
        server: &Server,
        asked: Asked,
    ) -> Result<(), ProviderError> {
        let request = asked.build(client, &server.node.config(), self)?;
        let mut response = request
            .send()
            .await
            .map_err(|_| ProviderError::Unreachable)?;
        self.progress.lock().unwrap().responding = true;
        self.send(Answer::Head {
            id: self.id.clone(),
            status: response.status().as_u16(),
            headers: carried(response.headers()),
        })
        .await?;

        // Coalesce small SSE writes for at most GATHER. A single HTTP
        // chunk may itself be much bigger than a tunnel data frame.
        let mut bytes = Bytes::new();
        loop {
            self.window
                .acquire()
                .await
                .map_err(|_| ProviderError::Interrupted)?
                .forget();
            if bytes.is_empty() {
                let Some(first) = response
                    .chunk()
                    .await
                    .map_err(|_| ProviderError::Interrupted)?
                else {
                    break;
                };
                bytes = first;
            }
            let until = Instant::now() + GATHER;
            let mut held = Vec::new();
            let mut end = None;
            loop {
                let take = bytes.len().min(CHUNK - held.len());
                held.extend_from_slice(&bytes.split_to(take));
                if held.len() == CHUNK {
                    break;
                }
                match timeout_at(until, response.chunk()).await {
                    Ok(Ok(Some(next))) => bytes = next,
                    Ok(Ok(None)) => {
                        end = Some(Ok(()));
                        break;
                    }
                    Ok(Err(_)) => {
                        // Deliver any preceding SSE bytes before signalling
                        // that the provider stream ended abnormally.
                        end = Some(Err(ProviderError::Interrupted));
                        break;
                    }
                    Err(_) => break,
                }
            }
            if !held.is_empty() {
                self.send(Answer::Chunk {
                    id: self.id.clone(),
                    data: pack(held),
                })
                .await?;
            }
            if let Some(result) = end {
                return result;
            }
        }
        Ok(())
    }
}
