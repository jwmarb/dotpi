//! Filesystem ops (Task 4): `read_file`, `write_file`, `mkdir`, `access`,
//! `mime`, `readdir`. Paths are used **as given** — the extension owns the path policy
//! (Global Constraints). Error codes follow the wire table; `write_file` is
//! atomic (temp in the same directory, then rename).

use crate::codec::{
    decode_b64, encode_b64, ErrorCode, Frame, MkdirBody, ReaddirEntry, Response, ResultBody,
    Stream, MAX_DATA_BYTES, MAX_FRAME_BYTES,
};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

/// An op answer: the wire `result` body, or an error code plus message.
pub type OpResult = Result<ResultBody, (ErrorCode, String)>;

/// Map an `io::Error` onto the wire's error codes.
fn io_error(path: &str, e: &std::io::Error) -> (ErrorCode, String) {
    let code = match e.kind() {
        std::io::ErrorKind::PermissionDenied => ErrorCode::Permission,
        std::io::ErrorKind::NotFound => ErrorCode::NotFound,
        std::io::ErrorKind::IsADirectory => ErrorCode::IsADirectory,
        std::io::ErrorKind::NotADirectory => ErrorCode::NotADirectory,
        _ => ErrorCode::Internal,
    };
    (code, format!("{path}: {e}"))
}

/// Overhead a single-frame `read_file` result leaves for its JSON envelope
/// (`{"id":…,"type":"result","data":"…","size":…}`): 128 bytes cover a
/// 20-digit id and size plus the punctuation. The TS mirror
/// (`MAX_SINGLE_FRAME_BYTES` in remote-protocol.ts) computes the same
/// boundary — both sides must agree on it.
const RESULT_FRAME_OVERHEAD: usize = 128;

/// `read_file`: the payload as frames — one result frame when the b64 fits
/// [`MAX_FRAME_BYTES`], `data` frames + a size-only result when it does not
/// (the >786 KiB boundary, C1). Returns the frames to send, then the result.
pub fn read_file_frames(id: u64, path: &str) -> (Vec<Frame>, OpResult) {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => return (vec![], Err(io_error(path, &e))),
    };
    // Decide on the RAW length: base64 inflates 4/3, so a raw size at or
    // below (MAX_FRAME_BYTES - RESULT_FRAME_OVERHEAD) * 3 / 4 always fits one
    // frame — the boundary the TS mirror (MAX_SINGLE_FRAME_BYTES) pins. The
    // full base64 is NOT computed before the decision: a large read holds the
    // raw bytes plus one per-chunk base64 only (W5).
    if bytes.len() <= ((MAX_FRAME_BYTES - RESULT_FRAME_OVERHEAD) * 3) / 4 {
        let b64 = encode_b64(&bytes);
        return (
            vec![],
            Ok(ResultBody::ReadFile {
                data: Some(b64),
                size: bytes.len() as u64,
            }),
        );
    }
    let mut frames = Vec::with_capacity(bytes.len() / MAX_DATA_BYTES + 1);
    for chunk in bytes.chunks(MAX_DATA_BYTES) {
        frames.push(Frame::Response(Response::Data {
            id,
            stream: Stream::File,
            data: encode_b64(chunk),
        }));
    }
    (
        frames,
        Ok(ResultBody::ReadFile {
            data: None,
            size: bytes.len() as u64,
        }),
    )
}

/// `write_file`: atomic — temp in the **same** directory, chmod, rename.
/// The existing file's mode is preserved; a missing file takes the request's
/// `mode` (default 0644).
pub fn write_file(id: u64, path: &str, data_b64: &str, mode: Option<u32>) -> OpResult {
    let bytes = decode_b64(data_b64).map_err(|e| {
        (
            ErrorCode::BadRequest,
            format!("write_file: invalid base64: {e}"),
        )
    })?;
    let p = Path::new(path);
    if p.is_dir() {
        return Err((ErrorCode::IsADirectory, format!("{path}: is a directory")));
    }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| io_error(path, &e))?;
    }
    let existing = fs::metadata(p)
        .ok()
        .map(|m| m.permissions().mode() & 0o7777);
    let target_mode = existing.or(mode.map(|m| m & 0o7777)).unwrap_or(0o644);
    let tmp = p.with_file_name(format!(".pi-remote-{id}.tmp"));
    let result = (|| -> std::io::Result<()> {
        // create_new: the temp name is guessable (`.pi-remote-<id>.tmp`), so
        // a pre-existing entry (a crashed predecessor) fails loudly instead
        // of being followed or overwritten silently.
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(&bytes)?;
        file.set_permissions(fs::Permissions::from_mode(target_mode))?;
        drop(file);
        fs::rename(&tmp, p)?;
        Ok(())
    })();
    if let Err(e) = result {
        // Never leave the temp behind on a failed write: the create_new
        // refusal (and every other failure) removes the entry, so the name
        // self-heals — a retry of the same id is not refused again (W6).
        let _ = fs::remove_file(&tmp);
        return Err(io_error(path, &e));
    }
    Ok(ResultBody::WriteFile {
        bytes: bytes.len() as u64,
    })
}

