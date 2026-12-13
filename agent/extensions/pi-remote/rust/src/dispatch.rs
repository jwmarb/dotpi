//! Request routing (Task 4): one inbound frame in, exactly one terminal
//! frame out (`exec` streams `data` frames first). Task 5's serve loop calls
//! [`handle`] per decoded request; control frames (`cancel`) are serve's
//! business and are ignored here.

use crate::codec::{
    ErrorCode, Frame, Request, Response, ResultBody, ResultFrame, AGENT_VERSION, PROTOCOL_VERSION,
};
use crate::exec::{self, error_frame, ActiveExecs, CancelRegistry, ExecReq, FrameSink};
use crate::{fs, search};

/// Handle one inbound frame: answer every request with exactly one terminal
/// frame (`data` frames may stream before it for `exec`).
pub async fn handle(
    frame: Frame,
    sink: &mut dyn FrameSink,
    cancels: &CancelRegistry,
    active: &ActiveExecs,
) {
    match frame {
        Frame::Request(req) => request(req, sink, cancels, active).await,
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
        Request::ReadFile { id, path } => respond(sink, id, fs::read_file(&path)),
        Request::WriteFile {
            id,
            path,
            data,
            mode,
        } => respond(sink, id, fs::write_file(id, &path, &data, mode)),
        Request::Mkdir { id, path } => respond(sink, id, fs::mkdir(&path)),
        Request::Access { id, path } => respond(sink, id, fs::access(&path)),
        Request::Stat { id, path } => respond(sink, id, fs::stat(&path)),
        Request::Mime { id, path } => respond(sink, id, fs::mime(&path)),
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
            let params = search::GrepParams {
                pattern: &pattern,
                path: &path,
                glob: glob.as_deref(),
                ignore_case,
                literal,
                context,
                limit,
            };
            respond(sink, id, search_grep(&params));
        }
        Request::Find {
            id,
            pattern,
            path,
            limit,
        } => {
            let (pinned, path_env) = search_env();
            respond(
                sink,
                id,
                search::find(&pattern, &path, limit, pinned.as_deref(), &path_env),
            );
        }
    }
}

fn respond(sink: &mut dyn FrameSink, id: u64, result: fs::OpResult) {
    match result {
        Ok(body) => sink.send(Frame::Response(Response::Result(ResultFrame { id, body }))),
        Err((code, message)) => sink.send(error_frame(id, code, message)),
    }
}

fn search_grep(params: &search::GrepParams) -> fs::OpResult {
    let (pinned, path_env) = search_env();
    search::grep(params, pinned.as_deref(), &path_env)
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
        handle(
            decode_line(&encode_line(&Frame::Request(Request::Ping { id: 3 }))).unwrap(),
            &mut sink,
            &cancels,
            &active,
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
        handle(
            Frame::UnknownRequest {
                id: 9,
                op: "teleport".to_string(),
            },
            &mut sink,
            &cancels,
            &active,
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
        handle(
            Frame::Request(Request::ReadFile {
                id: 5,
                path: path.to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
        )
        .await;
        match &sink.0[0] {
            Frame::Response(Response::Result(r)) => match &r.body {
                ResultBody::ReadFile { data, size } => {
                    assert_eq!(data, &crate::codec::encode_b64(b"hi"));
                    assert_eq!(*size, 2);
                }
                other => panic!("expected a read_file body, got {other:?}"),
            },
            other => panic!("expected a result frame, got {other:?}"),
        }

        let mut sink = Sink(vec![]);
        handle(
            Frame::Request(Request::ReadFile {
                id: 6,
                path: dir.join("gone").to_string_lossy().into_owned(),
            }),
            &mut sink,
            &cancels,
            &active,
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
}
