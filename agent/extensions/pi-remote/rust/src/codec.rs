//! NDJSON wire codec for `pi-remote-agent`.
//!
//! The wire contract (mirrored verbatim by `agent/extensions/lib/remote-protocol.ts`,
//! Task 6 of the pi-remote plan):
//!
//! | Frame     | Shape                                                                              |
//! |-----------|------------------------------------------------------------------------------------|
//! | request   | `{"id":N,"op":"ping"}` · `{"op":"exec",...}` · ... (tagged by `op`)                |
//! | control   | `{"id":N,"type":"cancel"}` — any frame with `type` is control, any with `op` a request |
//! | data      | `{"id":N,"type":"data","stream":"stdout"\|"stderr"\|"file","data":"<b64>"}` (≤ 64 KiB raw) |
//! | result    | `{"id":N,"type":"result", …}` — terminal for non-streaming ops                     |
//! | done      | `{"id":N,"type":"done","exitCode":N,"signal":string\|null,"pid":N,"timedOut":bool,"stdoutBytes":N}` |
//! | error     | `{"id":N,"type":"error","code":CODE,"message":string,"timeoutSec"?:N}` — terminal |
//!
//! A file payload too large for one frame rides `data` frames (C1):
//! `read_file` streams them before its `size`-only result, and a chunked
//! `write_file` request declares the raw `size` with an empty `data` — the
//! payload follows as `data` frames until that many bytes land.
//! Exactly **one** terminal frame per request id. `CODE ∈ bad_request,
//! unknown_op, not_found, permission, not_a_directory, is_a_directory,
//! timeout, aborted, no_search_binary, too_many_operations, internal`.

use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// Protocol version this agent speaks (Task 6 mirrors it as `PROTOCOL_VERSION`).
pub const PROTOCOL_VERSION: u32 = 4;
/// Inbound line cap, in bytes.
pub const MAX_FRAME_BYTES: usize = 1 << 20;
/// Raw bytes per outbound data frame, in bytes.
pub const MAX_DATA_BYTES: usize = 1 << 16;
/// Concurrent in-flight operations the agent bounds at once.
pub const MAX_INFLIGHT: usize = 32;
/// Agent version, reported by `ping` and `--version`.
pub const AGENT_VERSION: &str = "0.4.0";

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/// One NDJSON frame, in either direction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Frame {
    /// Inbound request — tagged by `op`.
    Request(Request),
    /// Inbound control frame — tagged by `type` (only `cancel` so far).
    Control(Control),
    /// Outbound response — tagged by `type` (`data`/`result`/`done`/`error`).
    Response(Response),
    /// A request whose `op` this agent does not know. Still id-tagged so
    /// dispatch can answer it with an `unknown_op` error.
    UnknownRequest { id: u64, op: String },
}

/// The ops this agent implements; `decode_line` routes anything else to
/// [`Frame::UnknownRequest`] (keeping the id for the error reply).
const KNOWN_OPS: [&str; 12] = [
    "ping",
    "cwd",
    "exec",
    "read_file",
    "write_file",
    "mkdir",
    "access",
    "mime",
    "grep",
    "find",
    "stat",
    "readdir",
];

/// Inbound request, tagged by `op` (wire table, Task 2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op")]
pub enum Request {
    #[serde(rename = "ping")]
    Ping { id: u64 },
    #[serde(rename = "cwd")]
    Cwd {
        id: u64,
        /// Absent = get the current cwd; present = move and answer the new one
        /// (the answer is the cwd AFTER the request, so a set confirms itself).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        set: Option<String>,
    },
    #[serde(rename = "exec")]
    Exec {
        id: u64,
        command: String,
        cwd: String,
        #[serde(
            rename = "timeoutSec",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        timeout_sec: Option<u64>,
    },
    #[serde(rename = "read_file")]
    ReadFile { id: u64, path: String },
    #[serde(rename = "write_file")]
    WriteFile {
        id: u64,
        path: String,
        /// Base64 payload — the whole file when it fits one frame, empty
        /// when the payload rides `data` frames (the chunked contract, C1).
        #[serde(default)]
        data: String,
        /// Raw payload size when `data` is empty: the agent waits for
        /// exactly this many bytes across `data` frames (C1).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<u32>,
    },
    #[serde(rename = "mkdir")]
    Mkdir { id: u64, path: String },
    #[serde(rename = "access")]
    Access { id: u64, path: String },
    #[serde(rename = "stat")]
    Stat { id: u64, path: String },
    #[serde(rename = "mime")]
    Mime { id: u64, path: String },
    #[serde(rename = "grep")]
    Grep {
        id: u64,
        pattern: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        glob: Option<String>,
        #[serde(rename = "ignoreCase")]
        ignore_case: bool,
        literal: bool,
        context: u32,
        limit: u32,
    },
    #[serde(rename = "find")]
    Find {
        id: u64,
        pattern: String,
        path: String,
        limit: u32,
    },
    #[serde(rename = "readdir")]
    Readdir { id: u64, path: String },
}

