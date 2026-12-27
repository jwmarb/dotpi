mod codec;
mod cwd;
mod dispatch;
mod exec;
mod fs;
mod search;

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use codec::{
    decode_b64, encode_b64, Control, ErrorCode, Frame, FrameReader, Request, Response,
    MAX_FRAME_BYTES, MAX_INFLIGHT,
};
use cwd::AgentCwd;
use exec::{ActiveExecs, CancelRegistry, FrameSink};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!(
                "pi-remote-agent {} (protocol {})",
                codec::AGENT_VERSION,
                codec::PROTOCOL_VERSION
            );
        }
        Some("serve") => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("tokio multi-thread runtime");
            runtime.block_on(serve());
        }
        _ => {
            eprintln!("usage: pi-remote-agent <--version|serve>");
            std::process::exit(2);
        }
    }
}

/// stdout behind a mutex, one flush per frame — frames never interleave.
struct LineSink {
    out: Arc<Mutex<std::io::Stdout>>,
}

impl FrameSink for LineSink {
    fn send(&mut self, frame: Frame) {
        let bytes = codec::encode_line(&frame);
        if let Ok(mut handle) = self.out.lock() {
            let _ = handle.write_all(&bytes);
            let _ = handle.flush();
        }
    }
}

/// What the stdin reader forwards to the serve loop.
enum Inbound {
    Cancel(u64),
    Op(u64, Frame),
    /// A chunk of a chunked write's payload (C1).
    Data(u64, Vec<u8>),
    /// An over-cap line whose id is recoverable — answered `bad_request` (C1).
    BadLine(u64),
}
fn request_id(req: &codec::Request) -> u64 {
    match req {
        codec::Request::Ping { id } => *id,
        codec::Request::Cwd { id, .. } => *id,
        codec::Request::Exec { id, .. } => *id,
        codec::Request::ReadFile { id, .. } => *id,
        codec::Request::WriteFile { id, .. } => *id,
        codec::Request::Mkdir { id, .. } => *id,
        codec::Request::Access { id, .. } => *id,
        codec::Request::Stat { id, .. } => *id,
        codec::Request::Mime { id, .. } => *id,
        codec::Request::Grep { id, .. } => *id,
        codec::Request::Find { id, .. } => *id,
        codec::Request::Readdir { id, .. } => *id,
    }
}

/// Spawn one request's task: the in-flight semaphore, the dispatch, and the
/// panic guard — a panic becomes an `internal` error for that id, and the
/// loop survives.
fn spawn_op(
    tasks: &mut tokio::task::JoinSet<()>,
    frame: Frame,
    id: u64,
    sem: Arc<tokio::sync::Semaphore>,
    cancels: Arc<CancelRegistry>,
    active: Arc<ActiveExecs>,
    out: Arc<Mutex<std::io::Stdout>>,
    cwd: Arc<AgentCwd>,
) {
    tasks.spawn(async move {
        if sem.acquire().await.is_err() {
            return; // semaphore closed — nothing left to serve
        }
        let out_op = out.clone();
        let inner = tokio::spawn(async move {
            let mut sink = LineSink { out: out_op };
            dispatch::handle(frame, &mut sink, &cancels, &active, cwd).await;
        });
        if inner.await.is_err() {
            let mut sink = LineSink { out };
            sink.send(exec::error_frame(id, ErrorCode::Internal, "internal error"));
        }
    });
}

