//! Search ops (Task 4): `grep` and `find`. Ripgrep-preferred, with GNU
//! `grep -rn` / `find(1)` fallbacks. Binary choice: `PI_REMOTE_SEARCH` pins
//! one engine (the test hook — the only way a binary is chosen); otherwise
//! the preference order rg → grep/find. A pinned or preferred binary that is
//! missing yields `no_search_binary` — never a silent download.

use crate::codec::{ErrorCode, MatchLine, ResultBody, SearchEngine};
use crate::exec::{kill_pid, Cancel, SIGKILL};
use crate::fs::{binary_present, OpResult};
use std::process::{Command, Stdio};

/// One `grep` request's search parameters (wire table, Task 2).
pub struct GrepParams<'a> {
    pub pattern: &'a str,
    pub path: &'a str,
    pub glob: Option<&'a str>,
    pub ignore_case: bool,
    pub literal: bool,
    pub context: u32,
    pub limit: u32,
}

/// Pick the engine for an op: a pin (if given) must name a binary valid for
/// this op and be present; otherwise the first present binary in preference
/// order wins. Nothing present → `no_search_binary`.
fn pick(
    pinned: Option<&str>,
    wanted: &[&str],
    path_env: &str,
    op: &str,
) -> Result<SearchEngine, (ErrorCode, String)> {
    if let Some(p) = pinned {
        if !wanted.contains(&p) {
            return Err(no_search_binary(
                format!("PI_REMOTE_SEARCH={p} does not apply to {op}"),
                path_env,
            ));
        }
        if binary_present(p, path_env) {
            return Ok(engine_of(p));
        }
        return Err(no_search_binary(
            format!("PI_REMOTE_SEARCH={p} is pinned but not on PATH"),
            path_env,
        ));
    }
    for name in wanted {
        if binary_present(name, path_env) {
            return Ok(engine_of(name));
        }
    }
    Err(no_search_binary(
        format!("no search binary for {op} (tried {})", wanted.join(", ")),
        path_env,
    ))
}

fn engine_of(name: &str) -> SearchEngine {
    match name {
        "rg" => SearchEngine::Rg,
        "grep" => SearchEngine::Grep,
        _ => SearchEngine::Find,
    }
}

/// The message carries the remote's PATH so Task 9 can surface it verbatim.
fn no_search_binary(what: String, path_env: &str) -> (ErrorCode, String) {
    (
        ErrorCode::NoSearchBinary,
        format!("no search binary available ({what}); PATH={path_env}"),
    )
}

/// `grep`: ripgrep's JSON stream when rg is chosen, GNU `grep -rn` otherwise.
pub fn grep(
    params: &GrepParams,
    pinned: Option<&str>,
    path_env: &str,
    cancel: Option<&Cancel>,
) -> OpResult {
    let engine = pick(pinned, &["rg", "grep"], path_env, "grep")?;
    match engine {
        SearchEngine::Rg => grep_rg(params, cancel),
        _ => grep_gnu(params, cancel),
    }
}

fn run_search(
    cmd: &mut Command,
    what: &str,
    cancel: Option<&Cancel>,
) -> Result<std::process::Output, (ErrorCode, String)> {
    if let Some(c) = cancel {
        if c.is_fired() {
            // The abort landed before the op started: answer without running.
            return Err((ErrorCode::Aborted, format!("{what} aborted")));
        }
    }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| (ErrorCode::Internal, format!("failed to run {what}: {e}")))?;
    if let Some(c) = cancel {
        // The kill thread: the client's abort must stop the child, not just be
        // noticed after it runs to completion (W4). A search child is not a
        // process-group leader, so the pid is the target.
        let mut cancel = c.clone();
        let pid = child.id();
        std::thread::spawn(move || kill_on_cancel(&mut cancel, pid));
    }
    let out = child
        .wait_with_output()
        .map_err(|e| (ErrorCode::Internal, format!("failed to run {what}: {e}")))?;
    if out.status.code().is_none() {
        // Only the kill thread signals a search child: a signal death means
        // the abort won the race (W4).
        return Err((ErrorCode::Aborted, format!("{what} aborted")));
    }
    // Exit 1 is "no matches" for both rg and GNU grep — not an error.
    let code = out.status.code().unwrap_or(-1);
    if code != 0 && code != 1 {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err((
            ErrorCode::Internal,
            if stderr.is_empty() {
                format!("{what} exited with code {code}")
            } else {
                stderr
            },
        ));
    }
    Ok(out)
}

