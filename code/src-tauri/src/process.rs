//! Bounded subprocess runner with pipe draining, timeouts, cooperative
//! cancellation, and full process-tree termination.

use std::fmt;
use std::io::Read;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Debug)]
pub struct RunOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

#[derive(Debug)]
pub enum RunError {
    Spawn(std::io::Error),
    Wait(std::io::Error),
    TimedOut(Duration),
    Cancelled,
}

impl fmt::Display for RunError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RunError::Spawn(e) => write!(f, "spawn failed: {e}"),
            RunError::Wait(e) => write!(f, "wait failed: {e}"),
            RunError::TimedOut(d) => write!(f, "timed out after {}s", d.as_secs().max(1)),
            RunError::Cancelled => write!(f, "cancelled"),
        }
    }
}

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|c| c.load(Ordering::Acquire))
}

#[cfg(unix)]
fn configure_process_group(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    // Put the child in its own process group (pgid == child pid) so we can
    // terminate the entire process tree on timeout or cancellation.
    cmd.process_group(0);
}

#[cfg(not(unix))]
fn configure_process_group(_cmd: &mut Command) {}

#[cfg(unix)]
fn terminate_process_tree(child: &mut Child) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGKILL: i32 = 9;

    let pid = child.id();
    if pid > 0 && pid <= i32::MAX as u32 {
        // SAFETY: sending SIGKILL to the child's own process group (created via
        // `process_group(0)`) terminates the child and all of its descendants.
        unsafe {
            let _ = kill(-(pid as i32), SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(windows)]
fn terminate_process_tree(child: &mut Child) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let pid = child.id();
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(not(any(unix, windows)))]
fn terminate_process_tree(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn spawn_pipe_reader<R: Read + Send + 'static>(pipe: Option<R>) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    })
}

/// Run `cmd` with `Stdio::null()` stdin, concurrently drained stdout/stderr,
/// a hard `timeout`, and optional cooperative `cancel` flag.
pub fn run_command_bounded(
    cmd: &mut Command,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<RunOutput, RunError> {
    let deadline = Instant::now() + timeout;
    run_command_until(cmd, deadline, timeout, cancel)
}

/// Run `cmd` until a shared `deadline` (reporting `timeout_label` if exceeded),
/// checking `cancel` cooperatively.
pub fn run_command_until(
    cmd: &mut Command,
    deadline: Instant,
    timeout_label: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<RunOutput, RunError> {
    if is_cancelled(cancel) {
        return Err(RunError::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(RunError::TimedOut(timeout_label));
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_process_group(cmd);

    let mut child = cmd.spawn().map_err(RunError::Spawn)?;

    let stdout_handle = spawn_pipe_reader(child.stdout.take());
    let stderr_handle = spawn_pipe_reader(child.stderr.take());

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_handle.join().unwrap_or_default();
                let stderr = stderr_handle.join().unwrap_or_default();
                return Ok(RunOutput {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok(None) => {}
            Err(e) => {
                terminate_process_tree(&mut child);
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(RunError::Wait(e));
            }
        }

        if is_cancelled(cancel) {
            terminate_process_tree(&mut child);
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(RunError::Cancelled);
        }

        let now = Instant::now();
        if now >= deadline {
            terminate_process_tree(&mut child);
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Err(RunError::TimedOut(timeout_label));
        }

        let remaining = deadline.saturating_duration_since(now);
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[cfg(unix)]
    fn pid_alive(pid: i32) -> bool {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        // SAFETY: signal 0 checks process existence without delivering a signal.
        unsafe { kill(pid, 0) == 0 }
    }

    #[cfg(unix)]
    #[test]
    fn drains_large_stdout_and_stderr_without_deadlock() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c")
            .arg("dd if=/dev/zero bs=1024 count=128 2>/dev/null | tr '\\0' 'a'; dd if=/dev/zero bs=1024 count=128 2>/dev/null | tr '\\0' 'b' >&2");
        let out = run_command_bounded(&mut cmd, Duration::from_secs(5), None).unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), 128 * 1024);
        assert_eq!(out.stderr.len(), 128 * 1024);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_terminates_process_tree() {
        let pid_file = std::env::temp_dir().join(format!(
            "toki-proc-tree-timeout-{}.pid",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&pid_file);

        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(format!(
            "sleep 60 & echo $! > \"{}\"; wait",
            pid_file.display()
        ));

        let started = Instant::now();
        let res = run_command_bounded(&mut cmd, Duration::from_millis(300), None);
        let elapsed = started.elapsed();

        assert!(matches!(res, Err(RunError::TimedOut(_))), "expected timeout, got {res:?}");
        assert!(elapsed < Duration::from_secs(3), "took too long: {elapsed:?}");

        if let Ok(raw) = std::fs::read_to_string(&pid_file) {
            if let Ok(child_pid) = raw.trim().parse::<i32>() {
                // Give the OS a brief moment to finalize process cleanup.
                thread::sleep(Duration::from_millis(50));
                assert!(!pid_alive(child_pid), "grandchild pid {child_pid} was left alive");
            }
        }
        let _ = std::fs::remove_file(&pid_file);
    }

    #[cfg(unix)]
    #[test]
    fn cancel_terminates_process_tree_promptly() {
        let pid_file = std::env::temp_dir().join(format!(
            "toki-proc-tree-cancel-{}.pid",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&pid_file);

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);
        let trigger = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            cancel_trigger.store(true, Ordering::Release);
        });

        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(format!(
            "sleep 60 & echo $! > \"{}\"; wait",
            pid_file.display()
        ));

        let started = Instant::now();
        let res = run_command_bounded(&mut cmd, Duration::from_secs(10), Some(&cancel));
        let elapsed = started.elapsed();
        let _ = trigger.join();

        assert!(matches!(res, Err(RunError::Cancelled)), "expected cancelled, got {res:?}");
        assert!(elapsed < Duration::from_secs(3), "cancel took too long: {elapsed:?}");

        if let Ok(raw) = std::fs::read_to_string(&pid_file) {
            if let Ok(child_pid) = raw.trim().parse::<i32>() {
                thread::sleep(Duration::from_millis(50));
                assert!(!pid_alive(child_pid), "grandchild pid {child_pid} was left alive");
            }
        }
        let _ = std::fs::remove_file(&pid_file);
    }
}
