//! "그래프로 열기": a repository of a connected account, opened read-only without a folder.
//!
//! The app keeps a bare, blob-less copy of the repository in its local data folder
//! (`view-cache/<account id>/<name>.git`): `git clone --bare --filter=blob:none` the first time,
//! `git fetch --prune` with branch and tag refspecs afterwards. The UI then opens that folder
//! through the local server like any other repository and hides everything that writes.
//!
//! The account's token reaches git only through the environment of the process that needs it
//! (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` setting `http.<origin>/.extraheader`):
//! never an argument, a file, a remote address or a log line. The header is limited to the
//! account's own origin. The local server that reads the cache gets the same environment, so git can
//! fetch the file contents a diff needs (the clone leaves them out).

use super::*;
use crate::session::{configure_child, job, spawn_child};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Folder name under the app's local data folder.
pub const CACHE_DIR: &str = "view-cache";

/// Where a view opened: the bare repository for the local server's `openRepo`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewOpened {
    pub path: String,
}

// ───────────── names ─────────────

/// One path segment kept to letters, digits, `-`, `_` and `.`; anything else becomes `_`.
/// Never empty and never starts with a dot.
pub fn safe_segment(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.starts_with('.') {
        out.replace_range(..1, "_");
    }
    if out.is_empty() {
        out.push('_');
    }
    out
}

/// A repository's folder name in the cache: the path with `/` as `_`, plus a short hash of the
/// exact name so `a/b_c` and `a_b/c` (or names that differ only in case) never share a folder.
/// Contains no separator and cannot be a reserved Windows name (it ends in `-<hash>.git`).
pub fn cache_dir_name(full_name: &str) -> String {
    let joined: String = full_name
        .split('/')
        .filter(|s| !s.is_empty())
        .map(safe_segment)
        .collect::<Vec<_>>()
        .join("_");
    let joined: String = joined.chars().take(80).collect();
    let digest = Sha256::digest(full_name.as_bytes());
    let hash: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
    format!("{joined}-{hash}.git")
}

/// An account id (a UUID of ours) as one folder name; `None` for anything else.
fn safe_account_dir(id: &str) -> Option<&str> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then_some(id)
}

/// `<root>/<account id>/<name>.git`; `None` when the account id is not a plain folder name.
pub fn cache_path(root: &Path, account_id: &str, full_name: &str) -> Option<PathBuf> {
    let acct = safe_account_dir(account_id)?;
    Some(root.join(acct).join(cache_dir_name(full_name)))
}

// ───────────── credentials ─────────────

/// The header git sends: basic auth with the forge's documented user name for token logins
/// (GitHub `x-access-token`, GitLab `oauth2`, Gitea/Forgejo the login; any name works there).
pub fn auth_header(kind: ForgeKind, login: &str, token: &str) -> String {
    let user = match kind {
        ForgeKind::Github => "x-access-token",
        ForgeKind::Gitlab => "oauth2",
        ForgeKind::Gitea => {
            if login.is_empty() || login.contains(':') || login.chars().any(|c| c.is_control()) {
                "token"
            } else {
                login
            }
        }
    };
    use base64::Engine;
    let raw = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{token}"));
    format!("Authorization: Basic {raw}")
}

/// `scheme://host[:port]` of an address.
pub fn origin_of(url: &str) -> Option<String> {
    let u = reqwest::Url::parse(url).ok()?;
    let host = u.host_str()?;
    let mut out = format!("{}://{}", u.scheme(), host);
    if let Some(p) = u.port() {
        out.push_str(&format!(":{p}"));
    }
    Some(out)
}

/// Both addresses are on the same origin (scheme, host and port).
pub fn same_origin_url(a: &str, b: &str) -> bool {
    match (reqwest::Url::parse(a), reqwest::Url::parse(b)) {
        (Ok(a), Ok(b)) => http::same_origin(&a, &b),
        _ => false,
    }
}

/// Environment variables that make git send the account's token to the account's origin only.
pub fn auth_env(
    kind: ForgeKind,
    login: &str,
    base_url: &str,
    token: &str,
) -> Result<Vec<(String, String)>, ForgeError> {
    let origin = origin_of(base_url).ok_or_else(ForgeError::invalid_url)?;
    Ok(vec![
        ("GIT_CONFIG_COUNT".into(), "1".into()),
        (
            "GIT_CONFIG_KEY_0".into(),
            format!("http.{origin}/.extraheader"),
        ),
        ("GIT_CONFIG_VALUE_0".into(), auth_header(kind, login, token)),
        ("GIT_TERMINAL_PROMPT".into(), "0".into()),
    ])
}