/// Inbound control frame, tagged by `type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum Control {
    #[serde(rename = "cancel")]
    Cancel { id: u64 },
}

/// Which stream a data frame carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stream {
    Stdout,
    Stderr,
    /// A file payload (chunked `read_file`/`write_file`, C1) — not exec output.
    File,
}

/// Outbound response, tagged by `type`. Exactly one terminal frame
/// (`result`/`done`/`error`) per request id; `data` frames stream before it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum Response {
    #[serde(rename = "data")]
    Data {
        id: u64,
        stream: Stream,
        data: String,
    },
    #[serde(rename = "result")]
    Result(ResultFrame),
    #[serde(rename = "done")]
    Done {
        id: u64,
        /// `128 + signum` for signal deaths (pi's contract).
        #[serde(rename = "exitCode")]
        exit_code: i32,
        signal: Option<String>,
        pid: u32,
        #[serde(rename = "timedOut")]
        timed_out: bool,
        #[serde(rename = "stdoutBytes")]
        stdout_bytes: u64,
    },
    #[serde(rename = "error")]
    Error {
        id: u64,
        code: ErrorCode,
        message: String,
        /// Carried on `timeout` errors so the TS side can throw `timeout:<secs>`.
        #[serde(
            rename = "timeoutSec",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        timeout_sec: Option<u64>,
    },
}

/// A `result` frame: `id` plus the op-specific payload fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResultFrame {
    pub id: u64,
    #[serde(flatten)]
    pub body: ResultBody,
}

/// One `readdir` entry: the bare name plus whether its metadata (symlinks
/// followed, like `stat`) says directory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReaddirEntry {
    pub name: String,
    #[serde(rename = "isDir")]
    pub is_dir: bool,
}

/// The op-specific fields of a `result` frame (wire table, Task 2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResultBody {
    Ping {
        protocol: u32,
        version: String,
        user: String,
        home: String,
        cwd: String,
        pid: u32,
    },
    ReadFile {
        /// Absent when the payload streamed as `data` frames (C1): the
        /// result then carries `size` alone.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<String>,
        size: u64,
    },
    /// The cwd a `cwd` op answers: the cwd AFTER the request, so a set
    /// confirms itself. Declared before `Mime` — an untagged `Mime` (all fields
    /// optional) would otherwise swallow the frame.
    Cwd {
        cwd: String,
    },
    WriteFile {
        bytes: u64,
    },
    Access {
        ok: bool,
    },
    /// Declared before `Mime` — an untagged `Mime` (all fields optional)
    /// would otherwise swallow the frame, like `Cwd` above.
    Readdir {
        entries: Vec<ReaddirEntry>,
    },
    Mime {
        mime: Option<String>,
    },
    /// `stat` answers the four numbers the file layer's snapshot identity
    /// needs (ino, size, mtimeMs, ctimeMs) plus `isDir` — the whole point of
    /// the op: the local `fsStat` on a remote path was the E_NOT_FOUND the
    /// better-edit suite hit.
    Stat {
        ino: u64,
        size: u64,
        #[serde(rename = "mtimeMs")]
        mtime_ms: f64,
        #[serde(rename = "ctimeMs")]
        ctime_ms: f64,
        #[serde(rename = "isDir")]
        is_dir: bool,
    },
    Grep {
        matches: Vec<MatchLine>,
        context: Vec<MatchLine>,
        truncated: bool,
        #[serde(rename = "limitReached")]
        limit_reached: bool,
        engine: SearchEngine,
    },
    Find {
        paths: Vec<String>,
        truncated: bool,
        engine: SearchEngine,
    },
    /// `mkdir` answers with a bare result frame — no payload fields.
    #[serde(rename = "mkdir")]
    Mkdir(MkdirBody),
}

