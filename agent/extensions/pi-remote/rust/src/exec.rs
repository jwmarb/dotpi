//! `exec` op — `bash -c` with streaming output, pi's timeout/abort/signal
//! contract, and the in-flight bound.
//!
//! The contract (verbatim from pi's `core/tools/bash.js`): abort is
//! `aborted`, timeout is `timeout:<secs>` (the agent carries `timeoutSec` on
//! the error frame), signal deaths report `128 + signum`. pi spawns bash
//! detached and kills the whole process tree (`killProcessTree`), so the
//! agent spawns bash as its own process-group leader and signals the group.

use crate::codec::{encode_b64, ErrorCode, Frame, Response, Stream, MAX_DATA_BYTES, MAX_INFLIGHT};
use std::collections::HashMap;
use std::os::unix::process::ExitStatusExt;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{mpsc, watch, Semaphore};

/// The few libc symbols the agent needs, declared by hand — the plan keeps
/// the dependency list to pure-Rust crates, and rustc already links libc.
mod raw {
    unsafe extern "C" {
        pub fn setpgid(pid: i32, pgid: i32) -> i32;
        pub fn kill(pid: i32, sig: i32) -> i32;
    }

    pub const SIGTERM: i32 = 15;
    pub const SIGKILL: i32 = 9;
}

/// Destination for frames. The serve loop shares one behind a mutex and
/// hands each op a locking adapter; tests collect into a `Vec`.
pub trait FrameSink: Send {
    fn send(&mut self, frame: Frame);
}

/// One `exec` request, as the wire carries it.
pub struct ExecReq {
    pub command: String,
    pub cwd: String,
    /// `None` (or `0`) means no timeout — an `on_halt` watch runs up to 24 h.
    pub timeout_sec: Option<u64>,
}

/// The process-wide in-flight bound: `exec` is the only op that can run for
/// hours, so the semaphore lives here and every command acquires a permit
/// before spawning. (Single acquisition site — serve does not acquire too,
/// or one request would need two permits and the 33rd would deadlock.)
pub fn inflight() -> &'static Semaphore {
    static SEM: Semaphore = Semaphore::const_new(MAX_INFLIGHT);
    &SEM
}

// ---------------------------------------------------------------------------
// Cancel plumbing
// ---------------------------------------------------------------------------

/// Abort handle for one in-flight request. Sticky: a cancel that lands
/// before the op starts polling is still observed (the watch value is sticky).
#[derive(Clone)]
pub struct Cancel {
    rx: watch::Receiver<bool>,
}

impl Cancel {
    /// A cancel that can never fire (sender already dropped). The serve loop
    /// always registers a real cancel; this is the API for callers (and the
    /// tests) that want none.
    #[allow(dead_code)]
    pub fn none() -> Self {
        let (tx, rx) = watch::channel(false);
        drop(tx);
        Self { rx }
    }

    /// Resolves when cancelled. Returns `false` once every sender is gone
    /// without firing (the op finished or the registry dropped it) — callers
    /// then stop watching.
    pub async fn wait(&mut self) -> bool {
        loop {
            if *self.rx.borrow_and_update() {
                return true;
            }
            if self.rx.changed().await.is_err() {
                return false;
            }
        }
    }

    /// Has the cancel fired? A synchronous peek — the spawn_blocking ops and
    /// their kill threads cannot await the watch channel, so they poll this
    /// (W4).
    pub fn is_fired(&self) -> bool {
        *self.rx.borrow()
    }
}

/// SIGKILL one pid — the search ops' kill thread (W4). A search child is not
/// a process-group leader, so the pid is the target.
pub fn kill_pid(pid: u32, sig: i32) {
    let _ = unsafe { raw::kill(pid as i32, sig) };
}

/// The signal the search ops' kill thread uses (W4).
pub const SIGKILL: i32 = raw::SIGKILL;

/// Maps live request ids to their cancel senders. `serve` fires these from
/// `cancel` frames and from the session-shutdown path.
#[derive(Default)]
pub struct CancelRegistry {
    senders: std::sync::Mutex<HashMap<u64, watch::Sender<bool>>>,
}