/// The serve loop: stdin frames in, exactly one terminal frame per request
/// id out. stdin EOF drains the in-flight ops — every request keeps its
/// terminal frame — and exits 0; SIGTERM/SIGINT cancel every op, kill every
/// child, and exit 0.
async fn serve() {
    let cancels = Arc::new(CancelRegistry::new());
    let active = Arc::new(ActiveExecs::new());
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let sem = Arc::new(tokio::sync::Semaphore::new(MAX_INFLIGHT));
    let cwd = Arc::new(AgentCwd::seeded());

    // The blocking stdin reader lives off the runtime; it only decodes and
    // forwards. FrameReader enforces the 1 MiB cap: an over-long line is
    // rejected and its remainder swallowed until the next newline.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
    std::thread::spawn({
        let tx = tx.clone();
        move || {
            let forward = |decoded: Result<Frame, codec::CodecError>| match decoded {
                Ok(Frame::Control(Control::Cancel { id })) => {
                    let _ = tx.send(Inbound::Cancel(id));
                }
                Ok(Frame::Request(req)) => {
                    let id = request_id(&req);
                    let _ = tx.send(Inbound::Op(id, Frame::Request(req)));
                }
                Ok(Frame::UnknownRequest { id, op }) => {
                    let _ = tx.send(Inbound::Op(id, Frame::UnknownRequest { id, op }));
                }
                // An inbound data frame is a chunk of a write's payload (C1).
                Ok(Frame::Response(Response::Data { id, data, .. })) => match decode_b64(&data) {
                    Ok(bytes) => {
                        let _ = tx.send(Inbound::Data(id, bytes));
                    }
                    Err(e) => eprintln!("pi-remote-agent: dropping bad data frame: {e}"),
                },
                // Other response types are never inbound.
                Ok(Frame::Response(_)) => {}
                // Responses are never inbound; bad lines are logged, not
                // answered — except an over-cap line whose id IS recoverable:
                // answer it `bad_request` (C1).
                Err(codec::CodecError::LineTooLong { id: Some(id), .. }) => {
                    let _ = tx.send(Inbound::BadLine(id));
                }
                Err(e) => eprintln!("pi-remote-agent: dropping bad frame: {e}"),
            };
            let mut reader = FrameReader::new();
            let stdin = std::io::stdin();
            let mut lock = stdin.lock();
            let mut chunk = [0u8; 8192];
            let mut last_was_newline = true;
            loop {
                let n = match lock.read(&mut chunk) {
                    Ok(0) => break, // EOF
                    Ok(n) => n,
                    Err(_) => break, // closed pipe
                };
                last_was_newline = chunk[n - 1] == b'\n';
                for decoded in reader.push(&chunk[..n]) {
                    forward(decoded);
                }
            }
            // A final line without its newline still counts as a frame.
            if !last_was_newline {
                for decoded in reader.push(b"\n") {
                    forward(decoded);
                }
            }
        }
    });
    // The reader thread holds the only remaining sender: when it ends (EOF),
    // rx.recv() yields None and the loop drains.
    drop(tx);

    let mut tasks: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    // The chunked-write accumulator (C1): a write's request frame registers
    // its parameters; its payload rides data frames until the size lands.
    let mut writes = fs::WriteAccumulator::new();
    loop {
        tokio::select! {
            inbound = rx.recv() => {
                // The reader thread ended (EOF): drain below.
                let Some(inbound) = inbound else { break };
                match inbound {
                    Inbound::Cancel(id) => {
                        cancels.cancel(id);
                        // W6: an aborted chunked write leaves no entry behind.
                        writes.remove(id);
                    }
                    Inbound::Op(id, frame) => {
                        if let Frame::Request(Request::WriteFile { path, mode, data, size, .. }) = &frame {
                            if data.is_empty() {
                                // A chunked write's request frame: register the
                                // write (or answer an empty write now).
                                if size.unwrap_or(0) == 0 {
                                    spawn_op(&mut tasks, frame, id, sem.clone(), cancels.clone(), active.clone(), out.clone(), cwd.clone());
                                } else {
                                    // W6: the cancel registry knows the write's id,
                                    // so a cancel can evict the pending entry.
                                    writes.expect(id, path.clone(), *mode, size.unwrap());
                                    cancels.register(id);
                                }
                                continue;
                            }
                        }
                        spawn_op(&mut tasks, frame, id, sem.clone(), cancels.clone(), active.clone(), out.clone(), cwd.clone());
                    }
                    Inbound::Data(id, bytes) => {
                        if let Some(w) = writes.feed(id, &bytes) {
                            // The write completed: drop its cancel registration (W6).
                            cancels.remove(id);
                            // The last chunk landed: run the write as a normal
                            // request (the full payload rides one frame).
                            let frame = Frame::Request(Request::WriteFile {
                                id: w.id,
                                path: w.path,
                                data: encode_b64(&w.bytes),
                                size: Some(w.bytes.len() as u64),
                                mode: w.mode,
                            });
                            spawn_op(&mut tasks, frame, id, sem.clone(), cancels.clone(), active.clone(), out.clone(), cwd.clone());
                        }
                    }
                    Inbound::BadLine(id) => {
                        // An over-cap line whose id is recoverable: answer it
                        // `bad_request` instead of dropping it (C1).
                        let mut sink = LineSink { out: out.clone() };
                        sink.send(exec::error_frame(
                            id,
                            ErrorCode::BadRequest,
                            &format!("frame line exceeds the {}-byte cap", MAX_FRAME_BYTES),
                        ));
                    }
                }
            }
            _ = shutdown(cancels.clone(), active.clone()) => {
                // shutdown() already cancelled every op and killed every
                // child; leave without draining.
                std::process::exit(0);
            }
        }
    }

    // stdin EOF: the client is gone — evict the pending writes, then drain the
    // in-flight ops so every request keeps its terminal frame, and exit 0.
    writes.drain();
    while tasks.join_next().await.is_some() {}
    cancels.cancel_all();
    active.kill_all();
}

/// Resolve on SIGTERM or SIGINT, after cancelling every in-flight op and
/// killing every child, so the process can exit 0 leaving nothing behind.
async fn shutdown(cancels: Arc<CancelRegistry>, active: Arc<ActiveExecs>) {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("SIGTERM handler");
    let mut intr = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .expect("SIGINT handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = intr.recv() => {}
    }
    cancels.cancel_all();
    active.kill_all();
}