// ───────────── git ─────────────

/// Refspecs of a fetch: every branch as a branch, every tag as a tag.
pub const REFSPECS: [&str; 2] = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];

pub fn clone_args(url: &str, dest: &Path) -> Vec<String> {
    vec![
        "-c".into(),
        "credential.helper=".into(),
        "clone".into(),
        "--bare".into(),
        "--filter=blob:none".into(),
        "--quiet".into(),
        "--".into(),
        url.into(),
        dest.to_string_lossy().into_owned(),
    ]
}

pub fn fetch_args(dest: &Path) -> Vec<String> {
    let mut v: Vec<String> = vec![
        "-C".into(),
        dest.to_string_lossy().into_owned(),
        "-c".into(),
        "credential.helper=".into(),
        "fetch".into(),
        "--prune".into(),
        "--no-tags".into(),
        "--quiet".into(),
        "origin".into(),
    ];
    v.extend(REFSPECS.iter().map(|s| s.to_string()));
    v
}

/// What git's own words mean for the user (git's output is read in English, see `git`).
pub fn classify(stderr: &str) -> ErrCode {
    let s = stderr.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| s.contains(n));
    if has(&[
        "authentication failed",
        "could not read username",
        "could not read password",
        "invalid username or password",
        "returned error: 401",
    ]) {
        ErrCode::Auth
    } else if has(&["returned error: 403", "access denied", "permission denied"]) {
        ErrCode::Forbidden
    } else if has(&["repository not found", "returned error: 404", "not found"]) {
        ErrCode::NotFound
    } else if has(&[
        "could not resolve host",
        "failed to connect",
        "connection refused",
        "connection timed out",
        "timed out",
        "unable to access",
        "ssl",
        "schannel",
    ]) {
        ErrCode::Network
    } else {
        ErrCode::Server
    }
}

fn git_error(stderr: &str, token: &str) -> ForgeError {
    let clean = http::scrub(stderr.trim(), token);
    let code = classify(&clean);
    let e = ForgeError::new(code, clean);
    match code {
        ErrCode::Server => e.with_message(tr!(
            "저장소를 가져오지 못했습니다. 자세히를 열어 이유를 확인하세요.",
            "Couldn't get the repository. Open Details to see why."
        )),
        _ => e,
    }
}

fn git(env: &[(String, String)]) -> Command {
    let mut c = crate::local::git_command();
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_ALL", "C");
    for (k, v) in env {
        c.env(k, v);
    }
    c
}

struct Ran {
    ok: bool,
    cancelled: bool,
    stdout: String,
    stderr: String,
}

/// Reads a pipe to its end on a thread and keeps the last 32 KB.
fn read_tail(mut pipe: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        const KEEP: usize = 32 * 1024;
        let mut tail: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    tail.extend_from_slice(&chunk[..n]);
                    if tail.len() > KEEP {
                        let cut = tail.len() - KEEP;
                        tail.drain(..cut);
                    }
                }
            }
        }
        String::from_utf8_lossy(&tail).into_owned()
    })
}

/// Runs a command to its end, or kills it and everything it started once `cancel` is set
/// (`git` is often a small program that starts the real one, which starts more).
fn run(mut cmd: Command, cancel: &AtomicBool) -> std::io::Result<Ran> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_child(&mut cmd);
    let job = job::Job::new();
    let mut child = spawn_child(cmd)?;
    if !job.as_ref().is_some_and(|j| j.adopt(&child)) {
        log::warn!("could not put git into a job object; cancelling may leave parts of it running");
    }
    let stdout = read_tail(child.stdout.take().expect("piped stdout"));
    let stderr = read_tail(child.stderr.take().expect("piped stderr"));
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            if let Some(j) = &job {
                j.terminate();
            }
            let _ = child.kill();
            let _ = child.wait();
            // The pipes close when the last process is gone; do not wait forever for one that
            // could not be killed.
            for _ in 0..100 {
                if stdout.is_finished() && stderr.is_finished() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            return Ok(Ran {
                ok: false,
                cancelled: true,
                stdout: String::new(),
                stderr: String::new(),
            });
        }
        match child.try_wait()? {
            Some(s) => break s,
            None => std::thread::sleep(Duration::from_millis(60)),
        }
    };
    Ok(Ran {
        ok: status.success(),
        cancelled: false,
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
    })
}