impl CancelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register `id` and hand back the handle the op will watch.
    pub fn register(&self, id: u64) -> Cancel {
        let (tx, rx) = watch::channel(false);
        if let Ok(mut senders) = self.senders.lock() {
            senders.insert(id, tx);
        }
        Cancel { rx }
    }

    /// Fire the cancel for `id`, if one is registered.
    pub fn cancel(&self, id: u64) {
        if let Ok(senders) = self.senders.lock() {
            if let Some(tx) = senders.get(&id) {
                let _ = tx.send(true);
            }
        }
    }

    /// Fire every registered cancel (session shutdown).
    pub fn cancel_all(&self) {
        if let Ok(senders) = self.senders.lock() {
            for tx in senders.values() {
                let _ = tx.send(true);
            }
        }
    }

    /// Drop the entry for a finished op.
    pub fn remove(&self, id: u64) {
        if let Ok(mut senders) = self.senders.lock() {
            senders.remove(&id);
        }
    }
}

/// Live exec child pids, so a shutting-down agent kills what it spawned
/// instead of leaving orphans on the remote (mirrors pi's detached-child
/// tracking).
#[derive(Default)]
pub struct ActiveExecs {
    pids: std::sync::Mutex<Vec<u32>>,
}

impl ActiveExecs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, pid: u32) {
        if pid != 0 {
            if let Ok(mut pids) = self.pids.lock() {
                pids.push(pid);
            }
        }
    }

    pub fn remove(&self, pid: u32) {
        if let Ok(mut pids) = self.pids.lock() {
            pids.retain(|&p| p != pid);
        }
    }

    /// SIGKILL every child still running, then forget them.
    pub fn kill_all(&self) {
        if let Ok(pids) = self.pids.lock() {
            for &pid in pids.iter() {
                kill_group(pid, raw::SIGKILL);
            }
        }
        if let Ok(mut pids) = self.pids.lock() {
            pids.clear();
        }
    }
}

/// Signal the whole process group (the child is its own group leader, so
/// the negative pid is the group) — pi's `killProcessTree`.
fn kill_group(pid: u32, sig: i32) {
    let rc = unsafe { raw::kill((pid as i32).wrapping_neg(), sig) };
    if rc != 0 {
        // No such group (already dead) — fall back to the direct pid.
        unsafe { raw::kill(pid as i32, sig) };
    }
}

/// Standard Linux signal names for the `done` frame's `signal` field.
fn signal_name(signum: i32) -> Option<&'static str> {
    Some(match signum {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 => "SIGBUS",
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 => "SIGUSR1",
        11 => "SIGSEGV",
        12 => "SIGUSR2",
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        16 => "SIGSTKFLT",
        17 => "SIGCHLD",
        18 => "SIGCONT",
        19 => "SIGSTOP",
        20 => "SIGTSTP",
        21 => "SIGTTIN",
        22 => "SIGTTOU",
        23 => "SIGURG",
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        26 => "SIGVTALRM",
        27 => "SIGPROF",
        28 => "SIGWINCH",
        29 => "SIGIO",
        30 => "SIGPWR",
        31 => "SIGSYS",
        _ => return None,
    })
}

/// The wire's terminal error frame — shared by exec and dispatch.
pub fn error_frame(id: u64, code: ErrorCode, message: impl Into<String>) -> Frame {
    Frame::Response(Response::Error {
        id,
        code,
        message: message.into(),
        timeout_sec: None,
    })
}