fn kill_on_cancel(cancel: &mut Cancel, pid: u32) {
    while !cancel.is_fired() {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    kill_pid(pid, SIGKILL);
}
fn grep_rg(params: &GrepParams, cancel: Option<&Cancel>) -> OpResult {
    let mut cmd = Command::new("rg");
    // pi's own built-in args (grep.js), plus --no-config so a stray
    // ~/.ripgreprc cannot change the contract on the remote.
    cmd.args([
        "--no-config",
        "--json",
        "--line-number",
        "--color=never",
        "--hidden",
    ]);
    if params.ignore_case {
        cmd.arg("--ignore-case");
    }
    if params.literal {
        cmd.arg("--fixed-strings");
    }
    if let Some(glob) = params.glob {
        cmd.args(["--glob", glob]);
    }
    if params.context > 0 {
        cmd.args(["--context", &params.context.to_string()]);
    }
    if params.limit > 0 {
        // Per-file bound; the total bound is enforced while parsing (pi kills
        // rg the moment the total hits the limit).
        cmd.args(["--max-count", &params.limit.to_string()]);
    }
    cmd.args([params.pattern, params.path]);
    let out = run_search(&mut cmd, "rg", cancel)?;

    let limit = params.limit.max(1);
    let mut matches: Vec<MatchLine> = Vec::new();
    let mut context: Vec<MatchLine> = Vec::new();
    let mut limit_reached = false;
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue; // begin/end/summary messages and stray output
        };
        let kind = event.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if kind != "match" && kind != "context" {
            continue;
        }
        let Some(data) = event.get("data") else {
            continue;
        };
        let entry = MatchLine {
            path: data
                .get("path")
                .and_then(|p| p.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or_default()
                .to_string(),
            line: data
                .get("line_number")
                .and_then(|n| n.as_u64())
                .unwrap_or(0) as u32,
            text: data
                .get("lines")
                .and_then(|l| l.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or_default()
                .trim_end_matches(['\n', '\r'])
                .to_string(),
        };
        if kind == "match" {
            matches.push(entry);
            if matches.len() as u32 >= limit {
                limit_reached = true;
                break;
            }
        } else {
            context.push(entry);
        }
    }
    Ok(ResultBody::Grep {
        matches,
        context,
        // The agent never truncates line text; pi's formatter (Task 9) owns
        // truncation, so `truncated` stays false here.
        truncated: false,
        limit_reached,
        engine: SearchEngine::Rg,
    })
}

fn grep_gnu(params: &GrepParams, cancel: Option<&Cancel>) -> OpResult {
    let mut cmd = Command::new("grep");
    cmd.arg("-r").arg("-n");
    if params.literal {
        cmd.arg("-F");
    } else {
        cmd.arg("-E");
    }
    if params.ignore_case {
        cmd.arg("-i");
    }
    if let Some(glob) = params.glob {
        cmd.args(["--include", glob]);
    }
    cmd.args([params.pattern, params.path]);
    let out = run_search(&mut cmd, "grep", cancel)?;

    let limit = params.limit.max(1);
    let mut matches: Vec<MatchLine> = Vec::new();
    let mut limit_reached = false;
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        // GNU grep prints `path:line:text` — the text may contain colons.
        let mut parts = line.splitn(3, ':');
        let (Some(path), Some(line_no), Some(text)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Ok(line_no) = line_no.parse::<u32>() else {
            continue;
        };
        matches.push(MatchLine {
            path: path.to_string(),
            line: line_no,
            text: text.to_string(),
        });
        if matches.len() as u32 >= limit {
            limit_reached = true;
            break;
        }
    }
    Ok(ResultBody::Grep {
        matches,
        // GNU grep's context output uses a different shape; the fallback is
        // best-effort and answers matches only.
        context: Vec::new(),
        truncated: false,
        limit_reached,
        engine: SearchEngine::Grep,
    })
}
/// `find`: `rg --files --glob` when rg is chosen, `find(1)` otherwise.
pub fn find(
    pattern: &str,
    path: &str,
    limit: u32,
    pinned: Option<&str>,
    path_env: &str,
    cancel: Option<&Cancel>,
) -> OpResult {
    let engine = pick(pinned, &["rg", "find"], path_env, "find")?;
    let (paths, truncated) = match engine {
        SearchEngine::Rg => find_rg(pattern, path, limit, cancel)?,
        _ => find_find1(pattern, path, limit, cancel)?,
    };
    Ok(ResultBody::Find {
        paths,
        truncated,
        engine,
    })
}

// ---------------------------------------------------------------------------
// find engines
// ---------------------------------------------------------------------------

fn collect_paths(out: std::process::Output, limit: u32) -> (Vec<String>, bool) {
    let raw: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect();
    let limit = limit.max(1) as usize;
    // pi's find semantics: hitting the limit marks truncation (find.js
    // `resultLimitReached = len >= effectiveLimit`).
    let truncated = raw.len() >= limit;
    (raw.into_iter().take(limit).collect(), truncated)
}

fn find_rg(
    pattern: &str,
    path: &str,
    limit: u32,
    cancel: Option<&Cancel>,
) -> Result<(Vec<String>, bool), (ErrorCode, String)> {
    let mut cmd = Command::new("rg");
    cmd.args(["--no-config", "--files", "--glob", pattern, path]);
    let out = run_search(&mut cmd, "rg", cancel)?;
    Ok(collect_paths(out, limit))
}

fn find_find1(
    pattern: &str,
    path: &str,
    limit: u32,
    cancel: Option<&Cancel>,
) -> Result<(Vec<String>, bool), (ErrorCode, String)> {
    let mut cmd = Command::new("find");
    cmd.arg(path).arg("-type").arg("f");
    // A pattern containing a separator is a path pattern; a bare glob is a name.
    if pattern.contains('/') {
        cmd.args(["-path", pattern]);
    } else {
        cmd.args(["-name", pattern]);
    }
    if let Some(c) = cancel {
        if c.is_fired() {
            return Err((ErrorCode::Aborted, "find aborted".to_string()));
        }
    }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| (ErrorCode::Internal, format!("failed to run find: {e}")))?;
    if let Some(c) = cancel {
        // The kill thread: the abort must stop the child, not just be noticed
        // after it runs to completion (W4).
        let mut cancel = c.clone();
        let pid = child.id();
        std::thread::spawn(move || kill_on_cancel(&mut cancel, pid));
    }
    let out = child
        .wait_with_output()
        .map_err(|e| (ErrorCode::Internal, format!("failed to run find: {e}")))?;
    if out.status.code().is_none() {
        // Only the kill thread signals the child: a signal death means the
        // abort won the race (W4).
        return Err((ErrorCode::Aborted, "find aborted".to_string()));
    }
    // find(1) exits 1 on partial errors (e.g. an unreadable subdirectory)
    // but still prints what it found — keep those results; >= 2 is a real error.
    let code = out.status.code().unwrap_or(-1);
    if code >= 2 {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err((
            ErrorCode::Internal,
            if stderr.is_empty() {
                format!("find exited with code {code}")
            } else {
                stderr
            },
        ));
    }
    Ok(collect_paths(out, limit))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// The plan's temp tree: `a/x.ts` with 3 matches, `b/y.txt` with one, and
    /// a `.gitignore`d `skip.txt` that also matches. `git init` matters: rg
    /// applies .gitignore rules inside a repository (measured on rg 16).
    fn temp_tree() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tree = std::env::temp_dir().join(format!(
            "pi-remote-search-{}-{}-{}",
            std::process::id(),
            nanos,
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(tree.join("a")).unwrap();
        fs::create_dir_all(tree.join("b")).unwrap();
        fs::write(
            tree.join("a/x.ts"),
            b"needle one\nneedle two\nnope\nneedle three\n",
        )
        .unwrap();
        fs::write(tree.join("b/y.txt"), b"needle in txt\n").unwrap();
        fs::write(tree.join("skip.txt"), b"needle in skipped\n").unwrap();
        fs::write(tree.join(".gitignore"), b"skip.txt\n").unwrap();
        let _ = Command::new("git")
            .args(["init", "-q", tree.to_str().unwrap()])
            .output();
        tree
    }

    fn real_path() -> String {
        std::env::var("PATH").unwrap_or_default()
    }

    fn params<'a>(
        pattern: &'a str,
        path: &'a str,
        glob: Option<&'a str>,
        ignore_case: bool,
        literal: bool,
        context: u32,
        limit: u32,
    ) -> GrepParams<'a> {
        GrepParams {
            pattern,
            path,
            glob,
            ignore_case,
            literal,
            context,
            limit,
        }
    }

    fn grep_body(result: OpResult) -> (Vec<MatchLine>, Vec<MatchLine>, bool, bool, SearchEngine) {
        match result.expect("grep ok") {
            ResultBody::Grep {
                matches,
                context,
                limit_reached,
                engine,
                ..
            } => (
                matches,
                context,
                limit_reached,
                engine == SearchEngine::Rg,
                engine,
            ),
            other => panic!("expected a grep body, got {other:?}"),
        }
    }

    #[test]
    fn grep_matches_line_numbers_and_context_lines_with_rg_engine() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        let (matches, context, limit_reached, _, engine) = grep_body(grep(
            &params("needle", path, None, false, false, 1, 100),
            None,
            &real_path(),
            None,
        ));

        assert_eq!(engine, SearchEngine::Rg);
        assert!(!limit_reached);

        let x_lines: Vec<u32> = matches
            .iter()
            .filter(|m| m.path.contains("a/x.ts"))
            .map(|m| m.line)
            .collect();
        assert_eq!(x_lines, vec![1, 2, 4]);
        assert_eq!(
            matches
                .iter()
                .find(|m| m.path.contains("a/x.ts") && m.line == 1)
                .map(|m| m.text.as_str()),
            Some("needle one")
        );
        // y.txt's single match is found too; skip.txt is gitignored (repo).
        assert!(matches.iter().any(|m| m.path.contains("b/y.txt")));
        assert!(!matches.iter().any(|m| m.path.contains("skip.txt")));

        // -C 1 surfaces the non-matching line between the matches.
        assert!(context.iter().any(|c| c.text == "nope"));
    }

    #[test]
    fn grep_honours_ignore_case_literal_glob_and_limit_and_sets_limit_reached() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        // "NEEDLE" matches case-insensitively even with --fixed-strings;
        // the glob keeps b/y.txt out; limit 2 of 3 x.ts matches.
        let (matches, _, limit_reached, _, engine) = grep_body(grep(
            &params("NEEDLE", path, Some("*.ts"), true, true, 0, 2),
            None,
            &real_path(),
            None,
        ));

        assert_eq!(engine, SearchEngine::Rg);
        assert_eq!(matches.len(), 2);
        assert!(limit_reached);
        assert!(matches.iter().all(|m| m.path.contains("a/x.ts")));
    }

    #[test]
    fn grep_skips_gitignored_paths_like_ripgrep_default() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        let (matches, _, _, _, _) = grep_body(grep(
            &params("needle", path, None, false, false, 0, 100),
            None,
            &real_path(),
            None,
        ));

        assert!(!matches.iter().any(|m| m.path.contains("skip.txt")));
        assert!(matches.iter().any(|m| m.path.contains("a/x.ts")));
    }

    #[test]
    fn grep_falls_back_to_grep_dash_rn_when_rg_is_absent_and_reports_engine_grep() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        // PI_REMOTE_SEARCH=grep pins the fallback even though rg is present.
        let (matches, _, limit_reached, _, engine) = grep_body(grep(
            &params("needle", path, None, false, false, 0, 100),
            Some("grep"),
            &real_path(),
            None,
        ));

        assert_eq!(engine, SearchEngine::Grep);
        assert!(!limit_reached);
        assert!(matches.iter().any(|m| m.path.contains("a/x.ts")));
        assert_eq!(
            matches
                .iter()
                .find(|m| m.path.contains("a/x.ts") && m.line == 1)
                .map(|m| m.text.as_str()),
            Some("needle one")
        );
    }

    #[test]
    fn find_maps_globs_to_rg_files_and_relativizes_nothing_paths_are_absolute() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        match find("*.ts", path, 100, None, &real_path(), None).expect("find ok") {
            ResultBody::Find {
                paths,
                truncated,
                engine,
            } => {
                assert_eq!(engine, SearchEngine::Rg);
                assert!(!truncated);
                assert!(paths.iter().all(|p| std::path::Path::new(p).is_absolute()));
                assert!(paths.iter().any(|p| p.ends_with("a/x.ts")));
                // The glob keeps non-matching files out (y.txt, and the
                // gitignored skip.txt, which the glob does not match either).
                assert!(!paths.iter().any(|p| p.contains("y.txt")));
                // No dotfiles: the plan's find args are `rg --files --glob`,
                // without --hidden, so .git stays out of the results.
                assert!(!paths.iter().any(|p| p.contains(".git")));
                // rg --files respects the repo's .gitignore.
                assert!(!paths.iter().any(|p| p.contains("skip.txt")));
            }
            other => panic!("expected a find body, got {other:?}"),
        }
    }

    #[test]
    fn find_falls_back_to_find_one_when_rg_is_absent() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        // PI_REMOTE_SEARCH=find pins find(1) even though rg is present.
        match find("*", path, 100, Some("find"), &real_path(), None).expect("find ok") {
            ResultBody::Find {
                paths,
                truncated,
                engine,
            } => {
                assert_eq!(engine, SearchEngine::Find);
                assert!(!truncated);
                assert!(paths.iter().all(|p| std::path::Path::new(p).is_absolute()));
                assert!(paths.iter().any(|p| p.ends_with("a/x.ts")));
            }
            other => panic!("expected a find body, got {other:?}"),
        }
    }

    #[test]
    fn search_reports_error_code_no_search_binary_when_the_pinned_binary_is_missing() {
        let tree = temp_tree();
        let path = tree.to_str().unwrap();
        // PI_REMOTE_SEARCH=rg with an empty PATH: pinned and missing — no
        // silent fallback to the other engines.
        let err = grep(
            &params("needle", path, None, false, false, 0, 100),
            Some("rg"),
            "",
            None,
        )
        .unwrap_err();
        assert_eq!(err.0, ErrorCode::NoSearchBinary);

        let err = find("*", path, 100, Some("rg"), "", None).unwrap_err();
        assert_eq!(err.0, ErrorCode::NoSearchBinary);
    }
}