fn io_error(e: &std::io::Error) -> ForgeError {
    ForgeError::new(ErrCode::Storage, e.to_string()).with_message(tr!(
        "저장소를 가져오지 못했습니다. 자세히를 열어 이유를 확인하세요.",
        "Couldn't get the repository. Open Details to see why."
    ))
}

/// What `sync` needs; no token in it, only the environment git reads it from.
pub struct SyncJob {
    pub url: String,
    pub dest: PathBuf,
    pub env: Vec<(String, String)>,
    /// Scrubbed from git's output before it is shown.
    pub token: String,
}

fn is_bare_repo(p: &Path) -> bool {
    p.join("HEAD").is_file() && p.join("objects").is_dir()
}

/// Clones into the cache, or fetches when it is already there. Blocking.
pub fn sync(job: &SyncJob, cancel: &AtomicBool) -> Result<(), ForgeError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(ForgeError::new(ErrCode::Cancelled, ""));
    }
    if crate::local::git_version().is_none() {
        return Err(ForgeError::bad_input(&crate::local::msg_git_missing()));
    }
    let dest = job.dest.as_path();
    if is_bare_repo(dest) {
        let mut c = git(&job.env);
        c.args(fetch_args(dest));
        let r = run(c, cancel).map_err(|e| io_error(&e))?;
        if r.cancelled {
            remove_locks(dest);
        }
        finish(r, &job.token)?;
        return follow_default_branch(job, cancel);
    }
    // Not there, or a clone that never finished: start clean in a sibling folder and move it in.
    let parent = dest.parent().ok_or_else(|| {
        ForgeError::new(ErrCode::Storage, "").with_message(tr!(
            "저장소를 가져오지 못했습니다. 자세히를 열어 이유를 확인하세요.",
            "Couldn't get the repository. Open Details to see why."
        ))
    })?;
    std::fs::create_dir_all(parent).map_err(|e| io_error(&e))?;
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // A folder of its own for each try: nothing left of an earlier one can write into it.
    let prefix = format!("{name}.part");
    remove_old_parts(parent, &prefix);
    let part = parent.join(format!("{prefix}-{}", uuid::Uuid::new_v4().simple()));
    if dest.exists() {
        std::fs::remove_dir_all(dest).map_err(|e| io_error(&e))?;
    }
    let mut c = git(&job.env);
    c.args(clone_args(&job.url, &part));
    let r = run(c, cancel).map_err(|e| io_error(&e))?;
    let outcome = finish(r, &job.token);
    if outcome.is_err() {
        let _ = remove_dir(&part);
        return outcome;
    }
    std::fs::rename(&part, dest).map_err(|e| io_error(&e))
}

/// Removes clones that never finished and could not be removed then. Best effort; a recent one
/// may belong to another running copy of the app.
fn remove_old_parts(parent: &Path, prefix: &str) {
    const OLD: Duration = Duration::from_secs(24 * 60 * 60);
    for e in std::fs::read_dir(parent).into_iter().flatten().flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|d| d > OLD));
        if old && e.file_name().to_string_lossy().starts_with(prefix) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Removes the lock files a killed fetch left in the cache; every later fetch would stop at them.
fn remove_locks(dest: &Path) {
    let mut dirs = vec![dest.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = e.path();
            if path.extension().is_some_and(|x| x == "lock") {
                let _ = std::fs::remove_file(&path);
            } else if e.file_type().is_ok_and(|t| t.is_dir())
                && (dir != dest || e.file_name() == "refs")
            {
                dirs.push(path);
            }
        }
    }
}