fn spawn_bash(req: &ExecReq) -> std::io::Result<tokio::process::Child> {
    let mut cmd = Command::new("bash");
    // pre_exec is unsafe: the closure runs in the forked child before exec.
    unsafe {
        cmd.arg("-c")
            .arg(&req.command)
            // The request's cwd is used as given — the extension owns the
            // path policy (Global Constraints).
            .current_dir(&req.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .pre_exec(|| {
                // Own process group, so a timeout or cancel kills the whole
                // tree (pi spawns bash detached and killProcessTree's the group).
                let rc = raw::setpgid(0, 0);
                if rc == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
    }
    cmd.spawn()
}

/// One pipe into the frame channel: every read becomes exactly one item.
fn spawn_reader(
    mut pipe: impl tokio::io::AsyncRead + Send + Unpin + 'static,
    stream: Stream,
    tx: mpsc::Sender<(Stream, Vec<u8>)>,
) {
    tokio::spawn(async move {
        let mut buf = vec![0u8; MAX_DATA_BYTES];
        loop {
            match pipe.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send((stream, buf[..n].to_vec())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
}

/// Run one `exec` request: stream both pipes as data frames (one per read,
/// ≤ [`MAX_DATA_BYTES`] raw each), then exactly one terminal frame —
/// `done` on a normal finish, `error(timeout)` carrying `timeoutSec`, or
/// `error(aborted)`.
pub async fn run(
    id: u64,
    req: ExecReq,
    sink: &mut dyn FrameSink,
    mut cancel: Cancel,
    active: &ActiveExecs,
) {
    let _permit = inflight().acquire().await;

    let mut child = match spawn_bash(&req) {
        Ok(child) => child,
        Err(e) => {
            sink.send(error_frame(
                id,
                ErrorCode::BadRequest,
                format!("failed to spawn bash: {e}"),
            ));
            return;
        }
    };
    let pid = child.id().unwrap_or(0);
    active.insert(pid);

    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");

    // Both pipes stream into one channel; one data frame per read — flush
    // per read, never per buffer boundary.
    let (tx, mut rx) = mpsc::channel::<(Stream, Vec<u8>)>(16);
    spawn_reader(stdout, Stream::Stdout, tx.clone());
    spawn_reader(stderr, Stream::Stderr, tx);

    let mut stdout_bytes: u64 = 0;
    let mut timed_out = false;
    let mut cancelled = false;
    let mut cancel_live = true;
    let mut exit_seen = false;
    let mut status: Option<ExitStatus> = None;
    let mut wait_fut = Box::pin(child.wait());
    // Timers are channel signals, not Sleep futures: Sleep is !Unpin and
    // select! branches must be Unpin. With no timeout, timeout_tx stays
    // alive so its recv() pends forever.
    let (timeout_tx, mut timeout_rx) = mpsc::channel::<()>(1);
    // pi ignores a non-positive timeout; mirror that.
    if let Some(s) = req.timeout_sec.filter(|s| *s > 0) {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(s)).await;
            let _ = timeout_tx.send(());
        });
    }

    // Phase 1 — stream while the command runs. Ends on exit, timeout, or
    // closed pipes; a cancel kills the tree but lets the drain finish.
    #[derive(PartialEq)]
    enum Outcome {
        Exited,
        TimedOut,
        PipesDone,
    }
    let outcome = loop {
        tokio::select! {
            chunk = rx.recv() => match chunk {
                Some((stream, bytes)) => {
                    if stream == Stream::Stdout {
                        stdout_bytes += bytes.len() as u64;
                    }
                    sink.send(Frame::Response(Response::Data {
                        id,
                        stream,
                        data: encode_b64(&bytes),
                    }));
                }
                None => break Outcome::PipesDone,
            },
            exited = &mut wait_fut, if !exit_seen => {
                status = exited.ok();
                exit_seen = true;
                break Outcome::Exited;
            }
            fired = cancel.wait(), if cancel_live => {
                cancel_live = false;
                if fired {
                    cancelled = true;
                    // pi kills the whole tree with SIGKILL on abort.
                    kill_group(pid, raw::SIGKILL);
                }
                // Keep draining what is already in flight; the SIGKILL ends
                // the child and the Exited branch finishes the op.
            }
            _ = timeout_rx.recv() => {
                timed_out = true;
                // TERM first — a well-behaved command exits on its own.
                kill_group(pid, raw::SIGTERM);
                break Outcome::TimedOut;
            }
        }
    };

    if outcome == Outcome::TimedOut {
        // Five seconds for the TERM to land, still streaming; then KILL the
        // whole group (the plan's killPhase).
        let (kill_tx, mut kill_rx) = mpsc::channel::<()>(1);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let _ = kill_tx.send(());
        });
        loop {
            tokio::select! {
                chunk = rx.recv() => match chunk {
                    Some((stream, bytes)) => {
                        if stream == Stream::Stdout {
                            stdout_bytes += bytes.len() as u64;
                        }
                        sink.send(Frame::Response(Response::Data {
                            id,
                            stream,
                            data: encode_b64(&bytes),
                        }));
                    }
                    None => break,
                },
                exited = &mut wait_fut, if !exit_seen => {
                    status = exited.ok();
                    exit_seen = true;
                    break;
                }
                _ = kill_rx.recv() => {
                    kill_group(pid, raw::SIGKILL);
                    break;
                }
            }
        }
    }

    // pi gives trailing stdio a 100 ms grace after the child exits before
    // finalising; descendants holding the pipes are cut off there.
    let (grace_tx, mut grace_rx) = mpsc::channel::<()>(1);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = grace_tx.send(());
    });
    loop {
        tokio::select! {
            chunk = rx.recv() => match chunk {
                Some((stream, bytes)) => {
                    if stream == Stream::Stdout {
                        stdout_bytes += bytes.len() as u64;
                    }
                    sink.send(Frame::Response(Response::Data {
                        id,
                        stream,
                        data: encode_b64(&bytes),
                    }));
                }
                None => break,
            },
            _ = grace_rx.recv() => break,
        }
    }

    // Reap before answering, so no zombie is left behind (immediate after
    // the KILL above; on the pipes-done path the child has already exited).
    if !exit_seen {
        status = wait_fut.await.ok();
    }
    active.remove(pid);

    // Exactly one terminal frame per request id. pi checks `aborted` before
    // `timedOut`, and both precede the exit-status path.
    if cancelled {
        sink.send(error_frame(id, ErrorCode::Aborted, "command aborted"));
    } else if timed_out {
        let secs = req.timeout_sec.unwrap_or(0);
        sink.send(Frame::Response(Response::Error {
            id,
            code: ErrorCode::Timeout,
            message: format!("command timed out after {secs} seconds"),
            timeout_sec: req.timeout_sec,
        }));
    } else {
        let Some(status) = status else {
            sink.send(error_frame(
                id,
                ErrorCode::Internal,
                "child exited without a status",
            ));
            return;
        };
        let signum = status.signal();
        sink.send(Frame::Response(Response::Done {
            id,
            // pi's contract: a signal death reports 128 + signum.
            exit_code: status.code().unwrap_or_else(|| 128 + signum.unwrap_or(0)),
            signal: signum.and_then(signal_name).map(str::to_string),
            pid,
            timed_out: false,
            stdout_bytes,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{decode_b64, ErrorCode, Frame, Response, Stream};
    use std::time::{Duration, Instant};

    /// Collects every frame an op sends; the terminal frame is the last one.
    #[derive(Default)]
    struct VecSink {
        frames: Vec<Frame>,
    }

    impl FrameSink for VecSink {
        fn send(&mut self, frame: Frame) {
            self.frames.push(frame);
        }
    }

    fn temp_cwd(tag: &str) -> String {
        let dir =
            std::env::temp_dir().join(format!("pi-remote-exec-{}-{}", std::process::id(), tag));
        std::fs::create_dir_all(&dir).expect("temp cwd");
        dir.to_string_lossy().into_owned()
    }

    fn req(command: &str, tag: &str, timeout_sec: Option<u64>) -> ExecReq {
        ExecReq {
            command: command.to_string(),
            cwd: temp_cwd(tag),
            timeout_sec,
        }
    }

    fn data_frames(frames: &[Frame]) -> Vec<(Stream, Vec<u8>)> {
        frames
            .iter()
            .filter_map(|f| match f {
                Frame::Response(Response::Data { stream, data, .. }) => {
                    Some((*stream, decode_b64(data).unwrap()))
                }
                _ => None,
            })
            .collect()
    }

    fn terminal(frames: &[Frame]) -> &Frame {
        frames.last().expect("a terminal frame")
    }

    #[tokio::test]
    async fn echo_streams_stdout_data_then_done_exit_code_zero() {
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        run(
            1,
            req("echo hi", "echo", None),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        let frames = sink.frames;
        let data = data_frames(&frames);
        assert_eq!(data.len(), 1);
        assert_eq!(data[0], (Stream::Stdout, b"hi\n".to_vec()));
        assert_eq!(frames.len(), 2, "one data frame plus one terminal");
        match terminal(&frames) {
            Frame::Response(Response::Done {
                exit_code,
                signal,
                timed_out,
                stdout_bytes,
                pid,
                ..
            }) => {
                assert_eq!(*exit_code, 0);
                assert_eq!(*signal, None);
                assert!(!timed_out);
                assert_eq!(*stdout_bytes, 3);
                assert!(*pid > 0);
            }
            other => panic!("expected done, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn exit_7_reports_done_with_exit_code_seven() {
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        run(
            1,
            req("exit 7", "exit7", None),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        match terminal(&sink.frames) {
            Frame::Response(Response::Done {
                exit_code, signal, ..
            }) => {
                assert_eq!(*exit_code, 7);
                assert_eq!(*signal, None);
            }
            other => panic!("expected done, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn kill_self_with_term_reports_exit_code_143_and_signal_sigterm() {
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        run(
            1,
            req("kill -TERM $$", "killterm", None),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        match terminal(&sink.frames) {
            Frame::Response(Response::Done {
                exit_code, signal, ..
            }) => {
                assert_eq!(*exit_code, 143, "128 + 15");
                assert_eq!(signal.as_deref(), Some("SIGTERM"));
            }
            other => panic!("expected done, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn timeout_sec_one_on_sleep_five_reports_error_code_timeout_with_timeout_sec() {
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        let start = Instant::now();
        run(
            1,
            req("sleep 5", "timeout1", Some(1)),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        let elapsed = start.elapsed();
        match terminal(&sink.frames) {
            Frame::Response(Response::Error {
                code,
                timeout_sec,
                message,
                ..
            }) => {
                assert_eq!(*code, ErrorCode::Timeout);
                assert_eq!(*timeout_sec, Some(1));
                assert!(!message.is_empty());
            }
            other => panic!("expected a timeout error, got {other:?}"),
        }
        assert!(
            elapsed >= Duration::from_secs(1),
            "waited the full second: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(4),
            "SIGTERM should end `sleep 5` quickly: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn timeout_sends_sigterm_then_sigkill_after_five_seconds() {
        // A command that ignores SIGTERM: only the kill phase (TERM, then
        // KILL five seconds later) can end it. Observable as the ~6 s delay
        // before the timeout error and the process's absence afterwards —
        // it died by SIGKILL (exit 128 + 9 = 137), which the error frame's
        // `timeout` code plus the dead pid attest to.
        let token = format!("piRemoteT5-{}", std::process::id());
        let command = format!("trap '' TERM; # {token}\nwhile :; do sleep 0.2; done");
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        let start = Instant::now();
        run(
            1,
            req(&command, "timeout5", Some(1)),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        let elapsed = start.elapsed();
        match terminal(&sink.frames) {
            Frame::Response(Response::Error {
                code, timeout_sec, ..
            }) => {
                assert_eq!(*code, ErrorCode::Timeout);
                assert_eq!(*timeout_sec, Some(1));
            }
            other => panic!("expected a timeout error, got {other:?}"),
        }
        assert!(
            elapsed >= Duration::from_millis(5_500),
            "the SIGKILL phase must have been needed (TERM ignored): {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(12),
            "kill phase ran long: {elapsed:?}"
        );
        let pgrep = std::process::Command::new("pgrep")
            .args(["-f", &token])
            .output()
            .expect("pgrep");
        assert!(
            pgrep.stdout.is_empty(),
            "the trap loop must be dead after the kill phase"
        );
    }

    #[tokio::test]
    async fn cancel_frame_mid_command_reports_error_code_aborted() {
        let registry = CancelRegistry::new();
        let cancel = registry.register(1);
        let token = format!("piRemoteT6-{}", std::process::id());
        let command = format!("sleep 30 # {token}");
        let active = ActiveExecs::new();
        let handle = tokio::spawn(async move {
            let start = Instant::now();
            let mut sink = VecSink::default();
            run(1, req(&command, "cancel", None), &mut sink, cancel, &active).await;
            (sink.frames, start.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        registry.cancel(1);
        let (frames, elapsed) = handle.await.unwrap();
        match terminal(&frames) {
            Frame::Response(Response::Error {
                code, timeout_sec, ..
            }) => {
                assert_eq!(*code, ErrorCode::Aborted);
                assert_eq!(*timeout_sec, None, "aborted carries no timeoutSec");
            }
            other => panic!("expected an aborted error, got {other:?}"),
        }
        assert!(
            elapsed < Duration::from_secs(3),
            "abort is immediate: {elapsed:?}"
        );
        let pgrep = std::process::Command::new("pgrep")
            .args(["-f", &token])
            .output()
            .expect("pgrep");
        assert!(pgrep.stdout.is_empty(), "the cancelled sleep must be dead");
    }

    #[tokio::test]
    async fn stdout_and_stderr_interleave_as_data_frames_capped_at_64kib() {
        let command = "(dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\0' 'x') & \
                       (dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\0' 'y' 1>&2); \
                       wait";
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        run(
            1,
            req(command, "interleave", None),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        let frames = sink.frames;
        let data = data_frames(&frames);
        assert!(
            data.iter().any(|(s, _)| *s == Stream::Stdout),
            "stdout must stream: {data:?}"
        );
        assert!(
            data.iter().any(|(s, _)| *s == Stream::Stderr),
            "stderr must stream: {data:?}"
        );
        assert!(
            data.iter().all(|(_, bytes)| bytes.len() <= MAX_DATA_BYTES),
            "every data frame stays within the 64 KiB raw cap"
        );
        let total = |stream: Stream| -> usize {
            data.iter()
                .filter(|(s, _)| *s == stream)
                .map(|(_, b)| b.len())
                .sum()
        };
        assert_eq!(total(Stream::Stdout), 200 * 1024);
        assert_eq!(total(Stream::Stderr), 200 * 1024);
        assert!(
            data.len() >= 4,
            "output arrives in multiple chunks: {}",
            data.len()
        );
        match terminal(&frames) {
            Frame::Response(Response::Done { exit_code, .. }) => assert_eq!(*exit_code, 0),
            other => panic!("expected done, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn data_frames_are_flushed_per_read_not_per_buffer_boundary() {
        // Two bursts separated by a pause: each read emits its own frame —
        // the agent never waits to fill a buffer before sending.
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        run(
            1,
            req("printf AAA; sleep 0.3; printf BBB", "flush", None),
            &mut sink,
            Cancel::none(),
            &active,
        )
        .await;
        let data = data_frames(&sink.frames);
        assert_eq!(
            data.len(),
            2,
            "one frame per read, not coalesced across the pause: {data:?}"
        );
        assert_eq!(data[0], (Stream::Stdout, b"AAA".to_vec()));
        assert_eq!(data[1], (Stream::Stdout, b"BBB".to_vec()));
    }

    #[tokio::test]
    async fn thirty_third_inflight_command_waits_on_the_semaphore() {
        let mut held = Vec::new();
        for _ in 0..MAX_INFLIGHT {
            let permit = tokio::time::timeout(Duration::from_secs(30), inflight().acquire())
                .await
                .expect("the other in-flight tests release their permits")
                .expect("the semaphore stays open");
            held.push(permit);
        }
        // Zero permits left: a 33rd command must queue, not start.
        let mut sink = VecSink::default();
        let active = ActiveExecs::new();
        let queued = tokio::time::timeout(
            Duration::from_millis(500),
            run(
                1,
                req("true", "inflight", None),
                &mut sink,
                Cancel::none(),
                &active,
            ),
        )
        .await;
        assert!(queued.is_err(), "the 33rd in-flight command must wait");
        assert!(sink.frames.is_empty(), "nothing ran without a permit");
        // Free one permit: the command proceeds.
        held.pop();
        let mut sink2 = VecSink::default();
        tokio::time::timeout(
            Duration::from_secs(10),
            run(
                1,
                req("true", "inflight", None),
                &mut sink2,
                Cancel::none(),
                &ActiveExecs::new(),
            ),
        )
        .await
        .expect("completes once a permit frees");
        assert!(matches!(
            terminal(&sink2.frames),
            Frame::Response(Response::Done { exit_code: 0, .. })
        ));
    }
}
