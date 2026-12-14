//! The agent's cwd state (plan Task 2): the process's working directory, in
//! process memory — it dies with the agent.
//!
//! Seeded from `std::env::current_dir()` at spawn; a `set` moves it with
//! `set_current_dir` and records the canonical path. Nothing writes it to disk:
//! a new pi session starts at the agent's launch dir, and the extension's
//! reconnect replay (the `cwd` op's set) is the only memory of a moved one.
//!
//! The answer is the cwd AFTER the request (the wire contract: a set confirms
//! itself), so the recorded value is always the canonical path — never the
//! caller's text.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::codec::ErrorCode;

/// The agent's cwd: `Mutex<PathBuf>` — `set` mutates the process cwd and the
/// record together.
pub struct AgentCwd {
    path: Mutex<PathBuf>,
}

impl AgentCwd {
    /// Seed from the process's current dir (the agent's launch dir).
    pub fn seeded() -> Self {
        Self {
            path: Mutex::new(std::env::current_dir().unwrap_or_default()),
        }
    }

    /// The recorded cwd.
    pub fn get(&self) -> PathBuf {
        lock(&self.path).clone()
    }

    /// Move the agent to `p`: absolute required (`bad_request`), the path must
    /// canonicalize to a directory (`not_found` / `not_a_directory` /
    /// `is_a_directory`). The process cwd moves and the canonical path is
    /// recorded, then the canonical path answers.
    pub fn set(&self, p: &str) -> Result<PathBuf, (ErrorCode, String)> {
        let candidate = Path::new(p);
        if !candidate.is_absolute() {
            return Err((
                ErrorCode::BadRequest,
                format!("cwd: {p}: must be an absolute path"),
            ));
        }
        let canonical = candidate.canonicalize().map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => (ErrorCode::NotFound, format!("cwd: {p}: not found")),
            _ => (ErrorCode::NotADirectory, format!("cwd: {p}: {e}")),
        })?;
        if !canonical.is_dir() {
            // The path IS a file here: fs.rs's wording ("exists and is not a
            // directory") — "is a directory" stated the opposite.
            return Err((
                ErrorCode::IsADirectory,
                format!("cwd: {p}: exists and is not a directory"),
            ));
        }
        std::env::set_current_dir(&canonical)
            .map_err(|e| (ErrorCode::Internal, format!("cwd: {p}: {e}")))?;
        *lock(&self.path) = canonical.clone();
        Ok(canonical)
    }
}

/// Poison-proof lock: a handler panic must not wedge every later op.
fn lock(path: &Mutex<PathBuf>) -> std::sync::MutexGuard<'_, PathBuf> {
    path.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeded_from_the_process_dir_and_set_moves_and_records() {
        let dir = std::env::temp_dir().join(format!("pi-remote-cwd-unit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let saved = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let cwd = AgentCwd::seeded();
        assert_eq!(cwd.get(), dir);
        assert_eq!(cwd.set(dir.to_str().unwrap()).unwrap(), dir);
        std::env::set_current_dir(saved).unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }
}