/// Payload of the bare `mkdir` result: no fields — and, unlike the untagged
/// variants above, no extra fields are tolerated either.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MkdirBody {}

/// One match (or context) line of a `grep` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchLine {
    pub path: String,
    pub line: u32,
    pub text: String,
}

/// Which binary produced a search result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SearchEngine {
    #[serde(rename = "rg")]
    Rg,
    #[serde(rename = "grep")]
    Grep,
    #[serde(rename = "find")]
    Find,
}

/// Terminal error codes (wire table, Task 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    #[serde(rename = "bad_request")]
    BadRequest,
    #[serde(rename = "unknown_op")]
    UnknownOp,
    #[serde(rename = "not_found")]
    NotFound,
    #[serde(rename = "permission")]
    Permission,
    #[serde(rename = "not_a_directory")]
    NotADirectory,
    #[serde(rename = "is_a_directory")]
    IsADirectory,
    #[serde(rename = "timeout")]
    Timeout,
    #[serde(rename = "aborted")]
    Aborted,
    #[serde(rename = "no_search_binary")]
    NoSearchBinary,
    #[serde(rename = "too_many_operations")]
    TooManyOperations,
    #[serde(rename = "internal")]
    Internal,
}

// ---------------------------------------------------------------------------
// Codec errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    /// A line exceeded [`MAX_FRAME_BYTES`]. `id` is the request's id when
    /// it is recoverable from the raw line — the serve loop answers the
    /// oversize request with `bad_request` instead of dropping it (C1).
    LineTooLong {
        len: usize,
        max: usize,
        id: Option<u64>,
    },
    /// The line was not valid UTF-8 or not valid JSON; `offset` is the byte
    /// position the parser reported.
    BadJson {
        offset: usize,
        message: String,
    },
    BadFrame(String),
}

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LineTooLong { len, max, .. } => {
                write!(f, "frame line of {len} bytes exceeds the {max}-byte cap")
            }
            Self::BadJson { offset, message } => {
                write!(f, "malformed JSON at byte {offset}: {message}")
            }
            Self::BadFrame(message) => write!(f, "unrecognised frame: {message}"),
        }
    }
}

impl std::error::Error for CodecError {}

// ---------------------------------------------------------------------------
// Encode / decode
// ---------------------------------------------------------------------------

/// Decode one line (with or without the trailing newline) into a [`Frame`].
/// The `id` of a request frame's first key, scanned from raw bytes — the
/// serve loop answers an over-cap line with `bad_request` for that id
/// (C1: an oversize request is answered, never silently dropped). Best
/// effort: the first `"id":` occurrence is scanned — and the request path
/// emits its id FIRST, so an over-cap line's id is recovered before the
/// reader poisons. A path containing the `"id":` substring only shadows a
/// non-first id; the first hit is the request's own.
fn extract_id(bytes: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(bytes).ok()?;
    let idx = text.find("\"id\":")? + "\"id\":".len();
    let digits: String = text[idx..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

pub fn decode_line(bytes: &[u8]) -> Result<Frame, CodecError> {
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(CodecError::LineTooLong {
            len: bytes.len(),
            max: MAX_FRAME_BYTES,
            id: extract_id(bytes),
        });
    }
    let text = std::str::from_utf8(bytes).map_err(|e| CodecError::BadJson {
        offset: e.valid_up_to(),
        message: format!("invalid UTF-8: {e}"),
    })?;
    let value: serde_json::Value = serde_json::from_str(text).map_err(|e| CodecError::BadJson {
        offset: e.column(),
        message: e.to_string(),
    })?;
    // An unknown op keeps its id so dispatch can answer `unknown_op`; a
    // malformed *known* op falls through to BadFrame (→ `bad_request`).
    if let Some(op) = value.get("op").and_then(serde_json::Value::as_str) {
        if !KNOWN_OPS.contains(&op) {
            let id = value
                .get("id")
                .and_then(serde_json::Value::as_u64)
                .ok_or_else(|| CodecError::BadFrame("frame has no integer id".to_string()))?;
            return Ok(Frame::UnknownRequest {
                id,
                op: op.to_string(),
            });
        }
    }
    serde_json::from_value(value).map_err(|e| CodecError::BadFrame(e.to_string()))
}

/// Encode a frame as one newline-delimited JSON line.
pub fn encode_line(frame: &Frame) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(frame).expect("frames serialize to JSON without failure");
    bytes.push(b'\n');
    bytes
}

