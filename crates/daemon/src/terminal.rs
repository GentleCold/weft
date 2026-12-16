//! Terminals: shells on this machine that a client types
//! into and reads from. A terminal belongs to the daemon, not to the client
//! that started it: it runs on while no device shows it, and every device
//! that follows it sees the same shell.
//!
//! The daemon keeps the last of what a terminal wrote, by position in all
//! it ever wrote. A client says how far it holds the terminal and is sent
//! what came after, so one that was away picks up where it left.
//!
//! Reading from a shell and writing to it block, so each terminal has
//! threads of its own for them. A task of the runtime passes on what was
//! read, at most once a frame.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{mpsc as blocking, Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tokio::sync::{watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use weft_proto::{now_ms, DaemonToClient, TermPhase};

/// How much of what a terminal wrote is kept for a client that comes
/// later: some thousand lines.
const KEPT: usize = 1 << 20;
/// A machine runs at most this many terminals: each holds threads and
/// memory until it ends.
const MOST: usize = 16;
/// Output goes on to the clients at most this often: once a frame.
const FRAME: Duration = Duration::from_millis(16);
/// How much is read from a shell at once.
const READ: usize = 32 << 10;
/// When a shell has ended, what it wrote last gets this long to be read.
const LAST_WORDS: Duration = Duration::from_millis(200);

/// The terminals of this machine, by id.
#[derive(Default)]
pub struct Terminals {
    open: Mutex<HashMap<String, Arc<Terminal>>>,
    pub changed: tokio::sync::watch::Sender<()>,
}

pub struct Terminal {
    _activity: tokio::sync::RwLockReadGuard<'static, ()>,
    cwd: String,
    at: u64,
    shared: Arc<Shared>,
    /// What was typed, on its way to the thread that writes to the shell.
    input: blocking::Sender<(Vec<u8>, OwnedSemaphorePermit)>,
    budget: Arc<Semaphore>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

/// What a terminal's threads and its followers share. The threads hold
/// nothing else of the terminal, so it is let go while they still run.
struct Shared {
    kept: Mutex<Kept>,
    live: watch::Sender<u64>,
    /// Wakes the task that passes output on.
    wake: Notify,
}

struct Kept {
    /// The last of what the shell wrote.
    bytes: VecDeque<u8>,
    /// The position of the first kept byte in all the shell wrote.
    start: u64,
    /// Set once the shell has ended: its exit code, where there is one.
    ended: Option<Option<i32>>,
    /// Whether the followers were told that it ended.
    over: bool,
}

/// Followers keep a position, never a queue of encoded screen contents.
pub struct Follower {
    shared: Arc<Shared>,
    changed: watch::Receiver<u64>,
    id: String,
    after: u64,
    replay: Option<u64>,
    first: bool,
}

impl Follower {
    pub async fn next(&mut self) -> DaemonToClient {
        loop {
            let position = *self.changed.borrow_and_update();
            {
                let kept = self.shared.kept.lock().unwrap();
                let until = position.max(kept.start);
                if self.after < kept.start
                    || self.after > until
                    || self.replay.is_some_and(|end| end < self.after)
                {
                    self.after = kept.start;
                    self.replay = Some(until);
                }
                if self.first || self.after < until {
                    let offset = self.after;
                    let limit = if self.first { 3072 } else { READ as u64 };
                    self.first = false;
                    let target = self.replay.unwrap_or(until);
                    self.after = (offset + limit).min(until).min(target);
                    let phase = match self.replay {
                        None => TermPhase::Live,
                        Some(end) if self.after < end => TermPhase::Replaying,
                        Some(_) => {
                            self.replay = None;
                            TermPhase::CaughtUp
                        }
                    };
                    let start = (offset - kept.start) as usize;
                    let size = (self.after - offset) as usize;
                    let bytes: Vec<u8> = kept.bytes.range(start..start + size).copied().collect();
                    drop(kept);
                    return DaemonToClient::TermOutput {
                        term_id: self.id.clone(),
                        offset,
                        phase,
                        data: BASE64.encode(bytes),
                    };
                }
                if kept.over && until == kept.start + kept.bytes.len() as u64 {
                    return over(&self.id, kept.ended.flatten(), None);
                }
            }
            if self.changed.changed().await.is_err() {
                return over(&self.id, None, None);
            }
        }
    }
}

pub struct Start {
    pub cols: u16,
    pub rows: u16,
    pub login: Option<weft_proto::CliLogin>,
    pub config: Arc<crate::session::Config>,
}

impl Terminals {
    /// The terminal `id` on this machine. With `start`, a new shell
    /// in `cwd` when there is none. Fails with why none could be started,
    /// or with nothing when there is no such terminal.
    pub async fn open(
        self: &Arc<Self>,
        id: &str,
        cwd: &Path,
        start: Option<Start>,
    ) -> Result<Arc<Terminal>, Option<String>> {
        let full = {
            let open = self.open.lock().unwrap();
            if let Some(found) = open.get(id) {
                return Ok(found.clone());
            }
            open.len() >= MOST
        };
        let Some(start) = start else {
            return Err(None);
        };
        if full {
            let most = format!("this machine runs {MOST} terminals already; end one first");
            return Err(Some(most));
        }
        let cwd = cwd.to_path_buf();
        // Starting a process blocks.
        let started = tokio::task::spawn_blocking(move || Terminal::start(&cwd, start));
        let terminal = match started.await {
            Ok(Ok(terminal)) => Arc::new(terminal),
            Ok(Err(err)) => return Err(Some(format!("cannot start a shell: {err:#}"))),
            Err(_) => return Err(Some("cannot start a shell".to_string())),
        };
        let mut open = self.open.lock().unwrap();
        if let Some(first) = open.get(id) {
            terminal.kill();
            return Ok(first.clone());
        }
        if open.len() >= MOST {
            terminal.kill();
            return Err(Some(format!(
                "this machine runs {MOST} terminals already; end one first"
            )));
        }
        open.insert(id.to_string(), terminal.clone());
        self.changed.send_replace(());
        // Only now: a shell that ended at once is taken off a list it is on.
        tokio::spawn(pass_on(
            terminal.shared.clone(),
            self.clone(),
            id.to_string(),
        ));
        Ok(terminal)
    }

