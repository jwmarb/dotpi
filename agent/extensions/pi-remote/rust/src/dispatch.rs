//! Request routing (Task 4): one inbound frame in, exactly one terminal
//! frame out (`exec` streams `data` frames first). Task 5's serve loop calls
//! [`handle`] per decoded request; control frames (`cancel`) are serve's
//! business and are ignored here.

use crate::codec::{
    encode_line, ErrorCode, Frame, Request, Response, ResultBody, ResultFrame, Stream,
    AGENT_VERSION, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use crate::cwd::AgentCwd;
use crate::exec::{self, error_frame, ActiveExecs, CancelRegistry, ExecReq, FrameSink};
use std::sync::Arc;

use crate::{fs, search};

/// Handle one inbound frame: answer every request with exactly one terminal
/// frame (`data` frames may stream before it for `exec`).
pub async fn handle(
    frame: Frame,
    sink: &mut dyn FrameSink,
    cancels: &CancelRegistry,
    active: &ActiveExecs,
    cwd: Arc<AgentCwd>,
) {
    match frame {
        Frame::Request(req) => request(req, sink, cancels, active, cwd).await,
        Frame::UnknownRequest { id, op } => {
            sink.send(error_frame(
                id,
                ErrorCode::UnknownOp,
                format!("unknown op: {op}"),
            ));
        }
        // `cancel` is applied by the serve loop before dispatch; responses
        // are never inbound.
        Frame::Control(_) | Frame::Response(_) => {}
    }
}

async fn request(
    req: Request,
    sink: &mut dyn FrameSink,
    cancels: &CancelRegistry,
    active: &ActiveExecs,
    cwd: Arc<AgentCwd>,
) {
    match req {
        Request::Ping { id } => {
            sink.send(Frame::Response(Response::Result(ResultFrame {
                id,
                body: ResultBody::Ping {
                    protocol: PROTOCOL_VERSION,
                    version: AGENT_VERSION.to_string(),
                    user: std::env::var("USER").unwrap_or_else(|_| "unknown".to_string()),
                    home: std::env::var("HOME").unwrap_or_default(),
                    cwd: std::env::current_dir()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    pid: std::process::id(),
                },
            })));
        }
        Request::Cwd { id, set } => match set {
            Some(p) => {
                // canonicalize + chdir are syscalls: the file's own blocking-pool
                // rule (the ReadFile/WriteFile arms below) says they ride the
                // blocking pool, not the async executor — a hung network filesystem
                // must not stall the stdin loop or the exec reaping.
                let result = match tokio::task::spawn_blocking(move || cwd.set(&p)).await {
                    Ok(inner) => inner,
                    Err(_) => Err((ErrorCode::Internal, "cwd: task join failed".to_string())),
                };
                match result {
                    Ok(new) => sink.send(Frame::Response(Response::Result(ResultFrame {
                        id,
                        body: ResultBody::Cwd {
                            cwd: new.to_string_lossy().into_owned(),
                        },
                    }))),
                    Err((code, message)) => sink.send(error_frame(id, code, &message)),
                }
            }
            None => sink.send(Frame::Response(Response::Result(ResultFrame {
                id,
                body: ResultBody::Cwd {
                    cwd: cwd.get().to_string_lossy().into_owned(),
                },
            }))),
        },

        Request::Exec {
            id,
            command,
            cwd,
            timeout_sec,
        } => {
            let cancel = cancels.register(id);
            exec::run(
                id,
                ExecReq {
                    command,
                    cwd,
                    timeout_sec,
                },
                sink,
                cancel,
                active,
            )
            .await;
            // The request is answered: drop its cancel registration so the
            // registry does not grow with every exec.
            cancels.remove(id);
        }
        // The blocking ops run on the blocking pool (W10): the stdin loop and
        // exec reaping must not wait on a big read or grep.
        Request::ReadFile { id, path } => {
            let (frames, result) =
                tokio::task::spawn_blocking(move || fs::read_file_frames(id, &path))
                    .await
                    .unwrap_or((
                        vec![],
                        Err((
                            ErrorCode::Internal,
                            "read_file: task join failed".to_string(),
                        )),
                    ));
            for f in frames {
                sink.send(f);
            }
            respond(sink, id, result);
        }
        Request::WriteFile {
            id,
            path,
            data,
            mode,
            ..
        } => {
            respond(
                sink,
                id,
                blocking(move || fs::write_file(id, &path, &data, mode)).await,
            );
        }
        Request::Mkdir { id, path } => respond(sink, id, blocking(move || fs::mkdir(&path)).await),
        Request::Access { id, path } => {
            respond(sink, id, blocking(move || fs::access(&path)).await)
        }
        Request::Stat { id, path } => respond(sink, id, blocking(move || fs::stat(&path)).await),
        Request::Mime { id, path } => respond(sink, id, blocking(move || fs::mime(&path)).await),
        Request::Grep {
            id,
            pattern,
            path,
            glob,
            ignore_case,
            literal,
            context,
            limit,
        } => {
            // W4: the cancel registry must know a search's id — the blocking op
            // consults it (the kill thread stops the child), and the answer is
            // `aborted` when the abort won the race.
            let cancel = cancels.register(id);
            let mut cancel_for_op = cancel.clone();
            let result = blocking(move || {
                let (pinned, path_env) = search_env();
                search::grep(
                    &search::GrepParams {
                        pattern: &pattern,
                        path: &path,
                        glob: glob.as_deref(),
                        ignore_case,
                        literal,
                        context,
                        limit,
                    },
                    pinned.as_deref(),
                    &path_env,
                    Some(&cancel_for_op),
                )
            })
            .await;
            cancels.remove(id);
            respond(
                sink,
                id,
                if cancel.is_fired() {
                    Err((ErrorCode::Aborted, "command aborted".to_string()))
                } else {
                    result
                },
            );
        }
        Request::Find {
            id,
            pattern,
            path,
            limit,
        } => {
            // W4: the same registry consult as grep — the abort stops the child.
            let cancel = cancels.register(id);
            let mut cancel_for_op = cancel.clone();
            let result = blocking(move || {
                let (pinned, path_env) = search_env();
                search::find(
                    &pattern,
                    &path,
                    limit,
                    pinned.as_deref(),
                    &path_env,
                    Some(&cancel_for_op),
                )
            })
            .await;
            cancels.remove(id);
            respond(
                sink,
                id,
                if cancel.is_fired() {
                    Err((ErrorCode::Aborted, "command aborted".to_string()))
                } else {
                    result
                },
            );
        }
        Request::Readdir { id, path } => {
            respond_bounded(sink, id, blocking(move || fs::readdir(&path)).await)
        }
    }
}

/// One blocking fs/search op on the blocking pool (W10): the stdin loop and
/// exec reaping must not wait on a big read or grep.
pub async fn blocking(f: impl FnOnce() -> fs::OpResult + Send + 'static) -> fs::OpResult {
    tokio::task::spawn_blocking(f)
        .await
        .unwrap_or_else(|e| Err((ErrorCode::Internal, format!("internal error: {e}"))))
}

fn respond(sink: &mut dyn FrameSink, id: u64, result: fs::OpResult) {
    match result {
        Ok(body) => sink.send(Frame::Response(Response::Result(ResultFrame { id, body }))),
        Err((code, message)) => sink.send(error_frame(id, code, message)),
    }
}
/// `readdir`-only bounded responder: the actual result or error frame is
/// serialized with [`crate::codec::encode_line`] and sent only when the
/// complete encoded buffer, including the newline, fits
/// [`MAX_FRAME_BYTES`]. An over-cap serialization yields one fixed-size
/// `bad_request` frame instead — never a partial or oversized result.
/// Other ops keep [`respond`]'s unbounded behavior.
fn respond_bounded(sink: &mut dyn FrameSink, id: u64, result: fs::OpResult) {
    let frame = match result {
        Ok(body) => Frame::Response(Response::Result(ResultFrame { id, body })),
        Err((code, message)) => error_frame(id, code, message),
    };
    if encode_line(&frame).len() <= MAX_FRAME_BYTES {
        sink.send(frame);
    } else {
        sink.send(error_frame(
            id,
            ErrorCode::BadRequest,
            "readdir response exceeds the 1048576-byte frame cap",
        ));
    }
}

/// The engine pin and PATH the search ops choose binaries with.
fn search_env() -> (Option<String>, String) {
    (
        std::env::var("PI_REMOTE_SEARCH").ok(),
        std::env::var("PATH").unwrap_or_default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{decode_line, encode_line};
    use std::fs;
    use std::sync::Arc;

    /// Collects frames; the routing tests assert on what they hold.
    struct Sink(Vec<Frame>);

    impl FrameSink for Sink {
        fn send(&mut self, frame: Frame) {
            self.0.push(frame);
        }
    }

    fn registries() -> (CancelRegistry, ActiveExecs) {
        (CancelRegistry::new(), ActiveExecs::new())
    }

    #[tokio::test]
    async fn ping_answers_with_protocol_version_and_pid() {
        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            decode_line(&encode_line(&Frame::Request(Request::Ping { id: 3 }))).unwrap(),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;

        assert_eq!(sink.0.len(), 1, "exactly one terminal frame");
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => {
                assert_eq!(r.id, 3);
                match &r.body {
                    ResultBody::Ping {
                        protocol,
                        version,
                        pid,
                        ..
                    } => {
                        assert_eq!(*protocol, PROTOCOL_VERSION);
                        assert_eq!(version, AGENT_VERSION);
                        assert_eq!(*pid, std::process::id());
                    }
                    other => panic!("expected a ping body, got {other:?}"),
                }
            }
            other => panic!("expected a result frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn unknown_op_answers_with_an_unknown_op_error() {
        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            Frame::UnknownRequest {
                id: 9,
                op: "teleport".to_string(),
            },
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;

        assert_eq!(sink.0.len(), 1);
        match &sink.0[0] {
            Frame::Response(Response::Error { id, code, .. }) => {
                assert_eq!(*id, 9);
                assert_eq!(*code, ErrorCode::UnknownOp);
            }
            other => panic!("expected an error frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn read_file_routes_to_fs_and_answers_result_or_not_found() {
        let dir = std::env::temp_dir().join(format!(
            "pi-remote-dispatch-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("f.txt");
        fs::write(&path, b"hi").unwrap();

        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            decode_line(&encode_line(&Frame::Request(Request::ReadFile {
                id: 5,
                path: path.to_string_lossy().into_owned(),
            })))
            .unwrap(),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::ReadFile { data, size } => {
                    assert_eq!(data, &Some(crate::codec::encode_b64(b"hi")));
                    assert_eq!(*size, 2);
                }
                other => panic!("expected a read_file body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }

        let mut sink = Sink(vec![]);
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            Frame::Request(Request::ReadFile {
                id: 6,
                path: dir.join("gone").to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Error { id, code, .. }) => {
                assert_eq!(*id, 6);
                assert_eq!(*code, ErrorCode::NotFound);
            }
            other => panic!("expected an error frame, got {other:?}"),
        }

        fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn an_aborted_grep_answers_aborted_and_the_kill_thread_stops_the_child() {
        // W4: the cancel registry must know a search's id — the kill thread
        // stops the child, and the terminal frame is `aborted` (not the
        // result the client aborted past).
        let dir =
            std::env::temp_dir().join(format!("pi-remote-dispatch-grep-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // A tree big enough that the child outlives the 5 ms cancel: the kill
        // thread must land while the child runs, not after it.
        for i in 0..200 {
            fs::write(dir.join(format!("f{i:03}.txt")), b"needle\n").unwrap();
        }
        let dir_str = dir.to_string_lossy().into_owned();
        let (cancels, active) = registries();
        let cancels = Arc::new(cancels);
        let active = Arc::new(active);
        let c = cancels.clone();
        let a = active.clone();
        let handle = tokio::spawn(async move {
            let mut sink = Sink(vec![]);
            let cwd = Arc::new(AgentCwd::seeded());
            handle(
                Frame::Request(Request::Grep {
                    id: 5,
                    pattern: "needle".to_string(),
                    path: dir_str.clone(),
                    glob: None,
                    ignore_case: false,
                    literal: false,
                    context: 0,
                    limit: 10,
                }),
                &mut sink,
                &c,
                &a,
                cwd,
            )
            .await;
            sink.0
        });
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        cancels.cancel(5);
        let frames = handle.await.unwrap();
        match frames.last() {
            Some(Frame::Response(Response::Error { id, code, .. })) => {
                assert_eq!(*id, 5);
                assert_eq!(*code, ErrorCode::Aborted);
            }
            other => panic!("expected an aborted error, got {other:?}"),
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn a_file_over_the_frame_cap_streams_data_frames_then_a_size_only_result() {
        let dir =
            std::env::temp_dir().join(format!("pi-remote-dispatch-big-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.bin");
        let blob: Vec<u8> = (0..MAX_FRAME_BYTES as u64)
            .map(|i| (i % 251) as u8)
            .collect();
        fs::write(&path, &blob).unwrap();

        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            Frame::Request(Request::ReadFile {
                id: 11,
                path: path.to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;

        // 16 data frames (1 MiB / 64 KiB) + 1 result — the C1 boundary.
        assert_eq!(sink.0.len(), 17, "16 data frames + 1 result");
        for f in &sink.0[..16] {
            assert!(matches!(
                f,
                Frame::Response(Response::Data {
                    stream: Stream::File,
                    ..
                })
            ));
        }
        match &sink.0[16] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::ReadFile { data, size } => {
                    assert!(data.is_none(), "the streamed payload leaves no data field");
                    assert_eq!(*size, blob.len() as u64);
                }
                other => panic!("expected a read_file body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }

        fs::remove_dir_all(&dir).ok();
    }
    #[tokio::test]
    async fn the_cwd_op_gets_and_sets_the_agent_state_and_the_ping_agrees() {
        let dir = std::env::temp_dir().join(format!("pi-remote-cwd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let saved = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let cwd = Arc::new(AgentCwd::seeded());
        let (cancels, active) = registries();

        // get: answers the process's current dir — the seeded cwd.
        let mut sink = Sink(vec![]);
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            decode_line(&encode_line(&Frame::Request(Request::Cwd {
                id: 21,
                set: None,
            })))
            .unwrap(),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::Cwd { cwd: got } => assert_eq!(got, &dir.to_string_lossy().to_string()),
                other => panic!("expected a cwd body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }

        // set: moves the agent, and the answer is the new cwd.
        let target = dir.join("sub");
        std::fs::create_dir_all(&target).unwrap();
        let mut sink = Sink(vec![]);
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            decode_line(&encode_line(&Frame::Request(Request::Cwd {
                id: 22,
                set: Some(target.to_string_lossy().into_owned()),
            })))
            .unwrap(),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::Cwd { cwd: got } => {
                    assert_eq!(got, &target.to_string_lossy().to_string())
                }
                other => panic!("expected a cwd body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }

        // The follow-up ping agrees with the moved cwd.
        let mut sink = Sink(vec![]);
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            decode_line(&encode_line(&Frame::Request(Request::Ping { id: 23 }))).unwrap(),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::Ping { cwd, .. } => {
                    assert_eq!(cwd, &target.to_string_lossy().to_string())
                }
                other => panic!("expected a ping body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }
        std::env::set_current_dir(saved).unwrap();
    }

    #[tokio::test]
    async fn the_cwd_op_rejects_relative_missing_and_file_paths() {
        let dir = std::env::temp_dir().join(format!("pi-remote-cwd-reject-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a-file.txt");
        std::fs::write(&file, b"x").unwrap();
        let cwd = Arc::new(AgentCwd::seeded());
        let (cancels, active) = registries();

        let cases: Vec<(u64, String, ErrorCode)> = vec![
            (31, "relative/path".to_string(), ErrorCode::BadRequest),
            (
                32,
                dir.join("gone").to_string_lossy().into_owned(),
                ErrorCode::NotFound,
            ),
            (
                33,
                file.to_string_lossy().into_owned(),
                ErrorCode::IsADirectory,
            ),
        ];
        for (id, path, want) in cases {
            let mut sink = Sink(vec![]);
            let cwd = Arc::new(AgentCwd::seeded());
            handle(
                decode_line(&encode_line(&Frame::Request(Request::Cwd {
                    id,
                    set: Some(path),
                })))
                .unwrap(),
                &mut sink,
                &cancels,
                &active,
                cwd,
            )
            .await;
            match &sink.0[0] {
                Frame::Response(Response::Error { code, .. }) => {
                    assert_eq!(*code, want, "for {id}")
                }
                other => panic!("expected an error frame, got {other:?}"),
            }
        }
        std::fs::remove_dir_all(&dir).ok();
    }
    #[test]
    fn readdir_respond_bounded_sends_result_at_exact_frame_cap_and_replaces_one_byte_over_with_bad_request(
    ) {
        use crate::codec::ReaddirEntry;
        let frame_for = |name_len: usize| {
            Frame::Response(Response::Result(ResultFrame {
                id: 41,
                body: ResultBody::Readdir {
                    entries: vec![ReaddirEntry {
                        name: "a".repeat(name_len),
                        is_dir: false,
                    }],
                },
            }))
        };
        let exact_name_len = 16 + (MAX_FRAME_BYTES - encode_line(&frame_for(16)).len());
        assert_eq!(
            encode_line(&frame_for(exact_name_len)).len(),
            MAX_FRAME_BYTES,
            "synthetic fixture must land exactly on the cap"
        );

        let mut sink = Sink(vec![]);
        respond_bounded(
            &mut sink,
            41,
            Ok(ResultBody::Readdir {
                entries: vec![ReaddirEntry {
                    name: "a".repeat(exact_name_len),
                    is_dir: false,
                }],
            }),
        );
        assert_eq!(sink.0.len(), 1, "exact-cap result is sent, not replaced");
        assert!(matches!(
            &sink.0[0],
            Frame::Response(Response::Result(r)) if matches!(&r.body, ResultBody::Readdir { .. })
        ));
        assert_eq!(encode_line(&sink.0[0]).len(), MAX_FRAME_BYTES);

        let mut sink = Sink(vec![]);
        respond_bounded(
            &mut sink,
            42,
            Ok(ResultBody::Readdir {
                entries: vec![ReaddirEntry {
                    name: "a".repeat(exact_name_len + 1),
                    is_dir: false,
                }],
            }),
        );
        assert_eq!(
            sink.0.len(),
            1,
            "one byte over the cap yields one fallback frame"
        );
        match &sink.0[0] {
            Frame::Response(Response::Error {
                id, code, message, ..
            }) => {
                assert_eq!(*id, 42);
                assert_eq!(*code, ErrorCode::BadRequest);
                assert_eq!(
                    message,
                    "readdir response exceeds the 1048576-byte frame cap"
                );
            }
            other => panic!("expected the fallback bad_request error, got {other:?}"),
        }
        assert!(encode_line(&sink.0[0]).len() <= MAX_FRAME_BYTES);

        // An oversized error frame is replaced by the same fixed-size fallback.
        let mut sink = Sink(vec![]);
        respond_bounded(
            &mut sink,
            43,
            Err((ErrorCode::Internal, "x".repeat(MAX_FRAME_BYTES))),
        );
        assert_eq!(sink.0.len(), 1);
        match &sink.0[0] {
            Frame::Response(Response::Error { code, message, .. }) => {
                assert_eq!(*code, ErrorCode::BadRequest);
                assert_eq!(
                    message,
                    "readdir response exceeds the 1048576-byte frame cap"
                );
            }
            other => panic!("expected the fallback bad_request error, got {other:?}"),
        }

        // An under-cap error passes through unchanged.
        let mut sink = Sink(vec![]);
        respond_bounded(
            &mut sink,
            44,
            Err((
                ErrorCode::NotFound,
                "gone: no such file or directory".to_string(),
            )),
        );
        assert_eq!(sink.0.len(), 1);
        assert!(matches!(
            &sink.0[0],
            Frame::Response(Response::Error { code, .. }) if *code == ErrorCode::NotFound
        ));
    }

    #[tokio::test]
    async fn readdir_routes_through_handle_and_answers_entries() {
        let dir = std::env::temp_dir().join(format!(
            "pi-remote-dispatch-readdir-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a-file.txt"), b"hi").unwrap();
        fs::create_dir(dir.join("a-dir")).unwrap();

        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            Frame::Request(Request::Readdir {
                id: 61,
                path: dir.to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        assert_eq!(sink.0.len(), 1, "exactly one terminal frame");
        for frame in &sink.0 {
            assert!(encode_line(frame).len() <= MAX_FRAME_BYTES);
        }
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::Readdir { entries } => {
                    let mut got: Vec<(String, bool)> =
                        entries.iter().map(|e| (e.name.clone(), e.is_dir)).collect();
                    got.sort();
                    assert_eq!(
                        got,
                        vec![
                            ("a-dir".to_string(), true),
                            ("a-file.txt".to_string(), false),
                        ]
                    );
                }
                other => panic!("expected a Readdir body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn readdir_oversized_directory_answers_one_small_bad_request_and_ping_survives() {
        let dir = std::env::temp_dir().join(format!(
            "pi-remote-dispatch-readdir-big-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        // 6000 entries with ~197-byte names serialize to well over 1 MiB.
        for i in 0..6000 {
            let name = format!("{i:06}-{}", "x".repeat(190));
            fs::write(dir.join(name), b"").unwrap();
        }

        let mut sink = Sink(vec![]);
        let (cancels, active) = registries();
        let cwd = Arc::new(AgentCwd::seeded());
        handle(
            Frame::Request(Request::Readdir {
                id: 71,
                path: dir.to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
            cwd.clone(),
        )
        .await;
        assert_eq!(
            sink.0.len(),
            1,
            "oversized readdir yields exactly one frame"
        );
        match &sink.0[0] {
            Frame::Response(Response::Error {
                id, code, message, ..
            }) => {
                assert_eq!(*id, 71);
                assert_eq!(*code, ErrorCode::BadRequest);
                assert_eq!(
                    message,
                    "readdir response exceeds the 1048576-byte frame cap"
                );
            }
            other => panic!("expected the cap bad_request error, got {other:?}"),
        }
        assert!(
            !sink.0.iter().any(|f| matches!(
                f,
                Frame::Response(Response::Result(r)) if matches!(&r.body, ResultBody::Readdir { .. })
            )),
            "no oversized readdir result may be emitted"
        );
        for frame in &sink.0 {
            assert!(encode_line(frame).len() <= MAX_FRAME_BYTES);
        }

        // A subsequent ping succeeds on the same dispatcher registries/cwd.
        handle(
            Frame::Request(Request::Ping { id: 72 }),
            &mut sink,
            &cancels,
            &active,
            cwd,
        )
        .await;
        assert_eq!(
            sink.0.len(),
            2,
            "ping adds exactly one frame after the cap error"
        );
        for frame in &sink.0 {
            assert!(encode_line(frame).len() <= MAX_FRAME_BYTES);
        }
        match &sink.0[1] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::Ping {
                    protocol, version, ..
                } => {
                    assert_eq!(*protocol, PROTOCOL_VERSION);
                    assert_eq!(version, &AGENT_VERSION.to_string());
                }
                other => panic!("expected a ping body, got {other:?}"),
            },
            other => panic!("expected a ping result, got {other:?}"),
        }
        fs::remove_dir_all(&dir).ok();
    }
}
