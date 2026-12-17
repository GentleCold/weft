//! A non-interactive argv launch. Never forward the harness or service
//! environment. Drain both pipes concurrently with fixed storage and a cap.
use super::*;
use std::process::Stdio;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

const KEEP: usize = 16 * 1024;
const LIMIT: usize = 4 * 1024 * 1024;

async fn drain(mut pipe: impl AsyncRead + Unpin) -> Result<(String, bool)> {
    let mut kept = Vec::new();
    let mut buf = [0; 8192];
    let mut total = 0;
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        total += n;
        ensure!(total <= LIMIT, "Command stopped at the output limit.");
        kept.extend_from_slice(&buf[..n.min(KEEP - kept.len())]);
    }
    Ok((String::from_utf8_lossy(&kept).into_owned(), total > KEEP))
}

#[cfg(unix)]
struct Group(rustix::process::Pid);

#[cfg(unix)]
impl Drop for Group {
    fn drop(&mut self) {
        use rustix::process::{kill_process_group, Signal};
        let _ = kill_process_group(self.0, Signal::KILL);
    }
}

#[cfg(windows)]
fn group(child: &tokio::process::Child) -> Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // Last handle close kills every process still in this job, even on
    // cancellation or early return. Refuse a job we cannot supervise.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        ensure!(!raw.is_null(), "cannot allocate job");
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        ensure!(
            SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                std::mem::size_of_val(&limits) as u32
            ) != 0
                && AssignProcessToJobObject(raw, child.raw_handle().context("missing process")?)
                    != 0,
            "cannot supervise job"
        );
        Ok(job)
    }
}

// The service owns the only writer of this pipe. A supervisor can still
// reap the process group if the daemon is killed without running Drop.
// On Windows, attach the supervisor to the job *before* releasing argv.
pub async fn supervise() -> Result<()> {
    use std::io::{BufRead, Read};
    let mut input = String::new();
    std::io::stdin()
        .lock()
        .take(64 << 10)
        .read_line(&mut input)?;
    ensure!(input.ends_with('\n'), "incomplete program");
    let (expected, argv): (String, Vec<String>) = serde_json::from_str(&input)?;
    let directory = crate::worktree::identity(".")
        .await
        .map_err(anyhow::Error::msg)?;
    ensure!(
        directory_key(&directory)? == expected,
        "The working directory changed."
    );
    let mut program = Command::new(argv.first().context("missing program")?);
    program
        .args(&argv[1..])
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    program.process_group(0);
    let mut child = program.spawn().context("Could not start the program.")?;
    #[cfg(unix)]
    let group = Group(
        rustix::process::Pid::from_raw(child.id().context("missing child")? as i32)
            .context("invalid pid")?,
    );
    let (gone, closed) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = std::io::stdin().read(&mut [0]);
        let _ = gone.send(());
    });
    let status = tokio::select! {
        result = child.wait() => result?,
        _ = closed => {
            #[cfg(unix)]
            drop(group);
            let _ = child.kill().await;
            return Ok(());
        }
    };
    #[cfg(unix)]
    drop(group);
    std::process::exit(status.code().unwrap_or(1));
}

pub(super) async fn run(
    cwd: &str,
    directory: &crate::worktree::Identity,
    argv: &[String],
) -> Result<Value> {
    use tokio::io::AsyncWriteExt;
    let mut command = Command::new(std::env::current_exe()?);
    command
        .arg("supervise")
        .current_dir(crate::workspace::expand_home(cwd))
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(cfg!(windows));
    for key in [
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "USER",
        "TMPDIR",
        "SystemRoot",
        "TEMP",
        "USERPROFILE",
        "PATHEXT",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .spawn()
        .context("Could not supervise the program.")?;
    #[cfg(windows)]
    let _group = group(&child)?;
    let mut pipe = child.stdin.take().context("missing control pipe")?;
    let mut input = serde_json::to_vec(&(directory_key(directory)?, argv))?;
    input.push(b'\n');
    pipe.write_all(&input).await?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let wait = async { Ok::<_, anyhow::Error>(child.wait().await?) };
    let (status, (stdout, a), (stderr, b)) = tokio::try_join!(wait, drain(out), drain(err))?;
    drop(pipe);
    Ok(
        serde_json::json!({"exit": status.code(), "success":status.success(), "stdout":stdout, "stderr":stderr,
        "truncated":a || b}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn output_is_bounded_even_without_newlines() {
        let full = vec![b'x'; LIMIT + 1];
        let (text, truncated) = drain(&full[..KEEP]).await.unwrap();
        assert_eq!(text.len(), KEEP);
        assert!(!truncated);
        let (text, truncated) = drain(&full[..LIMIT]).await.unwrap();
        assert_eq!(text.len(), KEEP);
        assert!(truncated);
        assert!(drain(&full[..]).await.is_err());
    }
}
