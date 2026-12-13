//! Filesystem ops (Task 4): `read_file`, `write_file`, `mkdir`, `access`,
//! `mime`. Paths are used **as given** — the extension owns the path policy
//! (Global Constraints). Error codes follow the wire table; `write_file` is
//! atomic (temp in the same directory, then rename).

use crate::codec::{decode_b64, encode_b64, ErrorCode, MkdirBody, ResultBody};
use std::fs;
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

/// `read_file`: whole file, base64, plus the byte size.
pub fn read_file(path: &str) -> OpResult {
    let bytes = fs::read(path).map_err(|e| io_error(path, &e))?;
    Ok(ResultBody::ReadFile {
        data: encode_b64(&bytes),
        size: bytes.len() as u64,
    })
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
        fs::write(&tmp, &bytes)?;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(target_mode))?;
        fs::rename(&tmp, p)?;
        Ok(())
    })();
    if let Err(e) = result {
        // Never leave the temp behind on a failed write.
        let _ = fs::remove_file(&tmp);
        return Err(io_error(path, &e));
    }
    Ok(ResultBody::WriteFile {
        bytes: bytes.len() as u64,
    })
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
    fn read_file_returns_b64_and_size_and_not_found_for_missing() {
        let dir = temp_dir("read");
        let path = dir.join("f.bin");
        fs::write(&path, b"\x00\x01\xff data").unwrap();

        let body = read_file(path.to_str().unwrap()).expect("read of an existing file");
        assert_eq!(
            body,
            ResultBody::ReadFile {
                data: encode_b64(b"\x00\x01\xff data"),
                size: 8,
            }
        );

        let err = read_file(dir.join("missing").to_str().unwrap()).unwrap_err();
        assert_eq!(err.0, ErrorCode::NotFound);
    }

    #[test]
    fn stat_returns_ino_size_times_and_is_dir_and_not_found_for_missing() {
        let dir = temp_dir("stat");
        let path = dir.join("f.txt");
        fs::write(&path, b"hello").unwrap();

        let body = stat(path.to_str().unwrap()).expect("stat of an existing file");
        let ResultBody::Stat { ino, size, mtime_ms, ctime_ms, is_dir } = body else {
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
}