    fn get(&self, id: &str) -> Option<Arc<Terminal>> {
        self.open.lock().unwrap().get(id).cloned()
    }

    /// Charge both text and queue entries until written. A process that
    /// stops reading must not stall other terminals or grow an unbounded queue.
    pub fn input(&self, id: &str, data: String) -> bool {
        let Some(terminal) = self.get(id) else {
            return false;
        };
        if data.len() > weft_proto::PROMPT_LIMIT {
            return false;
        }
        let cost = (data.len() + 128) as u32;
        let Ok(permit) = terminal.budget.clone().try_acquire_many_owned(cost) else {
            return false;
        };
        terminal.input.send((data.into_bytes(), permit)).is_ok()
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) {
        if let Some(terminal) = self.get(id) {
            let _ = terminal.master.lock().unwrap().resize(size(cols, rows));
        }
    }

    /// Ends a terminal's shell. The terminal is gone once the shell is.
    pub fn kill(&self, id: &str) {
        if let Some(terminal) = self.get(id) {
            terminal.kill();
        }
    }

    pub fn list(&self) -> Vec<weft_proto::Terminal> {
        let open = self.open.lock().unwrap();
        let mut listed: Vec<_> = open
            .iter()
            .map(|(id, terminal)| weft_proto::Terminal {
                id: id.clone(),
                at: terminal.at,
                cwd: terminal.cwd.clone(),
            })
            .collect();
        listed.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
        listed
    }
}

impl Terminal {
    /// Starts the user's shell in `cwd` and the threads that serve it.
    /// Blocks.
    fn start(
        cwd: &Path,
        Start {
            cols,
            rows,
            login,
            config,
        }: Start,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(
            cwd.is_dir(),
            "the directory {} does not exist",
            cwd.display()
        );
        let activity = weft_common::release::ACTIVITY
            .try_read()
            .map_err(|_| anyhow::anyhow!("an update is in progress"))?;
        let pair = native_pty_system().openpty(size(cols, rows))?;
        // The shell the user logs in with, started as a login shell, so it
        // is set up as in a terminal of the machine however the daemon was
        // started.
        let mut command = if let Some(weft_proto::CliLogin { cli, preset_id }) = login {
            use weft_proto::Cli;
            let mut login = CommandBuilder::new(cli.binary());
            if let Some(id) = preset_id {
                let preset = config
                    .presets
                    .get(&id)
                    .filter(|preset| preset.native_auth && preset.cli == cli)
                    .ok_or_else(|| anyhow::anyhow!("choose a preset using this CLI's account"))?;
                // Login needs only the effective CLI directory. Never copy provider
                // secrets or arbitrary executable overrides into its environment.
                let env = config
                    .profiles
                    .env_at(preset.env_id.as_deref(), cwd)
                    .map_err(anyhow::Error::msg)?;
                if let Some(key) = crate::agent::home_key(cli) {
                    if let Some(dir) = crate::agent::env_dir(cwd, &env, key) {
                        crate::transfer::exclusions::remember(&config.data_dir, [dir.clone()])?;
                        login.env(key, dir);
                    }
                }
            }
            match cli {
                Cli::Claude => login.args(["auth", "login", "--claudeai"]),
                Cli::Codex => login.args(["login", "--device-auth"]),
                Cli::Agy => login.args(["login", "--no-browser"]),
            }
            for key in crate::agent::PROVIDER_KEYS {
                login.env_remove(key);
            }
            login
        } else {
            CommandBuilder::new_default_prog()
        };
        command.cwd(cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        // A daemon started by the system may have no locale; a shell
        // without one garbles every character that is not ASCII.
        let has_locale = ["LC_ALL", "LC_CTYPE", "LANG"]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
        if !has_locale {
            let utf8 = cfg!(target_os = "macos").then_some("en_US.UTF-8");
            command.env("LANG", utf8.unwrap_or("C.UTF-8"));
        }
        let mut child = pair.slave.spawn_command(command)?;
        // The shell holds its end of the terminal now; ours would keep the
        // terminal open after the shell is gone.
        drop(pair.slave);
        let killer = child.clone_killer();
        let mut reader = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;

        let shared = Arc::new(Shared {
            kept: Mutex::new(Kept {
                bytes: VecDeque::new(),
                start: 0,
                ended: None,
                over: false,
            }),
            live: watch::channel(0).0,
            wake: Notify::new(),
        });
        let (input, typed) = blocking::channel::<(Vec<u8>, OwnedSemaphorePermit)>();
        let (read_all, all_read) = blocking::channel::<()>();

        let reading = shared.clone();
        std::thread::Builder::new()
            .name("weft-term-read".to_string())
            .spawn(move || {
                let mut buffer = vec![0; READ];
                loop {
                    match reader.read(&mut buffer) {
                        // Every program on the terminal is gone.
                        Ok(0) => break,
                        Ok(count) => {
                            reading.kept.lock().unwrap().keep(&buffer[..count]);
                            reading.wake.notify_one();
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
                let _ = read_all.send(());
            })?;
        std::thread::Builder::new()
            .name("weft-term-write".to_string())
            .spawn(move || {
                // Ends when the terminal is let go, or the shell is.
                while let Ok((bytes, _permit)) = typed.recv() {
                    if writer.write_all(&bytes).is_err() {
                        break;
                    }
                }
            })?;
        let waiting = shared.clone();
        std::thread::Builder::new()
            .name("weft-term-wait".to_string())
            .spawn(move || {
                let status = child.wait();
                let _ = all_read.recv_timeout(LAST_WORDS);
                let code = status.ok().map(|status| status.exit_code() as i32);
                waiting.kept.lock().unwrap().ended = Some(code);
                waiting.wake.notify_one();
            })?;
        Ok(Self {
            _activity: activity,
            cwd: cwd.to_string_lossy().into_owned(),
            at: now_ms(),
            shared,
            input,
            budget: Arc::new(Semaphore::new(4 << 20)),
            master: Mutex::new(pair.master),
            killer: Mutex::new(killer),
        })
    }

    /// Hangs up on the shell, as closing a terminal's window does: the
    /// shell and what runs in it end, but for what was told to outlive it.
    fn kill(&self) {
        let _ = self.killer.lock().unwrap().kill();
    }

    pub fn follow(&self, id: String, after: u64) -> Follower {
        let changed = self.shared.live.subscribe();
        let until = *changed.borrow();
        Follower {
            shared: self.shared.clone(),
            changed,
            id,
            after,
            replay: Some(until),
            first: true,
        }
    }
}

impl Kept {
    /// Adds what the shell wrote and lets go of the oldest beyond `KEPT`.
    fn keep(&mut self, bytes: &[u8]) {
        self.bytes.extend(bytes);
        let over = self.bytes.len().saturating_sub(KEPT);
        if over > 0 {
            self.bytes.drain(..over);
            self.start += over as u64;
        }
    }
}

/// The message that a terminal is over, or that there is none.
pub fn over(id: &str, code: Option<i32>, error: Option<String>) -> DaemonToClient {
    DaemonToClient::TermExit {
        term_id: id.to_string(),
        code,
        error,
    }
}

/// A size a terminal can have, whatever a client asks for.
fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(2, 1000),
        rows: rows.clamp(1, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Passes what a terminal wrote on to its followers, at most once a frame,
/// and tells them and the list when its shell has ended.
async fn pass_on(shared: Arc<Shared>, terminals: Arc<Terminals>, id: String) {
    let mut next = Instant::now();
    loop {
        shared.wake.notified().await;
        tokio::time::sleep_until(next).await;
        next = Instant::now() + FRAME;
        let mut kept = shared.kept.lock().unwrap();
        let end = kept.start + kept.bytes.len() as u64;
        if kept.ended.is_some() {
            terminals.open.lock().unwrap().remove(&id);
            terminals.changed.send_replace(());
            kept.over = true;
        }
        shared.live.send_replace(end);
        if kept.over {
            return;
        }
    }
}