/// Points HEAD at the server's default branch when the branch it names is gone (the default
/// branch was renamed): a fetch updates branches but never HEAD.
fn follow_default_branch(job: &SyncJob, cancel: &AtomicBool) -> Result<(), ForgeError> {
    let in_cache = |args: &[&str]| {
        let mut c = git(&job.env);
        c.arg("-C").arg(&job.dest).args(args);
        run(c, cancel).map_err(|e| io_error(&e))
    };
    if in_cache(&["rev-parse", "--verify", "-q", "HEAD"])?.ok {
        return Ok(());
    }
    let r = in_cache(&[
        "-c",
        "credential.helper=",
        "ls-remote",
        "--symref",
        "origin",
        "HEAD",
    ])?;
    let default = default_branch(&r.stdout).map(str::to_string);
    finish(r, &job.token)?;
    match default {
        Some(branch) => finish(in_cache(&["symbolic-ref", "HEAD", &branch])?, &job.token),
        // an empty repository has no default branch yet
        None => Ok(()),
    }
}

/// `refs/heads/<name>` from `git ls-remote --symref <remote> HEAD`.
fn default_branch(ls_remote: &str) -> Option<&str> {
    ls_remote.lines().find_map(|l| {
        let (target, name) = l.strip_prefix("ref: ")?.split_once('\t')?;
        (name == "HEAD" && target.starts_with("refs/heads/")).then_some(target)
    })
}

fn finish(r: Ran, token: &str) -> Result<(), ForgeError> {
    if r.cancelled {
        Err(ForgeError::new(ErrCode::Cancelled, ""))
    } else if r.ok {
        Ok(())
    } else {
        Err(git_error(&r.stderr, token))
    }
}

// ───────────── running jobs ─────────────

/// Syncs in progress, so the UI can cancel one, and one lock per repository so two tabs opening
/// the same repository take turns.
#[derive(Default)]
pub struct ViewJobs {
    running: Mutex<HashMap<String, Vec<Arc<AtomicBool>>>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Disconnected accounts (ids are never used again): a sync that starts late stops at once.
    gone: Mutex<HashSet<String>>,
}

pub fn job_key(account_id: &str, full_name: &str) -> String {
    format!("{account_id}\n{full_name}")
}

impl ViewJobs {
    pub fn lock_for(&self, key: &str) -> Arc<Mutex<()>> {
        lock(&self.locks)
            .entry(key.to_string())
            .or_default()
            .clone()
    }

    pub fn begin(&self, key: &str) -> Arc<AtomicBool> {
        let mut running = lock(&self.running);
        let account = key.split('\n').next().unwrap_or_default();
        let flag = Arc::new(AtomicBool::new(lock(&self.gone).contains(account)));
        running
            .entry(key.to_string())
            .or_default()
            .push(flag.clone());
        flag
    }

    pub fn end(&self, key: &str, flag: &Arc<AtomicBool>) {
        let mut m = lock(&self.running);
        if let Some(v) = m.get_mut(key) {
            v.retain(|f| !Arc::ptr_eq(f, flag));
            if v.is_empty() {
                m.remove(key);
            }
        }
    }

    /// Asks every sync of this repository to stop; true when one was running.
    pub fn cancel(&self, key: &str) -> bool {
        let m = lock(&self.running);
        match m.get(key) {
            Some(v) => {
                for f in v {
                    f.store(true, Ordering::SeqCst);
                }
                !v.is_empty()
            }
            None => false,
        }
    }