/// Collects the data frames of one chunked `write_file` (C1): the request
/// declares `size`, the payload rides `data` frames, and the write runs when
/// the last chunk lands.
#[derive(Default)]
pub struct WriteAccumulator {
    pending: HashMap<u64, PendingWrite>,
}

struct PendingWrite {
    path: String,
    mode: Option<u32>,
    size: u64,
    buf: Vec<u8>,
}

/// A chunked write whose declared size has landed.
pub struct CompletedWrite {
    pub id: u64,
    pub path: String,
    pub mode: Option<u32>,
    pub bytes: Vec<u8>,
}

impl WriteAccumulator {
    pub fn new() -> Self {
        Self {
            pending: HashMap::new(),
        }
    }

    /// Register a chunked write's parameters when its request frame lands.
    pub fn expect(&mut self, id: u64, path: String, mode: Option<u32>, size: u64) {
        self.pending.insert(
            id,
            PendingWrite {
                path,
                mode,
                size,
                buf: Vec::new(),
            },
        );
    }

    /// Feed one data frame; returns the completed write once `size` bytes
    /// have landed. More than `size` is truncated to `size` (defensive).
    pub fn feed(&mut self, id: u64, bytes: &[u8]) -> Option<CompletedWrite> {
        let w = self.pending.get_mut(&id)?;
        w.buf.extend_from_slice(bytes);
        if (w.buf.len() as u64) < w.size {
            return None;
        }
        let w = self.pending.remove(&id)?;
        let mut bytes = w.buf;
        bytes.truncate(w.size as usize);
        Some(CompletedWrite {
            id,
            path: w.path,
            mode: w.mode,
            bytes,
        })
    }

    /// Evict one pending write — a cancel (client timeout/abort) leaves no
    /// entry behind: the write never lands, and its entry never grows the map
    /// for the process's lifetime (W6).
    pub fn remove(&mut self, id: u64) {
        self.pending.remove(&id);
    }

    /// Evict every pending write — stdin EOF (the client is gone) empties the
    /// accumulator (W6).
    pub fn drain(&mut self) {
        self.pending.clear();
    }

    /// Whether an entry is pending — the test seam for the eviction above.
    pub fn is_pending(&self, id: u64) -> bool {
        self.pending.contains_key(&id)
    }
}

/// `mkdir -p`: recursive, idempotent.
pub fn mkdir(path: &str) -> OpResult {
    fs::create_dir_all(path).map_err(|e| {
        if Path::new(path).exists() && !Path::new(path).is_dir() {
            (
                ErrorCode::IsADirectory,
                format!("{path}: exists and is not a directory"),
            )
        } else {
            io_error(path, &e)
        }
    })?;
    Ok(ResultBody::Mkdir(MkdirBody {}))
}

/// `access`: `ok: true` when readable; a missing path is a `not_found`
/// error; exists-but-unreadable is a clean `ok: false`.
pub fn access(path: &str) -> OpResult {
    match fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err((
            ErrorCode::NotFound,
            format!("{path}: no such file or directory"),
        )),
        Err(e) => Err(io_error(path, &e)),
        Ok(_) => Ok(ResultBody::Access {
            ok: std::fs::File::open(path).is_ok(),
        }),
    }
}
/// `stat`: the four numbers the file layer's snapshot identity needs, plus
/// `isDir`. The local `fsStat` on a remote path was the E_NOT_FOUND the
/// better-edit suite hit — this is the remote stat seam.
///
/// mtime/ctime are the `MetadataExt` seconds scaled to milliseconds (the
/// TS `FileStats` uses ms); a missing path is a `not_found` error.
pub fn stat(path: &str) -> OpResult {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path).map_err(|e| io_error(path, &e))?;
    Ok(ResultBody::Stat {
        ino: meta.ino(),
        size: meta.size(),
        mtime_ms: meta.mtime() as f64 * 1000.0,
        ctime_ms: meta.ctime() as f64 * 1000.0,
        is_dir: meta.is_dir(),
    })
}
/// `readdir`: one entry per `read_dir` item, in the directory's own order —
/// no sorting or limiting. Each entry's `isDir` comes from
/// `fs::metadata(entry.path())`, so symlinks are followed like `stat`; a
/// metadata failure (e.g. a dangling symlink) is an error, never a silently
/// skipped entry.
pub fn readdir(path: &str) -> OpResult {
    let read_dir = fs::read_dir(path).map_err(|e| io_error(path, &e))?;
    let mut entries = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|e| io_error(path, &e))?;
        let metadata = fs::metadata(entry.path()).map_err(|e| io_error(path, &e))?;
        entries.push(ReaddirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir: metadata.is_dir(),
        });
    }
    Ok(ResultBody::Readdir { entries })
}