/// Base64-encode a payload (binary-safe wire fields).
pub fn encode_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Decode a base64 payload.
pub fn decode_b64(text: &str) -> Result<Vec<u8>, CodecError> {
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .map_err(|e| CodecError::BadFrame(format!("invalid base64 payload: {e}")))
}

// ---------------------------------------------------------------------------
// FrameReader
// ---------------------------------------------------------------------------

/// Incremental NDJSON reader: buffers bytes, splits on `\n`, and enforces
/// [`MAX_FRAME_BYTES`] on the buffered line.
///
/// Splitting on `\n` never splits a multi-byte UTF-8 sequence (a newline
/// byte cannot appear inside one); UTF-8 validity is validated on decode,
/// not on the byte split.
#[derive(Debug, Default)]
pub struct FrameReader {
    buf: Vec<u8>,
    /// Inside a line that already exceeded [`MAX_FRAME_BYTES`]: swallow
    /// bytes until the next newline so the remainder of the bad line can
    /// never be mistaken for a fresh frame.
    poisoned: bool,
}

impl FrameReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// Append bytes from the stream; returns one result per complete line.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Result<Frame, CodecError>> {
        let mut out = Vec::new();
        self.buf.extend_from_slice(bytes);
        loop {
            if self.poisoned {
                match self.buf.iter().position(|&b| b == b'\n') {
                    Some(pos) => {
                        self.buf.drain(..=pos);
                        self.poisoned = false;
                        continue;
                    }
                    None => {
                        self.buf.clear();
                        return out;
                    }
                }
            }
            match self.buf.iter().position(|&b| b == b'\n') {
                Some(pos) => {
                    let full: Vec<u8> = self.buf.drain(..=pos).collect();
                    let line = &full[..full.len() - 1];
                    out.push(decode_line(line));
                }
                None => {
                    if self.buf.len() > MAX_FRAME_BYTES {
                        // The buffered partial line can never become a valid
                        // frame; reject it now and swallow its remainder.
                        let len = self.buf.len();
                        let id = extract_id(&self.buf);
                        self.buf.clear();
                        self.poisoned = true;
                        out.push(Err(CodecError::LineTooLong {
                            len,
                            max: MAX_FRAME_BYTES,
                            id,
                        }));
                    }
                    return out;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exec_request(timeout: Option<u64>) -> Frame {
        Frame::Request(Request::Exec {
            id: 7,
            command: "echo hi".to_string(),
            cwd: "/srv/app".to_string(),
            timeout_sec: timeout,
        })
    }

    #[test]
    fn request_roundtrip_encodes_op_tag_not_type_tag() {
        for timeout in [Some(30), None] {
            let frame = exec_request(timeout);
            let line = encode_line(&frame);
            let text = String::from_utf8_lossy(&line).to_string();
            assert!(
                text.contains("\"op\":\"exec\""),
                "request must carry the op tag, got: {text}"
            );
            assert!(
                !text.contains("\"type\""),
                "requests must not carry a type tag, got: {text}"
            );
            assert!(
                text.ends_with('\n'),
                "encode_line emits one newline-delimited line"
            );
            // Round-trips with and without the trailing newline.
            assert_eq!(decode_line(&line).unwrap(), frame);
            assert_eq!(decode_line(&line[..line.len() - 1]).unwrap(), frame);
        }
        // An optional field that is absent stays absent on the wire.
        let text = String::from_utf8_lossy(&encode_line(&exec_request(None))).to_string();
        assert!(
            !text.contains("timeoutSec"),
            "None timeoutSec must be omitted, got: {text}"
        );
        let text = String::from_utf8_lossy(&encode_line(&exec_request(Some(3)))).to_string();
        assert!(
            text.contains("\"timeoutSec\":3"),
            "Some timeoutSec must serialize, got: {text}"
        );
    }

    #[test]
    fn reader_rejects_a_line_over_max_frame_bytes() {
        // A complete oversized line is rejected, and the reader resyncs.
        let mut reader = FrameReader::new();
        let mut oversized = vec![b'x'; MAX_FRAME_BYTES + 1];
        oversized.push(b'\n');
        let results = reader.push(&oversized);
        assert_eq!(results.len(), 1);
        match &results[0] {
            Err(CodecError::LineTooLong { max, .. }) => assert_eq!(*max, MAX_FRAME_BYTES),
            other => panic!("expected LineTooLong, got {other:?}"),
        }
        let good = encode_line(&Frame::Request(Request::Ping { id: 2 }));
        let results = reader.push(&good);
        assert_eq!(results.len(), 1);
        assert!(results[0].is_ok(), "reader must resync after a bad line");

        // A partial line past the cap is rejected without waiting for a
        // newline, and the rest of that line is swallowed until the next one.
        let mut reader = FrameReader::new();
        let results = reader.push(&vec![b'y'; MAX_FRAME_BYTES + 1]);
        assert_eq!(results.len(), 1);
        assert!(matches!(results[0], Err(CodecError::LineTooLong { .. })));
        let results = reader.push(b"tail-of-the-oversized-line\n");
        assert!(
            results.is_empty(),
            "poisoned tail must be swallowed, got {results:?}"
        );
        let results = reader.push(&encode_line(&Frame::Request(Request::Ping { id: 3 })));
        assert_eq!(results.len(), 1);
        assert!(results[0].is_ok());
    }

    #[test]
    fn extract_id_recovers_the_id_of_an_over_cap_line_whose_id_is_first() {
        // The request path emits its id FIRST, so an over-cap line's id is
        // recoverable before the reader poisons — even when the path shadows
        // the `"id":` substring (C1's bad_request recovery).
        let frame = Frame::Request(Request::WriteFile {
            id: 7,
            path: "/srv/a\"id\":b".to_string(),
            data: "x".repeat(MAX_FRAME_BYTES),
            size: None,
            mode: None,
        });
        let line = encode_line(&frame);
        assert!(line.len() > MAX_FRAME_BYTES);
        match decode_line(&line) {
            Err(CodecError::LineTooLong { id, .. }) => assert_eq!(id, Some(7)),
            other => panic!("expected LineTooLong with a recoverable id, got {other:?}"),
        }
    }
    #[test]
    fn reader_rejects_malformed_json_with_a_byte_offset() {
        let mut reader = FrameReader::new();
        // Unterminated string: serde_json reports the failure position.
        let results = reader.push(b"{\"id\": 1, \"op\": \n");
        assert_eq!(results.len(), 1);
        match &results[0] {
            Err(CodecError::BadJson { offset, message }) => {
                assert!(
                    *offset > 0,
                    "byte offset must point into the line: {message}"
                );
                assert!(!message.is_empty());
            }
            other => panic!("expected BadJson, got {other:?}"),
        }
        // Non-UTF-8 bytes are rejected too, with an offset.
        let results = reader.push(b"\xff\xfe\n");
        assert_eq!(results.len(), 1);
        assert!(matches!(results[0], Err(CodecError::BadJson { .. })));
    }

    #[test]
    fn cancel_frame_decodes_as_control_not_response() {
        let frame = decode_line(b"{\"id\": 7, \"type\": \"cancel\"}").unwrap();
        match frame {
            Frame::Control(Control::Cancel { id }) => assert_eq!(id, 7),
            other => panic!("cancel must decode as Control, got {other:?}"),
        }
        let line = encode_line(&frame);
        assert_eq!(decode_line(&line).unwrap(), frame);
    }

    #[test]
    fn data_payload_base64_roundtrips_binary_with_nul_and_newline() {
        let binary: Vec<u8> = vec![0, 10, 13, 255, 0, 62, 10, 0];
        let encoded = encode_b64(&binary);
        let frame = Frame::Response(Response::Data {
            id: 3,
            stream: Stream::Stdout,
            data: encoded.clone(),
        });
        let line = encode_line(&frame);
        match decode_line(&line).unwrap() {
            Frame::Response(Response::Data { stream, data, id }) => {
                assert_eq!(id, 3);
                assert_eq!(stream, Stream::Stdout);
                assert_eq!(data, encoded);
                assert_eq!(decode_b64(&data).unwrap(), binary);
            }
            other => panic!("unexpected frame: {other:?}"),
        }
        // Decoding invalid base64 is an error, not a panic.
        assert!(decode_b64("not base64!!").is_err());
    }

    #[test]
    fn cwd_request_roundtrips_with_and_without_a_set() {
        // set absent = get; set present = move and answer the new one. The
        // wire carries the op tag, and `set` only when present — a get frame
        // must not carry it.
        let get = Frame::Request(Request::Cwd { id: 8, set: None });
        let line = encode_line(&get);
        let text = String::from_utf8_lossy(&line).to_string();
        assert!(
            text.contains("\"op\":\"cwd\""),
            "request must carry the op tag, got: {text}"
        );
        assert!(
            !text.contains("\"set\""),
            "set must be omitted when absent, got: {text}"
        );
        assert_eq!(decode_line(&line).unwrap(), get);

        let set = Frame::Request(Request::Cwd {
            id: 9,
            set: Some("/srv/app".to_string()),
        });
        let line = encode_line(&set);
        let text = String::from_utf8_lossy(&line).to_string();
        assert!(
            text.contains("\"set\":\"/srv/app\""),
            "set must serialize when present, got: {text}"
        );
        assert_eq!(decode_line(&line).unwrap(), set);
    }

    #[test]
    fn cwd_result_roundtrips_the_answer_after_the_request() {
        // The answer is the cwd AFTER the request, so a set confirms itself.
        let frame = Frame::Response(Response::Result(ResultFrame {
            id: 8,
            body: ResultBody::Cwd {
                cwd: "/srv/app".to_string(),
            },
        }));
        let line = encode_line(&frame);
        let text = String::from_utf8_lossy(&line).to_string();
        assert!(
            text.contains("\"cwd\":\"/srv/app\""),
            "the cwd must ride the result, got: {text}"
        );
        assert_eq!(decode_line(&line).unwrap(), frame);
    }

    #[test]
    fn readdir_request_roundtrips_with_the_readdir_op_tag() {
        let frame = Frame::Request(Request::Readdir {
            id: 12,
            path: "/srv/app".to_string(),
        });
        let line = encode_line(&frame);
        let text = String::from_utf8_lossy(&line).to_string();
        assert!(
            text.contains("\"op\":\"readdir\""),
            "request must carry the readdir op tag, got: {text}"
        );
        assert!(
            !text.contains("\"type\""),
            "requests must not carry a type tag, got: {text}"
        );
        assert_eq!(decode_line(&line).unwrap(), frame);
        assert_eq!(decode_line(&line[..line.len() - 1]).unwrap(), frame);
    }

    #[test]
    fn readdir_result_roundtrips_entries_with_is_dir_renamed_is_dir() {
        let frame = Frame::Response(Response::Result(ResultFrame {
            id: 12,
            body: ResultBody::Readdir {
                entries: vec![
                    ReaddirEntry {
                        name: "dir".to_string(),
                        is_dir: true,
                    },
                    ReaddirEntry {
                        name: "file".to_string(),
                        is_dir: false,
                    },
                ],
            },
        }));
        let line = encode_line(&frame);
        let text = String::from_utf8_lossy(&line).to_string();
        assert!(
            text.contains("\"isDir\":true"),
            "is_dir must serialize as isDir, got: {text}"
        );
        assert!(
            text.contains("\"isDir\":false"),
            "is_dir must serialize as isDir, got: {text}"
        );
        assert!(
            !text.contains("is_dir"),
            "wire must use isDir only, got: {text}"
        );
        assert_eq!(decode_line(&line).unwrap(), frame);
        // Decoding a wire literal with isDir round-trips back to the same frame.
        let decoded = decode_line(
            b"{\"id\":12,\"type\":\"result\",\"entries\":[{\"name\":\"dir\",\"isDir\":true},{\"name\":\"file\",\"isDir\":false}]}",
        )
        .unwrap();
        assert_eq!(decoded, frame);
    }

    #[test]
    fn wire_constants_match_the_shared_contract() {
        // Task 6 mirrors these by value; pin them here so a silent change
        // breaks the build instead of the wire.
        assert_eq!(PROTOCOL_VERSION, 4);
        assert_eq!(MAX_FRAME_BYTES, 1_048_576);
        assert_eq!(MAX_DATA_BYTES, 65_536);
        assert_eq!(MAX_INFLIGHT, 32);
        assert_eq!(AGENT_VERSION, "0.4.0");
    }
}