    /// Disconnecting an account stops its syncs and deletes its copies under `root`. Blocking.
    pub fn forget_account(&self, root: &Path, account_id: &str) {
        let Some(dir) = safe_account_dir(account_id).map(|d| root.join(d)) else {
            return;
        };
        let mine = job_key(account_id, "");
        {
            let running = lock(&self.running);
            lock(&self.gone).insert(account_id.to_string());
            for (_, flags) in running.iter().filter(|(k, _)| k.starts_with(&mine)) {
                flags.iter().for_each(|f| f.store(true, Ordering::SeqCst));
            }
        }
        for _ in 0..250 {
            if !lock(&self.running).keys().any(|k| k.starts_with(&mine)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if let Err(e) = remove_dir(&dir) {
            log::warn!("could not delete the copies of a disconnected account: {e}");
        }
    }
}

/// Deletes a folder, if it is there. Windows may hold files of a killed process for a moment.
fn remove_dir(dir: &Path) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match std::fs::remove_dir_all(dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !dir.exists() => return Ok(()),
            Err(_) if tries < 10 => tries += 1,
            r => return r,
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_names_have_no_separators_or_traversal() {
        for n in [
            "owner/name",
            "group/sub/project",
            "../../etc/passwd",
            "a\\b/c",
            "con/nul",
            "..",
            ".hidden/x",
            "with space/ünï",
            "",
        ] {
            let d = cache_dir_name(n);
            assert!(!d.contains('/') && !d.contains('\\'), "{d}");
            assert!(!d.starts_with('.'), "{d}");
            assert!(d.ends_with(".git"), "{d}");
            assert!(d.len() < 100, "{d}");
        }
        assert!(cache_dir_name("owner/name").starts_with("owner_name-"));
        assert!(cache_dir_name("group/sub/project").starts_with("group_sub_project-"));
    }

    #[test]
    fn names_that_sanitize_alike_stay_apart() {
        assert_ne!(cache_dir_name("a/b_c"), cache_dir_name("a_b/c"));
        assert_ne!(cache_dir_name("Owner/Name"), cache_dir_name("owner/name"));
        assert_eq!(cache_dir_name("a/b"), cache_dir_name("a/b"));
    }

    #[test]
    fn cache_path_stays_under_the_root() {
        let root = Path::new("root");
        let p = cache_path(root, "3f2c-aa_1", "o/r").unwrap();
        assert!(p.starts_with(root));
        assert_eq!(p.parent().unwrap().parent().unwrap(), root);
        assert!(cache_path(root, "../x", "o/r").is_none());
        assert!(cache_path(root, "a/b", "o/r").is_none());
        assert!(cache_path(root, "", "o/r").is_none());
        let evil = cache_path(root, "ok", "../../x").unwrap();
        assert!(evil.starts_with(root.join("ok")));
        assert_eq!(evil.parent().unwrap(), root.join("ok"));
    }

    #[test]
    fn header_per_forge() {
        use base64::Engine;
        let dec = |h: &str| {
            let b = h.strip_prefix("Authorization: Basic ").unwrap();
            String::from_utf8(base64::engine::general_purpose::STANDARD.decode(b).unwrap()).unwrap()
        };
        assert_eq!(
            dec(&auth_header(ForgeKind::Github, "me", "tok")),
            "x-access-token:tok"
        );
        assert_eq!(
            dec(&auth_header(ForgeKind::Gitlab, "me", "tok")),
            "oauth2:tok"
        );
        assert_eq!(dec(&auth_header(ForgeKind::Gitea, "me", "tok")), "me:tok");
        assert_eq!(dec(&auth_header(ForgeKind::Gitea, "", "tok")), "token:tok");
        assert_eq!(
            dec(&auth_header(ForgeKind::Gitea, "a:b", "tok")),
            "token:tok"
        );
    }

    #[test]
    fn env_scopes_the_header_to_the_origin() {
        let env = auth_env(
            ForgeKind::Gitlab,
            "me",
            "https://git.example.com:8443/gitlab",
            "tok",
        )
        .unwrap();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("GIT_CONFIG_COUNT"), Some("1"));
        assert_eq!(
            get("GIT_CONFIG_KEY_0"),
            Some("http.https://git.example.com:8443/.extraheader")
        );
        assert!(get("GIT_CONFIG_VALUE_0")
            .unwrap()
            .starts_with("Authorization: Basic "));
        assert_eq!(get("GIT_TERMINAL_PROMPT"), Some("0"));
        assert!(auth_env(ForgeKind::Github, "me", "not a url", "tok").is_err());
    }

    #[test]
    fn origins() {
        assert_eq!(
            origin_of("https://github.com/o/r.git").as_deref(),
            Some("https://github.com")
        );
        assert!(same_origin_url(
            "https://git.example.com/gitlab",
            "https://git.example.com/gitlab/g/p.git"
        ));
        assert!(!same_origin_url(
            "https://git.example.com",
            "https://evil.example.com/o/r.git"
        ));
        assert!(!same_origin_url(
            "https://git.example.com",
            "http://git.example.com/o/r.git"
        ));
    }

    #[test]
    fn no_token_in_arguments() {
        let dest = Path::new("dest.git");
        let all = clone_args("https://github.com/o/r.git", dest)
            .into_iter()
            .chain(fetch_args(dest))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(!all.contains("Authorization"));
        assert!(all.contains("credential.helper="));
        assert!(clone_args("https://h/o/r.git", dest).contains(&"--".to_string()));
        assert!(fetch_args(dest).contains(&"--prune".to_string()));
    }

    #[test]
    fn git_output_is_sorted() {
        assert_eq!(
            classify("fatal: Authentication failed for 'https://github.com/o/r.git/'"),
            ErrCode::Auth
        );
        assert_eq!(
            classify("fatal: could not read Username for 'https://x': terminal prompts disabled"),
            ErrCode::Auth
        );
        assert_eq!(
            classify("fatal: unable to access 'https://x/': The requested URL returned error: 403"),
            ErrCode::Forbidden
        );
        assert_eq!(classify("remote: Repository not found."), ErrCode::NotFound);
        assert_eq!(
            classify("fatal: unable to access 'https://x/': Could not resolve host: x"),
            ErrCode::Network
        );
        assert_eq!(classify("fatal: something odd"), ErrCode::Server);
    }

    #[test]
    fn errors_hide_the_token() {
        let e = git_error("fatal: bad header Basic abcd1234 here", "abcd1234");
        assert!(!e.detail.unwrap_or_default().contains("abcd1234"));
    }

    #[test]
    fn cancel_reaches_running_jobs() {
        let jobs = ViewJobs::default();
        let k = job_key("a", "o/r");
        assert!(!jobs.cancel(&k));
        let f = jobs.begin(&k);
        assert!(!f.load(Ordering::SeqCst));
        assert!(jobs.cancel(&k));
        assert!(f.load(Ordering::SeqCst));
        jobs.end(&k, &f);
        assert!(!jobs.cancel(&k));
    }

    #[test]
    fn disconnecting_an_account_deletes_its_copies_only() {
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        let mine = cache_path(&base, "acct-1", "o/r").unwrap();
        let other = cache_path(&base, "acct-10", "o/r").unwrap();
        for d in [&mine, &other] {
            std::fs::create_dir_all(d).unwrap();
            std::fs::write(d.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        }
        let mut readonly = std::fs::metadata(mine.join("HEAD")).unwrap().permissions();
        readonly.set_readonly(true); // like git's packs
        std::fs::set_permissions(mine.join("HEAD"), readonly).unwrap();

        let jobs = Arc::new(ViewJobs::default());
        let (k, k10) = (job_key("acct-1", "o/r"), job_key("acct-10", "o/r"));
        let (flag, flag10) = (jobs.begin(&k), jobs.begin(&k10));
        let ended = Arc::new(AtomicBool::new(false));
        let sync = {
            let (jobs, ended) = (jobs.clone(), ended.clone());
            std::thread::spawn(move || {
                while !flag.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(100));
                ended.store(true, Ordering::SeqCst);
                jobs.end(&k, &flag);
            })
        };
        jobs.forget_account(&base, "acct-1");
        assert!(ended.load(Ordering::SeqCst), "waited for the running sync");
        sync.join().unwrap();
        assert!(!base.join("acct-1").exists());
        assert!(other.join("HEAD").exists());
        assert!(!flag10.load(Ordering::SeqCst));
        // a sync that was still on its way stops before it does anything
        assert!(jobs.begin(&job_key("acct-1", "o/x")).load(Ordering::SeqCst));

        jobs.forget_account(&base, "../acct-10");
        jobs.forget_account(&base, "");
        jobs.forget_account(&base, "never-viewed");
        assert!(other.join("HEAD").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "tester@example.invalid")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "tester@example.invalid")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// Clone, then fetch a new branch, a new tag and a deletion, against a local repository.
    #[test]
    fn clones_then_fetches_branches_and_tags() {
        if crate::local::git_version().is_none() {
            return;
        }
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git_ok(&src, &["init", "-q", "-b", "main"]);
        std::fs::write(src.join("a.txt"), "one\n").unwrap();
        git_ok(&src, &["add", "."]);
        git_ok(&src, &["commit", "-q", "-m", "first"]);
        git_ok(&src, &["branch", "gone"]);

        let dest = cache_path(&base.join("cache"), "acct", "o/r").unwrap();
        let job = SyncJob {
            url: src.to_string_lossy().into_owned(),
            dest: dest.clone(),
            env: Vec::new(),
            token: String::new(),
        };
        let cancel = AtomicBool::new(false);
        sync(&job, &cancel).unwrap();
        assert!(is_bare_repo(&dest));
        assert!(git_ok(&dest, &["branch", "--list", "gone"]).contains("gone"));

        std::fs::write(src.join("a.txt"), "two\n").unwrap();
        git_ok(&src, &["commit", "-q", "-am", "second"]);
        git_ok(&src, &["branch", "topic"]);
        git_ok(&src, &["tag", "v1"]);
        git_ok(&src, &["branch", "-D", "gone"]);
        sync(&job, &cancel).unwrap();
        assert_eq!(
            git_ok(&dest, &["rev-parse", "main"]),
            git_ok(&src, &["rev-parse", "main"])
        );
        assert!(git_ok(&dest, &["branch", "--list", "topic"]).contains("topic"));
        assert!(git_ok(&dest, &["tag", "--list", "v1"]).contains("v1"));
        assert!(git_ok(&dest, &["branch", "--list", "gone"]).is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn head_follows_a_renamed_default_branch() {
        if crate::local::git_version().is_none() {
            return;
        }
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git_ok(&src, &["init", "-q", "-b", "master"]);
        git_ok(&src, &["commit", "-q", "--allow-empty", "-m", "first"]);
        let job = SyncJob {
            url: src.to_string_lossy().into_owned(),
            dest: base.join("cache").join("x.git"),
            env: Vec::new(),
            token: String::new(),
        };
        let cancel = AtomicBool::new(false);
        sync(&job, &cancel).unwrap();
        git_ok(&src, &["branch", "-m", "master", "trunk"]);
        sync(&job, &cancel).unwrap();
        assert_eq!(
            git_ok(&job.dest, &["symbolic-ref", "HEAD"]),
            "refs/heads/trunk"
        );
        assert_eq!(
            git_ok(&job.dest, &["rev-parse", "HEAD"]),
            git_ok(&src, &["rev-parse", "HEAD"])
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn default_branch_from_ls_remote() {
        assert_eq!(
            default_branch("ref: refs/heads/trunk\tHEAD\nabc\tHEAD\n"),
            Some("refs/heads/trunk")
        );
        assert_eq!(default_branch("abc\tHEAD\n"), None);
        assert_eq!(default_branch(""), None);
    }

    #[test]
    fn locks_of_a_killed_fetch_are_removed() {
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(base.join("refs/heads/a")).unwrap();
        std::fs::create_dir_all(base.join("objects/pack")).unwrap();
        for f in [
            "packed-refs.lock",
            "refs/heads/a/b.lock",
            "refs/heads/a/b",
            "objects/pack/x.lock",
        ] {
            std::fs::write(base.join(f), "").unwrap();
        }
        remove_locks(&base);
        assert!(!base.join("packed-refs.lock").exists());
        assert!(!base.join("refs/heads/a/b.lock").exists());
        assert!(base.join("refs/heads/a/b").exists());
        assert!(base.join("objects/pack/x.lock").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Cancelling ends the processes git started too, not only the first one.
    #[test]
    fn cancel_kills_the_whole_tree() {
        if crate::local::git_version().is_none() {
            return;
        }
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let mut c = git(&[]);
        // git -> sh -> sh: the innermost writes a line every 100 ms
        c.current_dir(&base).args([
            "-c",
            "alias.slow=!sh -c 'while :; do echo x >>out.txt; sleep 0.1; done'",
            "slow",
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let stop = cancel.clone();
        let out = base.join("out.txt");
        let started = out.clone();
        let t = std::thread::spawn(move || {
            for _ in 0..200 {
                if started.exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            stop.store(true, Ordering::SeqCst);
        });
        assert!(run(c, &cancel).unwrap().cancelled);
        t.join().unwrap();
        let size = || std::fs::metadata(&out).unwrap().len();
        let after = size();
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(size(), after, "still running");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_cancelled_sync_reports_cancelled() {
        if crate::local::git_version().is_none() {
            return;
        }
        let base = std::env::temp_dir().join(format!("ratatosk-view-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let job = SyncJob {
            url: base.join("missing").to_string_lossy().into_owned(),
            dest: base.join("cache").join("x.git"),
            env: Vec::new(),
            token: String::new(),
        };
        let cancel = AtomicBool::new(true);
        let e = sync(&job, &cancel).unwrap_err();
        assert_eq!(e.code, ErrCode::Cancelled);
        assert!(!is_bare_repo(&job.dest));
        let _ = std::fs::remove_dir_all(&base);
    }
}