/// The image types pi accepts (mime.js `IMAGE_MIME_TYPES`) — anything else
/// is `mime: null`.
const IMAGE_MIMES: [&str; 4] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/// `mime`: `file --mime-type -b`, restricted to the image types above.
pub fn mime(path: &str) -> OpResult {
    let path_env = std::env::var("PATH").unwrap_or_default();
    mime_with(path, &path_env)
}

/// The testable core of [`mime`]: `path_env` lets a caller probe with an
/// empty PATH instead of racing the process environment.
fn mime_with(path: &str, path_env: &str) -> OpResult {
    if !binary_present("file", path_env) {
        return Ok(ResultBody::Mime { mime: None });
    }
    let mime = match std::process::Command::new("file")
        .args(["--mime-type", "-b", path])
        .output()
    {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            IMAGE_MIMES.contains(&text.as_str()).then_some(text)
        }
        _ => None,
    };
    Ok(ResultBody::Mime { mime })
}

/// Is `name` an executable on `path_env`? (No `which` dependency; an empty
/// PATH entry means the current directory, per POSIX.)
pub(crate) fn binary_present(name: &str, path_env: &str) -> bool {
    path_env.split(':').any(|dir| {
        let dir = if dir.is_empty() { "." } else { dir };
        let p = Path::new(dir).join(name);
        fs::metadata(&p)
            .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{encode_b64, ErrorCode, ResultBody};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// A fresh temp directory; tests never share state (they run in parallel).
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "pi-remote-fs-{tag}-{}-{}-{}",
            std::process::id(),
            nanos,
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_file_frames_small_file_is_one_result_and_large_file_streams_data_frames() {
        let dir = temp_dir("read");
        let path = dir.join("f.bin");
        fs::write(&path, b"\x00\x01\xff data").unwrap();

        let (frames, body) = read_file_frames(5, path.to_str().unwrap());
        assert!(
            frames.is_empty(),
            "a small file rides the result frame, no data frames"
        );
        assert_eq!(
            body,
            Ok(ResultBody::ReadFile {
                data: Some(encode_b64(b"\x00\x01\xff data")),
                size: 8
            })
        );

        // Over the single-frame cap: the payload streams as `data` frames and
        // the result carries size alone (C1).
        let big = dir.join("big.bin");
        let blob: Vec<u8> = (0..MAX_FRAME_BYTES as u64)
            .map(|i| (i % 251) as u8)
            .collect();
        fs::write(&big, &blob).unwrap();
        let (frames, body) = read_file_frames(6, big.to_str().unwrap());
        let Ok(ResultBody::ReadFile { data, size }) = body else {
            panic!("expected a ReadFile body")
        };
        assert!(data.is_none(), "the streamed payload leaves no data field");
        assert_eq!(size, blob.len() as u64);
        assert_eq!(
            frames.len(),
            (blob.len() as usize + MAX_DATA_BYTES - 1) / MAX_DATA_BYTES
        );
        let mut joined = Vec::new();
        for f in &frames {
            let Frame::Response(Response::Data { data, .. }) = f else {
                panic!("expected a data frame")
            };
            joined.extend_from_slice(&decode_b64(data).unwrap());
        }
        assert_eq!(joined, blob);

        // The boundary itself (W5): exactly the cap rides one frame, one byte
        // over it streams — the arithmetic the TS mirror (MAX_SINGLE_FRAME_BYTES)
        // pins, decided on the raw length before any base64 is computed.
        let cap = ((MAX_FRAME_BYTES - RESULT_FRAME_OVERHEAD) * 3) / 4;
        let exact = dir.join("exact.bin");
        fs::write(&exact, vec![0u8; cap]).unwrap();
        let (frames, body) = read_file_frames(8, exact.to_str().unwrap());
        assert!(frames.is_empty(), "the exact-cap file rides one frame");
        assert!(matches!(
            body,
            Ok(ResultBody::ReadFile { data: Some(_), .. })
        ));
        let over = dir.join("over.bin");
        fs::write(&over, vec![0u8; cap + 1]).unwrap();
        let (frames, body) = read_file_frames(9, over.to_str().unwrap());
        assert!(
            !frames.is_empty(),
            "one byte over the cap streams data frames"
        );
        assert!(matches!(body, Ok(ResultBody::ReadFile { data: None, .. })));
        let err = read_file_frames(7, dir.join("missing").to_str().unwrap())
            .1
            .unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);
    }
    #[test]
    fn stat_returns_ino_size_times_and_is_dir_and_not_found_for_missing() {
        let dir = temp_dir("stat");
        let path = dir.join("f.txt");
        fs::write(&path, b"hello").unwrap();

        let body = stat(path.to_str().unwrap()).expect("stat of an existing file");
        let ResultBody::Stat {
            ino,
            size,
            mtime_ms,
            ctime_ms,
            is_dir,
        } = body
        else {
            panic!("expected a Stat body, got {body:?}");
        };
        assert_ne!(ino, 0);
        assert_eq!(size, 5);
        assert!(mtime_ms > 0.0 && ctime_ms > 0.0);
        assert!(!is_dir);

        let err = stat(dir.join("missing").to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);
    }

    #[test]
    fn write_file_is_atomic_tmp_then_rename_and_preserves_existing_mode() {
        let dir = temp_dir("write");
        let path = dir.join("f.txt");
        fs::write(&path, b"old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();

        let body = write_file(7, path.to_str().unwrap(), &encode_b64(b"new"), None)
            .expect("write onto an existing file");
        assert_eq!(body, ResultBody::WriteFile { bytes: 3 });
        assert_eq!(fs::read(&path).unwrap(), b"new");

        // The rename consumed the temp — nothing named `.pi-remote-*` remains.
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".pi-remote-"))
            .collect();
        assert!(leftovers.is_empty(), "temp file left behind: {leftovers:?}");

        // The existing mode survives the atomic replace.
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o640);
    }
    #[test]
    fn write_file_refuses_a_pre_created_temp_name_instead_of_following_it() {
        let dir = temp_dir("creat_new");
        let path = dir.join("f.txt");
        fs::write(&path, b"old").unwrap();
        // A guessable temp name that already exists (a crashed predecessor):
        // create_new refuses rather than following or overwriting it.
        fs::write(dir.join(".pi-remote-7.tmp"), b"stale").unwrap();
        let err = write_file(7, path.to_str().unwrap(), &encode_b64(b"new"), None).unwrap_err();
        assert_eq!(err.0, ErrorCode::Internal);
        // The failed write removed the pre-existing temp: the name self-heals,
        // so a retry of the same id is not refused again (W6).
        assert!(fs::metadata(dir.join(".pi-remote-7.tmp")).is_err());
    }
    #[test]
    fn write_accumulator_evicts_on_remove_and_drain() {
        // W6: a cancel (client timeout/abort) or a drained channel leaves no
        // entry — the map must not grow for the process's lifetime.
        let mut acc = WriteAccumulator::new();
        acc.expect(3, "/srv/a/f".to_string(), None, 6);
        assert!(acc.is_pending(3));
        assert!(acc.feed(3, b"abc").is_none()); // partial: no completion
        acc.remove(3);
        assert!(!acc.is_pending(3), "a removed write holds no entry");
        assert!(
            acc.feed(3, b"def").is_none(),
            "a removed id's late frame changes nothing"
        );
        acc.expect(4, "/srv/b/f".to_string(), None, 2);
        acc.drain();
        assert!(!acc.is_pending(4), "a drain evicts every pending write");
    }

    #[test]
    fn write_accumulator_completes_when_the_declared_size_lands() {
        let mut acc = WriteAccumulator::new();
        acc.expect(3, "/srv/a/f".to_string(), Some(0o644), 6);
        assert!(
            acc.feed(3, b"abc").is_none(),
            "under the declared size: no answer yet"
        );
        let done = acc
            .feed(3, b"def")
            .expect("the last chunk completes the write");
        assert_eq!(done.id, 3);
        assert_eq!(done.path, "/srv/a/f");
        assert_eq!(done.mode, Some(0o644));
        assert_eq!(done.bytes, b"abcdef");
        // The entry is gone: a second feed finds nothing.
        assert!(acc.feed(3, b"xyz").is_none());
    }

    #[test]
    fn write_file_creates_missing_parent_dirs() {
        let dir = temp_dir("parents");
        let path = dir.join("a/b/c/f.txt");
        write_file(1, path.to_str().unwrap(), &encode_b64(b"x"), None)
            .expect("write creates missing parents");
        assert!(path.is_file());
    }

    #[test]
    fn mkdir_is_recursive_and_reports_permission_denied() {
        let dir = temp_dir("mkdir");
        let nested = dir.join("x/y/z");
        mkdir(nested.to_str().unwrap()).expect("mkdir -p");
        assert!(nested.is_dir());
        // Idempotent, like `mkdir -p`.
        mkdir(nested.to_str().unwrap()).expect("mkdir -p on an existing dir");

        let locked = dir.join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
        let err = mkdir(locked.join("nope").to_str().unwrap()).unwrap_err();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(err.0, ErrorCode::Permission);
    }

    #[test]
    fn access_reports_ok_true_for_readable_and_error_code_not_found_otherwise() {
        let dir = temp_dir("access");
        let readable = dir.join("r.txt");
        fs::write(&readable, b"x").unwrap();
        assert_eq!(
            access(readable.to_str().unwrap()).unwrap(),
            ResultBody::Access { ok: true }
        );

        let err = access(dir.join("gone").to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);

        // Exists but unreadable: a clean `ok: false`, not an error.
        let unreadable = dir.join("n.txt");
        fs::write(&unreadable, b"x").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(
            access(unreadable.to_str().unwrap()).unwrap(),
            ResultBody::Access { ok: false }
        );
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o644)).unwrap();
    }

    #[test]
    fn mime_returns_the_type_from_file_dash_mime_type_and_null_when_the_tool_is_absent() {
        let dir = temp_dir("mime");
        // PNG signature + IHDR — enough for `file` to say image/png.
        let png = dir.join("img.png");
        fs::write(
            &png,
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde",
        )
        .unwrap();
        assert_eq!(
            mime(png.to_str().unwrap()).unwrap(),
            ResultBody::Mime {
                mime: Some("image/png".to_string())
            }
        );

        // Not an image type (pi's detectSupportedImageMimeTypeFromFile: null).
        let txt = dir.join("t.txt");
        fs::write(&txt, b"hello\n").unwrap();
        assert_eq!(
            mime(txt.to_str().unwrap()).unwrap(),
            ResultBody::Mime { mime: None }
        );

        // The `file` binary missing is null, not an error.
        assert_eq!(
            mime_with(png.to_str().unwrap(), "").unwrap(),
            ResultBody::Mime { mime: None }
        );
    }
    #[test]
    fn readdir_reports_file_directory_and_symlink_metadata() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("readdir");
        fs::write(dir.join("a-file.txt"), b"hi").unwrap();
        fs::create_dir(dir.join("a-dir")).unwrap();
        symlink(dir.join("a-file.txt"), dir.join("link-to-file")).unwrap();
        symlink(dir.join("a-dir"), dir.join("link-to-dir")).unwrap();

        let mut entries: Vec<(String, bool)> = match readdir(dir.to_str().unwrap()).unwrap() {
            ResultBody::Readdir { entries } => {
                entries.into_iter().map(|e| (e.name, e.is_dir)).collect()
            }
            other => panic!("expected a Readdir body, got {other:?}"),
        };
        entries.sort();
        assert_eq!(
            entries,
            vec![
                ("a-dir".to_string(), true),
                ("a-file.txt".to_string(), false),
                ("link-to-dir".to_string(), true),
                ("link-to-file".to_string(), false),
            ]
        );
    }

    #[test]
    fn readdir_empty_directory_is_empty_entries() {
        let dir = temp_dir("readdir-empty");
        assert_eq!(
            readdir(dir.to_str().unwrap()).unwrap(),
            ResultBody::Readdir { entries: vec![] }
        );
    }

    #[test]
    fn readdir_missing_path_is_not_found_and_file_is_not_a_directory() {
        let dir = temp_dir("readdir-errors");
        let err = readdir(dir.join("missing").to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);

        let file = dir.join("a-file.txt");
        fs::write(&file, b"hi").unwrap();
        let err = readdir(file.to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotADirectory);
    }

    #[test]
    fn readdir_broken_symlink_is_a_metadata_error_not_a_dropped_entry() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("readdir-broken");
        fs::write(dir.join("real.txt"), b"hi").unwrap();
        symlink(dir.join("gone.txt"), dir.join("dangling")).unwrap();

        let err = readdir(dir.to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);
    }
}
