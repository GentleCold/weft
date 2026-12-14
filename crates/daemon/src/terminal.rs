//! Terminals: shells in a session's working directory that a client types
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
use tokio::sync::{broadcast, Notify};
use tokio::time::Instant;
use weft_proto::{now_ms, DaemonToClient};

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
/// Messages a follower may fall behind by before it starts over from what
/// is kept.
const BEHIND: usize = 256;
/// When a shell has ended, what it wrote last gets this long to be read.
const LAST_WORDS: Duration = Duration::from_millis(200);

/// What goes to the followers of a terminal, with the position its output
/// has reached by then.
pub type Told = (u64, Arc<DaemonToClient>);

/// The terminals of this machine, by id.
#[derive(Default)]
pub struct Terminals {
    open: Mutex<HashMap<String, Arc<Terminal>>>,
}

pub struct Terminal {
    session_id: String,
    at: u64,
    shared: Arc<Shared>,
    /// What was typed, on its way to the thread that writes to the shell.
    input: blocking::Sender<Vec<u8>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

/// What a terminal's threads and its followers share. The threads hold
/// nothing else of the terminal, so it is let go while they still run.
struct Shared {
    kept: Mutex<Kept>,
    live: broadcast::Sender<Told>,
    /// Wakes the task that passes output on.
    wake: Notify,
}

struct Kept {
    /// The last of what the shell wrote.
    bytes: VecDeque<u8>,
    /// The position of the first kept byte in all the shell wrote.
    start: u64,
    /// Up to where the followers were told.
    told: u64,
    /// Set once the shell has ended: its exit code, where there is one.
    ended: Option<Option<i32>>,
    /// Whether the followers were told that it ended.
    over: bool,
}

/// What a client that begins to follow a terminal gets.
pub struct Followed {
    /// The output it is missing.
    pub first: Told,
    /// The message that the terminal is over, when it is.
    pub over: Option<Arc<DaemonToClient>>,
    pub live: broadcast::Receiver<Told>,
}

impl Terminals {
    /// The terminal `id` of session `session_id`. With `start`, a new shell
    /// in `cwd` when there is none. Fails with the message that tells the
    /// client there is no such terminal, or why none could be started.
    pub async fn open(
        self: &Arc<Self>,
        id: &str,
        session_id: &str,
        cwd: &Path,
        start: Option<(u16, u16)>,
    ) -> Result<Arc<Terminal>, DaemonToClient> {
        let gone = |error: Option<String>| over(id, None, error);
        // The terminal that runs under the id, where it is this session's.
        let running = |open: &HashMap<String, Arc<Terminal>>| {
            let found = open.get(id)?;
            let same = found.session_id == session_id;
            Some(same.then(|| found.clone()).ok_or_else(|| gone(None)))
        };
        let full = {
            let open = self.open.lock().unwrap();
            if let Some(found) = running(&open) {
                return found;
            }
            open.len() >= MOST
        };
        let Some((cols, rows)) = start else {
            return Err(gone(None));
        };
        if full {
            let most = format!("this machine runs {MOST} terminals already; end one first");
            return Err(gone(Some(most)));
        }
        let (session_id, cwd) = (session_id.to_string(), cwd.to_path_buf());
        // Starting a process blocks.
        let started =
            tokio::task::spawn_blocking(move || Terminal::start(session_id, &cwd, cols, rows));
        let terminal = match started.await {
            Ok(Ok(terminal)) => Arc::new(terminal),
            Ok(Err(err)) => return Err(gone(Some(format!("cannot start a shell: {err:#}")))),
            Err(_) => return Err(gone(Some("cannot start a shell".to_string()))),
        };
        let mut open = self.open.lock().unwrap();
        if let Some(first) = running(&open) {
            // Another device started it in the same moment.
            terminal.kill();
            return first;
        }
        open.insert(id.to_string(), terminal.clone());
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

    /// Hands a terminal what was typed.
    pub fn input(&self, id: &str, data: String) {
        if let Some(terminal) = self.get(id) {
            let _ = terminal.input.send(data.into_bytes());
        }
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

    /// Ends the terminals of a session that was deleted.
    pub fn end_session(&self, session_id: &str) {
        for terminal in self.open.lock().unwrap().values() {
            if terminal.session_id == session_id {
                terminal.kill();
            }
        }
    }

    /// The terminals of a session, in the order they were started.
    pub fn list(&self, session_id: &str) -> Vec<weft_proto::Terminal> {
        let open = self.open.lock().unwrap();
        let mut listed: Vec<_> = open
            .iter()
            .filter(|(_, terminal)| terminal.session_id == session_id)
            .map(|(id, terminal)| weft_proto::Terminal {
                id: id.clone(),
                at: terminal.at,
            })
            .collect();
        listed.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
        listed
    }
}

impl Terminal {
    /// Starts the user's shell in `cwd` and the threads that serve it.
    /// Blocks.
    fn start(session_id: String, cwd: &Path, cols: u16, rows: u16) -> anyhow::Result<Self> {
        anyhow::ensure!(
            cwd.is_dir(),
            "the session's directory {} does not exist",
            cwd.display()
        );
        let pair = native_pty_system().openpty(size(cols, rows))?;
        // The shell the user logs in with, started as a login shell, so it
        // is set up as in a terminal of the machine however the daemon was
        // started.
        let mut command = CommandBuilder::new_default_prog();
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
                told: 0,
                ended: None,
                over: false,
            }),
            live: broadcast::channel(BEHIND).0,
            wake: Notify::new(),
        });
        let (input, typed) = blocking::channel::<Vec<u8>>();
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
                while let Ok(bytes) = typed.recv() {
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
            session_id,
            at: now_ms(),
            shared,
            input,
            master: Mutex::new(pair.master),
            killer: Mutex::new(killer),
        })
    }

    /// Hangs up on the shell, as closing a terminal's window does: the
    /// shell and what runs in it end, but for what was told to outlive it.
    fn kill(&self) {
        let _ = self.killer.lock().unwrap().kill();
    }

    /// What the terminal wrote after position `after`, or all that is kept
    /// when that is not kept any more, and what it writes from here on.
    pub fn follow(&self, id: &str, after: u64) -> Followed {
        let kept = self.shared.kept.lock().unwrap();
        // Under the lock, so that nothing falls between the two.
        let live = self.shared.live.subscribe();
        let from = if (kept.start..=kept.told).contains(&after) {
            after
        } else {
            kept.start
        };
        let over = kept
            .over
            .then(|| Arc::new(over(id, kept.ended.flatten(), None)));
        Followed {
            first: (kept.told, Arc::new(kept.output(id, from))),
            over,
            live,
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
            // What was let go before the followers heard of it is lost to
            // them: they start over from what is kept.
            self.told = self.told.max(self.start);
        }
    }

    /// The bytes from position `from` up to where the followers were told.
    fn output(&self, id: &str, from: u64) -> DaemonToClient {
        let (skip, until) = (
            (from - self.start) as usize,
            (self.told - self.start) as usize,
        );
        let bytes: Vec<u8> = self.bytes.range(skip..until).copied().collect();
        DaemonToClient::TermOutput {
            term_id: id.to_string(),
            offset: from,
            data: BASE64.encode(bytes),
        }
    }
}

/// The message that a terminal is over, or that there is none.
fn over(id: &str, code: Option<i32>, error: Option<String>) -> DaemonToClient {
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
        if end > kept.told {
            let from = kept.told;
            kept.told = end;
            // An error only means nobody follows.
            let _ = shared.live.send((end, Arc::new(kept.output(&id, from))));
        }
        if let Some(code) = kept.ended {
            terminals.open.lock().unwrap().remove(&id);
            kept.over = true;
            let _ = shared.live.send((end, Arc::new(over(&id, code, None))));
            return;
        }
    }
}
