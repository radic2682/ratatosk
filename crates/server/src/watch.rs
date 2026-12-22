//! File watching for the open repository.
//!
//! Directories are watched one by one (non-recursive) so the walk can skip
//! `.git/objects`, nested repositories and gitignored directories instead of
//! burning inotify watches on them. When watches cannot be added (inotify
//! limit, or any backend failure) the watcher falls back to polling the few
//! files under `.git` that matter.
//!
//! On Windows a watched directory keeps its parents from being renamed, so
//! there one recursive watch covers the whole tree and events from the
//! directories the walk would skip are dropped as they arrive.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use notify::event::{AccessKind, AccessMode, CreateKind, EventKind, ModifyKind, RenameMode};
use notify::Watcher as _;

use crate::{git, log};

/// Quiet time before a batch of events is reported.
const DEBOUNCE: Duration = Duration::from_millis(150);
/// Quiet time when only git's own files changed (a commit, a checkout from a
/// terminal): git writes them within milliseconds, and the graph should
/// follow quickly.
const GIT_DEBOUNCE: Duration = Duration::from_millis(40);
/// Longest a busy stream of events can delay a report.
const MAX_DELAY: Duration = Duration::from_millis(1000);
const POLL_EVERY: Duration = Duration::from_secs(1);
/// How long new directories wait for their watches, so a burst of them
/// shares one ignore check.
const WATCH_DELAY: Duration = Duration::from_millis(30);
/// New directories that get watches at once, at most, during a burst.
const WATCH_CHUNK: usize = 512;
/// One recursive watch instead of one per directory.
const RECURSIVE: bool = cfg!(windows);
/// Windows collects events in a 16 KB buffer and drops them without a word
/// when it is full; this many bytes within [`BURST`] mean that it may be.
const BURST_BYTES: usize = 8 * 1024;
const BURST: Duration = Duration::from_millis(100);
/// How often such bursts report that anything may have changed.
const CATCH_UP_EVERY: Duration = Duration::from_secs(5);
/// Work-tree paths reported per batch.
pub const SAMPLE: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    Batch {
        /// HEAD, branches, tags, stash or config moved.
        refs: bool,
        /// Index (or merge/rebase state) changed.
        index: bool,
        /// Work-tree changes; `paths` is a sample relative to the root,
        /// empty when the backend lost track and everything may have changed.
        worktree: bool,
        paths: Vec<String>,
    },
    Degraded(String),
}

#[derive(Debug, Clone)]
pub struct Config {
    pub root: PathBuf,
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
    pub bare: bool,
    /// Stop adding watches past this many and fall back to polling.
    pub max_watches: Option<usize>,
}

pub struct Watch {
    stop: Arc<AtomicBool>,
    /// Set once the watcher has fallen back to polling (it can happen later,
    /// when a new directory hits the watch limit).
    polling: Arc<AtomicBool>,
}

impl Watch {
    pub fn mode(&self) -> &'static str {
        if self.polling.load(Ordering::SeqCst) {
            "poll"
        } else {
            "inotify"
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

// ───────────────────────── classification ─────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitKind {
    Index,
    Refs,
    Ignore,
}

/// What a change to `rel` (relative to a git dir, `/`-separated) means.
pub fn classify_git(rel: &str) -> GitKind {
    if rel.ends_with(".lock") || rel == "objects" || rel.starts_with("objects/") {
        return GitKind::Ignore;
    }
    match rel {
        "index" => GitKind::Index,
        "HEAD" | "packed-refs" | "config" | "refs" | "logs/refs/stash" | "shallow" => GitKind::Refs,
        "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" | "BISECT_LOG"
        | "rebase-merge" | "rebase-apply" => GitKind::Index,
        _ if rel.starts_with("refs/") => GitKind::Refs,
        _ if rel.starts_with("rebase-merge/") || rel.starts_with("rebase-apply/") => GitKind::Index,
        _ => GitKind::Ignore,
    }
}

fn rel_str(p: &Path) -> String {
    p.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

#[derive(Debug, PartialEq, Eq)]
pub enum Where {
    Git(GitKind),
    WorkTree(String),
    Outside,
}

pub fn locate(cfg: &Config, p: &Path) -> Where {
    if let Ok(rel) = p.strip_prefix(&cfg.git_dir) {
        let k = classify_git(&rel_str(rel));
        // linked worktrees: refs live in the common dir
        if k != GitKind::Ignore || cfg.git_dir == cfg.common_dir {
            return Where::Git(k);
        }
    }
    if let Ok(rel) = p.strip_prefix(&cfg.common_dir) {
        let rel = rel_str(rel);
        let k = classify_git(&rel);
        // In a linked worktree the common dir's own HEAD, index and merge
        // state belong to the main worktree; only shared refs matter here.
        if cfg.git_dir != cfg.common_dir && (rel == "HEAD" || k == GitKind::Index) {
            return Where::Git(GitKind::Ignore);
        }
        return Where::Git(k);
    }
    if cfg.bare {
        return Where::Outside;
    }
    match p.strip_prefix(&cfg.root) {
        Ok(rel) => {
            let r = rel_str(rel);
            // a nested .git (submodule, our own when git_dir is elsewhere) is noise
            if r.is_empty()
                || r == ".git"
                || r.starts_with(".git/")
                || r.contains("/.git/")
                || r.ends_with("/.git")
            {
                Where::Outside
            } else {
                Where::WorkTree(r)
            }
        }
        Err(_) => Where::Outside,
    }
}

// ───────────────────────── adding watches ─────────────────────────

#[derive(Debug)]
pub enum AddError {
    /// The directory vanished or is unreadable; skip it.
    Skip,
    /// Out of watches (or the backend broke): give up on watching.
    Fatal(String),
}

pub trait AddWatch {
    fn add(&mut self, dir: &Path) -> Result<(), AddError>;
}

struct Notify<'a> {
    w: &'a mut notify::RecommendedWatcher,
    count: usize,
    max: Option<usize>,
}

impl Notify<'_> {
    fn watch(&mut self, dir: &Path, mode: notify::RecursiveMode) -> Result<(), AddError> {
        if self.max.is_some_and(|m| self.count >= m) {
            return Err(AddError::Fatal(format!(
                "watch limit of {} directories reached",
                self.count
            )));
        }
        match self.w.watch(dir, mode) {
            Ok(()) => {
                self.count += 1;
                Ok(())
            }
            Err(e) => Err(classify_notify_error(e)),
        }
    }
}

impl AddWatch for Notify<'_> {
    fn add(&mut self, dir: &Path) -> Result<(), AddError> {
        self.watch(dir, notify::RecursiveMode::NonRecursive)
    }
}

fn classify_notify_error(e: notify::Error) -> AddError {
    use notify::ErrorKind as K;
    const LIMIT: &str = "inotify watch limit reached (fs.inotify.max_user_watches)";
    match &e.kind {
        K::PathNotFound | K::WatchNotFound => AddError::Skip,
        K::MaxFilesWatch => AddError::Fatal(LIMIT.into()),
        // ENOSPC from inotify_add_watch means the per-user watch budget is spent
        K::Io(io) if io.raw_os_error() == Some(28) => AddError::Fatal(LIMIT.into()),
        K::Io(io)
            if matches!(
                io.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
            ) =>
        {
            AddError::Skip
        }
        _ => AddError::Fatal(format!("file watching failed: {e}")),
    }
}

/// Watches `top` and the directories below it, except those `skip` rejects.
/// Returns the directories watched.
pub fn add_tree(
    a: &mut dyn AddWatch,
    top: &Path,
    skip: &dyn Fn(&Path) -> bool,
) -> Result<usize, String> {
    let mut n = 0;
    let mut stack = vec![top.to_path_buf()];
    while let Some(dir) = stack.pop() {
        match a.add(&dir) {
            Ok(()) => n += 1,
            Err(AddError::Skip) => continue,
            Err(AddError::Fatal(r)) => return Err(r),
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in rd.flatten() {
            // file_type does not follow symlinks: linked dirs are not descended
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let p = e.path();
            if !skip(&p) {
                stack.push(p);
            }
        }
    }
    Ok(n)
}

/// Gitignored directories (absolute), cheap to get with `--directory`.
fn ignored_dirs(root: &Path) -> HashSet<PathBuf> {
    let out = git::run(git::read_cmd(root).args([
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
    ]));
    let mut set = HashSet::new();
    if let Ok(o) = out {
        if o.ok() {
            for rec in o.stdout.split(|&b| b == 0) {
                if let Some(d) = rec.strip_suffix(b"/") {
                    set.insert(root.join(String::from_utf8_lossy(d).as_ref()));
                }
            }
        }
    }
    set
}

/// The gitignored ones among `dirs` (absolute, under `root`), with one git
/// call for all of them: a burst of new directories (an `npm install`, an
/// unpacked archive) must not start a git per directory.
fn ignored_among(root: &Path, dirs: &[PathBuf]) -> HashSet<PathBuf> {
    let mut input = Vec::new();
    for d in dirs {
        if let Ok(rel) = d.strip_prefix(root) {
            input.extend_from_slice(rel_str(rel).as_bytes());
            input.extend_from_slice(&[b'/', 0]);
        }
    }
    if input.is_empty() {
        return HashSet::new();
    }
    let mut c = git::read_cmd(root);
    c.args(["check-ignore", "-z", "--stdin"]);
    let Ok(out) = git::run_with_input(&mut c, Some(&input)) else {
        return HashSet::new();
    };
    // exit 1 = nothing ignored
    if !out.ok() {
        return HashSet::new();
    }
    out.stdout
        .split(|&b| b == 0)
        .filter_map(|r| r.strip_suffix(b"/"))
        .map(|r| root.join(String::from_utf8_lossy(r).as_ref()))
        .collect()
}

/// Drops gitignored paths from a sample.
fn filter_ignored(root: &Path, paths: Vec<String>) -> Vec<String> {
    if paths.is_empty() {
        return paths;
    }
    let mut input = Vec::new();
    for p in &paths {
        input.extend_from_slice(p.as_bytes());
        input.push(0);
    }
    let mut c = git::read_cmd(root);
    c.args(["check-ignore", "-z", "--stdin"]);
    let Ok(out) = git::run_with_input(&mut c, Some(&input)) else {
        return paths;
    };
    // exit 1 = nothing ignored; anything else non-zero = error, keep all
    if !out.ok() {
        return paths;
    }
    let ignored: HashSet<&[u8]> = out
        .stdout
        .split(|&b| b == 0)
        .filter(|r| !r.is_empty())
        .collect();
    paths
        .into_iter()
        .filter(|p| !ignored.contains(p.as_bytes()))
        .collect()
}

fn has_git_entry(dir: &Path) -> bool {
    dir.join(".git").exists()
}

fn worktree_skip(cfg: &Config, ignored: &HashSet<PathBuf>) -> impl Fn(&Path) -> bool {
    let git_dir = cfg.git_dir.clone();
    let common = cfg.common_dir.clone();
    let ignored = ignored.clone();
    move |p: &Path| {
        p.file_name().is_some_and(|n| n == ".git")
            || p == git_dir
            || p == common
            || ignored.contains(p)
            || has_git_entry(p)
    }
}

fn add_git_dirs(a: &mut dyn AddWatch, cfg: &Config) -> Result<(), String> {
    let none = |_: &Path| false;
    let only_top = |_: &Path| true;
    add_tree(a, &cfg.git_dir, &only_top)?;
    if cfg.common_dir != cfg.git_dir {
        add_tree(a, &cfg.common_dir, &only_top)?;
    }
    add_tree(a, &cfg.common_dir.join("refs"), &none)?;
    let stash_dir = cfg.common_dir.join("logs/refs");
    if stash_dir.is_dir() {
        add_tree(a, &stash_dir, &only_top)?;
    }
    // rebase state dirs come and go; their creation is seen in the git dir
    Ok(())
}

/// Adds every watch for the repository (again: watched directories are no-ops).
fn add_all(a: &mut Notify, cfg: &Config, ignored: &HashSet<PathBuf>) -> Result<(), String> {
    if !RECURSIVE {
        add_git_dirs(a, cfg)?;
        if !cfg.bare {
            add_tree(a, &cfg.root, &worktree_skip(cfg, ignored))?;
        }
        return Ok(());
    }
    let root = (!cfg.bare).then_some(&cfg.root);
    let mut tops: Vec<&PathBuf> = Vec::new();
    for dir in root.into_iter().chain([&cfg.common_dir, &cfg.git_dir]) {
        if !tops.iter().any(|t| dir.starts_with(t)) {
            tops.push(dir);
        }
    }
    for dir in tops {
        match a.watch(dir, notify::RecursiveMode::Recursive) {
            Ok(()) => {}
            Err(AddError::Skip) => return Err(format!("cannot watch {}", dir.display())),
            Err(AddError::Fatal(reason)) => return Err(reason),
        }
    }
    Ok(())
}

/// Finds the events of a recursive watch that come from directories the
/// walk would have skipped.
#[derive(Default)]
struct Skipped {
    ignored: HashSet<PathBuf>,
    /// Directories seen so far, and whether they are nested repositories.
    nested: HashMap<PathBuf, bool>,
}

impl Skipped {
    fn contains(&mut self, cfg: &Config, p: &Path) -> bool {
        if p.starts_with(&cfg.git_dir) || p.starts_with(&cfg.common_dir) {
            return false;
        }
        if p.file_name().is_some_and(|n| n == ".git") {
            self.nested.clear();
        }
        let below = |d: &&Path| *d != cfg.root && d.starts_with(&cfg.root);
        self.ignored.contains(p)
            || p.ancestors().skip(1).take_while(below).any(|d| {
                self.ignored.contains(d)
                    || match self.nested.get(d) {
                        Some(&nested) => nested,
                        None => {
                            let nested = has_git_entry(d);
                            self.nested.insert(d.to_path_buf(), nested);
                            nested
                        }
                    }
            })
    }
}

/// Notices when events come so fast that the system may have dropped some.
#[derive(Default)]
struct Burst {
    since: Option<Instant>,
    bytes: usize,
}

impl Burst {
    /// Counts an event for `p`; true when the buffer may have overflowed.
    fn add(&mut self, p: &Path, now: Instant) -> bool {
        if self.since.is_none_or(|t| now.duration_since(t) > BURST) {
            (self.since, self.bytes) = (Some(now), 0);
        }
        // FILE_NOTIFY_INFORMATION: 12 bytes and the name in UTF-16
        self.bytes += 12 + p.as_os_str().len() * 2;
        self.bytes >= BURST_BYTES
    }
}

// ───────────────────────── start ─────────────────────────

/// Starts watching; `on_change` runs on the watcher thread.
pub fn start(cfg: Config, on_change: impl Fn(Change) + Send + 'static) -> Watch {
    let stop = Arc::new(AtomicBool::new(false));
    let polling = Arc::new(AtomicBool::new(false));
    let (tx, rx) = crossbeam_channel::unbounded::<notify::Result<notify::Event>>();
    let watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    });
    let setup = watcher
        .map_err(|e| format!("file watching unavailable: {e}"))
        .and_then(|mut w| {
            let t0 = Instant::now();
            let mut a = Notify {
                w: &mut w,
                count: 0,
                max: cfg.max_watches,
            };
            let ignored = if cfg.bare {
                HashSet::new()
            } else {
                ignored_dirs(&cfg.root)
            };
            add_all(&mut a, &cfg, &ignored)?;
            log!("watching {} directories ({:?})", a.count, t0.elapsed());
            let count = a.count;
            Ok((w, count, ignored))
        });

    match setup {
        Ok((w, count, ignored)) => {
            let (s, p) = (stop.clone(), polling.clone());
            std::thread::Builder::new()
                .name("watch".into())
                .spawn(move || event_loop(cfg, w, count, ignored, rx, s, p, on_change))
                .expect("spawn watcher thread");
            Watch { stop, polling }
        }
        Err(reason) => {
            log!("watch degraded: {reason}");
            polling.store(true, Ordering::SeqCst);
            let (s, p) = (stop.clone(), polling.clone());
            std::thread::Builder::new()
                .name("poll".into())
                .spawn(move || poll_loop(cfg, s, p, on_change, Some(reason)))
                .expect("spawn poll thread");
            Watch { stop, polling }
        }
    }
}

#[derive(Default)]
struct Pending {
    refs: bool,
    index: bool,
    worktree: bool,
    paths: BTreeSet<String>,
    /// More paths changed than were kept in `paths`.
    overflow: bool,
    /// The backend lost events; directories made meanwhile need watches.
    rescan: bool,
    first: Option<Instant>,
    last: Option<Instant>,
}

impl Pending {
    /// Events are missing: anything may have changed.
    fn lost(&mut self, cfg: &Config) {
        self.refs = true;
        self.index = true;
        self.worktree = !cfg.bare;
        self.overflow = true;
        self.paths.clear();
        self.last = Some(Instant::now());
        self.first = self.first.or(self.last);
    }

    fn quiet(&self) -> Duration {
        if self.worktree {
            DEBOUNCE
        } else {
            GIT_DEBOUNCE
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn event_loop(
    cfg: Config,
    mut w: notify::RecommendedWatcher,
    mut count: usize,
    ignored: HashSet<PathBuf>,
    rx: crossbeam_channel::Receiver<notify::Result<notify::Event>>,
    stop: Arc<AtomicBool>,
    polling: Arc<AtomicBool>,
    on_change: impl Fn(Change),
) {
    let mut p = Pending::default();
    // new directories waiting for watches
    let mut watch_later: Vec<PathBuf> = Vec::new();
    let mut later_since: Option<Instant> = None;
    let mut skipped = Skipped {
        ignored: ignored.clone(),
        ..Skipped::default()
    };
    let mut burst = Burst::default();
    // events may be missing since; when anything was last reported as changed
    let mut lossy = false;
    let mut caught_up: Option<Instant> = None;
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let mut wait = match p.first {
            Some(_) => p
                .quiet()
                .saturating_sub(p.last.map(|l| l.elapsed()).unwrap_or_default())
                .max(Duration::from_millis(5)),
            None => Duration::from_millis(200),
        };
        if let Some(t) = later_since {
            wait = wait.min(
                WATCH_DELAY
                    .saturating_sub(t.elapsed())
                    .max(Duration::from_millis(5)),
            );
        }
        match rx.recv_timeout(wait) {
            Ok(Ok(mut ev)) => {
                if RECURSIVE && !ev.paths.is_empty() {
                    let now = Instant::now();
                    for path in &ev.paths {
                        lossy |= burst.add(path, now);
                    }
                    ev.paths.retain(|path| !skipped.contains(&cfg, path));
                }
                let mut new_dirs = absorb(&cfg, &ev, &mut p);
                if std::mem::take(&mut p.rescan) {
                    // walk everything again; already watched directories are no-ops
                    let mut a = Notify {
                        w: &mut w,
                        count,
                        max: cfg.max_watches,
                    };
                    let res = match RECURSIVE {
                        true => Ok(()),
                        false => add_all(&mut a, &cfg, &ignored),
                    };
                    count = a.count;
                    if let Err(reason) = res {
                        drop(w);
                        return poll_loop(cfg, stop, polling, on_change, Some(reason));
                    }
                    new_dirs.clear();
                    watch_later.clear();
                    later_since = None;
                }
                new_dirs.retain(|d| !watch_later.contains(d));
                if !new_dirs.is_empty() {
                    later_since.get_or_insert_with(Instant::now);
                }
                watch_later.extend(new_dirs);
            }
            Ok(Err(e)) => {
                log!("watch error: {e}");
                if let AddError::Fatal(reason) = classify_notify_error(e) {
                    drop(w);
                    return poll_loop(cfg, stop, polling, on_change, Some(reason));
                }
            }
            Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
            Err(crossbeam_channel::RecvTimeoutError::Disconnected) => return,
        }
        // New directories get watches a moment later, once a burst pauses
        // (or in chunks during a long one), with one ignore check for all.
        let due = later_since.is_some_and(|t| t.elapsed() >= WATCH_DELAY);
        if !watch_later.is_empty() && ((due && rx.is_empty()) || watch_later.len() >= WATCH_CHUNK) {
            later_since = None;
            let dirs = std::mem::take(&mut watch_later);
            let (in_git, in_tree): (Vec<PathBuf>, Vec<PathBuf>) = dirs
                .into_iter()
                .partition(|d| d.starts_with(&cfg.git_dir) || d.starts_with(&cfg.common_dir));
            let skip = ignored_among(&cfg.root, &in_tree);
            if RECURSIVE {
                skipped.ignored.extend(skip);
            } else {
                let mut a = Notify {
                    w: &mut w,
                    count,
                    max: cfg.max_watches,
                };
                let mut res = Ok(());
                for d in &in_git {
                    res = res.and_then(|_| add_tree(&mut a, d, &|_: &Path| false).map(|_| ()));
                }
                for d in in_tree.iter().filter(|d| !skip.contains(*d)) {
                    res = res.and_then(|_| {
                        add_tree(&mut a, d, &worktree_skip(&cfg, &ignored)).map(|_| ())
                    });
                }
                count = a.count;
                if let Err(reason) = res {
                    drop(w);
                    return poll_loop(cfg, stop, polling, on_change, Some(reason));
                }
            }
        }
        if lossy && caught_up.is_none_or(|t| t.elapsed() >= CATCH_UP_EVERY) {
            lossy = false;
            caught_up = Some(Instant::now());
            p.lost(&cfg);
        }
        if let (Some(first), Some(last)) = (p.first, p.last) {
            if last.elapsed() >= p.quiet() || first.elapsed() >= MAX_DELAY {
                flush(&cfg, std::mem::take(&mut p), &stop, &on_change);
            }
        }
    }
}

/// Folds one event into `p`; returns new directories that need watches.
fn absorb(cfg: &Config, ev: &notify::Event, p: &mut Pending) -> Vec<PathBuf> {
    let now = Instant::now();
    let mut new_dirs = Vec::new();
    if ev.need_rescan() {
        p.lost(cfg);
        p.rescan = true;
    } else {
        match ev.kind {
            // reads (git status, editors opening files) are not changes
            EventKind::Access(AccessKind::Close(AccessMode::Write)) => {}
            EventKind::Access(_) => return new_dirs,
            _ => {}
        }
        let may_be_new_dir = matches!(
            ev.kind,
            EventKind::Create(CreateKind::Folder | CreateKind::Any)
                | EventKind::Modify(ModifyKind::Name(
                    RenameMode::To | RenameMode::Both | RenameMode::Any
                ))
        );
        for (i, path) in ev.paths.iter().enumerate() {
            // for a "both" rename the destination is the last path
            if may_be_new_dir && (ev.paths.len() == 1 || i == ev.paths.len() - 1) && path.is_dir() {
                new_dirs.push(path.clone());
            }
            // Past the sample limit a work-tree path only needs telling apart
            // from git's own files: skip building its name (file storms).
            if p.overflow
                && !cfg.bare
                && path.starts_with(&cfg.root)
                && !path.starts_with(&cfg.git_dir)
                && !path.starts_with(&cfg.common_dir)
                && !path.components().any(|c| c.as_os_str() == ".git")
            {
                p.worktree = true;
                continue;
            }
            match locate(cfg, path) {
                Where::Git(GitKind::Index) => p.index = true,
                Where::Git(GitKind::Refs) => p.refs = true,
                Where::Git(GitKind::Ignore) | Where::Outside => continue,
                Where::WorkTree(rel) => {
                    p.worktree = true;
                    if p.paths.len() < 2000 {
                        p.paths.insert(rel);
                    } else {
                        p.overflow = true;
                    }
                }
            }
        }
    }
    if p.refs || p.index || p.worktree {
        p.first.get_or_insert(now);
        p.last = Some(now);
    }
    new_dirs
}

fn flush(cfg: &Config, p: Pending, stop: &AtomicBool, on_change: &impl Fn(Change)) {
    let mut worktree = p.worktree;
    let mut paths: Vec<String> = Vec::new();
    if worktree && !p.paths.is_empty() {
        paths = filter_ignored(&cfg.root, p.paths.into_iter().collect());
        // every changed path was ignored: nothing the UI shows has changed,
        // unless paths beyond the sample were dropped (they may not be)
        if paths.is_empty() && !p.overflow {
            worktree = false;
        }
        paths.truncate(SAMPLE);
    }
    if !(p.refs || p.index || worktree) || stop.load(Ordering::SeqCst) {
        return;
    }
    on_change(Change::Batch {
        refs: p.refs,
        index: p.index,
        worktree,
        paths,
    });
}

// ───────────────────────── polling ─────────────────────────

type Stamp = (Option<SystemTime>, u64);

fn stamp(p: &Path) -> Option<Stamp> {
    std::fs::metadata(p)
        .ok()
        .map(|m| (m.modified().ok(), m.len()))
}

/// The files polling looks at, with their current stamps.
fn poll_snapshot(cfg: &Config) -> HashMap<PathBuf, Stamp> {
    let mut files: Vec<PathBuf> = vec![
        cfg.git_dir.join("index"),
        cfg.git_dir.join("HEAD"),
        cfg.common_dir.join("packed-refs"),
        cfg.common_dir.join("config"),
        cfg.common_dir.join("logs/refs/stash"),
        cfg.common_dir.join("shallow"),
    ];
    for marker in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "REBASE_HEAD",
        "rebase-merge",
        "rebase-apply",
    ] {
        files.push(cfg.git_dir.join(marker));
    }
    let mut stack = vec![cfg.common_dir.join("refs")];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(e.path()),
                Ok(_) => files.push(e.path()),
                Err(_) => {}
            }
        }
    }
    files
        .into_iter()
        .filter_map(|f| stamp(&f).map(|s| (f, s)))
        .collect()
}

/// How often polling asks git about the work tree, and how often once a
/// probe turns out slow (huge trees).
const PROBE_EVERY: Duration = Duration::from_secs(3);
const PROBE_SLOW_EVERY: Duration = Duration::from_secs(10);
const PROBE_SLOW: Duration = Duration::from_secs(1);

/// Work-tree fingerprint for polling: every path git reports as changed,
/// keyed to its status record plus the file's stat, so editing a file that
/// is already modified still registers.
fn probe_worktree(root: &Path) -> Option<HashMap<String, u64>> {
    let out = git::run(git::read_cmd(root).args([
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
    ]))
    .ok()?;
    if !out.ok() {
        return None;
    }
    let p = crate::status::parse_porcelain(&out.stdout);
    let mut map: HashMap<String, u64> = HashMap::new();
    for (side, f) in p
        .staged
        .iter()
        .map(|f| (b'S', f))
        .chain(p.unstaged.iter().map(|f| (b'W', f)))
    {
        let st = stamp(&root.join(&f.path));
        let key = format!("{}{:?}{:?}{:?}", side as char, f.kind, f.old_path, st);
        let h = crate::graph::stable_hash(key.as_bytes());
        let e = map.entry(f.path.clone()).or_insert(0);
        *e = e.wrapping_mul(31).wrapping_add(h);
    }
    Some(map)
}

/// Paths whose fingerprint differs, sorted, at most [`SAMPLE`].
fn probe_diff(a: &HashMap<String, u64>, b: &HashMap<String, u64>) -> Vec<String> {
    let mut paths: Vec<String> = a
        .iter()
        .filter(|(k, v)| b.get(*k) != Some(v))
        .map(|(k, _)| k.clone())
        .chain(b.keys().filter(|k| !a.contains_key(*k)).cloned())
        .collect();
    paths.sort();
    paths.truncate(SAMPLE);
    paths
}

/// Polls until stopped. `notice` (why the watcher gave up) is announced as
/// `Degraded` only once the baseline is taken, so a change made right after
/// the notice is always seen as a change, never folded into the baseline.
fn poll_loop(
    cfg: Config,
    stop: Arc<AtomicBool>,
    polling: Arc<AtomicBool>,
    on_change: impl Fn(Change),
    notice: Option<String>,
) {
    polling.store(true, Ordering::SeqCst);
    let mut prev = poll_snapshot(&cfg);
    let probe = |root: &Path| {
        let t = Instant::now();
        let r = probe_worktree(root);
        let every = if t.elapsed() > PROBE_SLOW {
            PROBE_SLOW_EVERY
        } else {
            PROBE_EVERY
        };
        (r, every)
    };
    let (mut tree, mut probe_every) = if cfg.bare {
        (None, PROBE_EVERY)
    } else {
        probe(&cfg.root)
    };
    if let Some(reason) = notice {
        on_change(Change::Degraded(reason));
    }
    let mut next_probe = Instant::now() + probe_every;
    loop {
        let until = Instant::now() + POLL_EVERY;
        while Instant::now() < until {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let cur = poll_snapshot(&cfg);
        let mut p = Pending::default();
        let changed = cur
            .iter()
            .filter(|(k, v)| prev.get(*k) != Some(v))
            .map(|(k, _)| k)
            .chain(prev.keys().filter(|k| !cur.contains_key(*k)));
        for path in changed {
            match locate(&cfg, path) {
                Where::Git(GitKind::Index) => p.index = true,
                Where::Git(GitKind::Refs) => p.refs = true,
                _ => {}
            }
        }
        prev = cur;

        let mut paths = Vec::new();
        if !cfg.bare && Instant::now() >= next_probe {
            let (now, every) = probe(&cfg.root);
            probe_every = every;
            next_probe = Instant::now() + probe_every;
            if let (Some(before), Some(after)) = (&tree, &now) {
                paths = probe_diff(before, after);
            }
            if now.is_some() {
                tree = now;
            }
        }
        let worktree = !paths.is_empty();
        if p.refs || p.index || worktree {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            on_change(Change::Batch {
                refs: p.refs,
                index: p.index,
                worktree,
                paths,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::mpsc;

    fn cfg_for(root: &Path) -> Config {
        Config {
            root: root.to_path_buf(),
            git_dir: root.join(".git"),
            common_dir: root.join(".git"),
            bare: false,
            max_watches: None,
        }
    }

    #[test]
    fn classifies_git_paths() {
        assert_eq!(classify_git("shallow"), GitKind::Refs);
        assert_eq!(classify_git("index"), GitKind::Index);
        assert_eq!(classify_git("index.lock"), GitKind::Ignore);
        assert_eq!(classify_git("HEAD"), GitKind::Refs);
        assert_eq!(classify_git("refs/heads/feature/x"), GitKind::Refs);
        assert_eq!(classify_git("refs/heads/main.lock"), GitKind::Ignore);
        assert_eq!(classify_git("packed-refs"), GitKind::Refs);
        assert_eq!(classify_git("logs/refs/stash"), GitKind::Refs);
        assert_eq!(classify_git("logs/HEAD"), GitKind::Ignore);
        assert_eq!(classify_git("objects/ab/cdef"), GitKind::Ignore);
        assert_eq!(classify_git("objects/pack/tmp_pack_x"), GitKind::Ignore);
        assert_eq!(classify_git("MERGE_HEAD"), GitKind::Index);
        assert_eq!(classify_git("rebase-merge/done"), GitKind::Index);
        assert_eq!(classify_git("FETCH_HEAD"), GitKind::Ignore);
        assert_eq!(classify_git("COMMIT_EDITMSG"), GitKind::Ignore);
    }

    #[test]
    fn locates_paths() {
        let root = PathBuf::from(if cfg!(windows) { r"C:\r" } else { "/r" });
        let cfg = cfg_for(&root);
        assert_eq!(
            locate(&cfg, &root.join(".git").join("index")),
            Where::Git(GitKind::Index)
        );
        assert_eq!(
            locate(&cfg, &root.join("src").join("a b.rs")),
            Where::WorkTree("src/a b.rs".into())
        );
        assert_eq!(
            locate(&cfg, &root.join("sub").join(".git").join("HEAD")),
            Where::Outside
        );
        assert_eq!(locate(&cfg, &root), Where::Outside);
        let mut linked = cfg.clone();
        linked.git_dir = root.join(".git").join("worktrees").join("w");
        assert_eq!(
            locate(
                &linked,
                &root.join(".git").join("refs").join("heads").join("x")
            ),
            Where::Git(GitKind::Refs)
        );
        assert_eq!(
            locate(&linked, &linked.git_dir.join("index")),
            Where::Git(GitKind::Index)
        );
        // the main worktree's index and HEAD are not ours
        assert_eq!(
            locate(&linked, &root.join(".git").join("index")),
            Where::Git(GitKind::Ignore)
        );
        assert_eq!(
            locate(&linked, &root.join(".git").join("HEAD")),
            Where::Git(GitKind::Ignore)
        );
        assert_eq!(
            locate(&linked, &root.join(".git").join("shallow")),
            Where::Git(GitKind::Refs)
        );
    }

    #[test]
    fn flood_of_ignored_paths_does_not_hide_an_overflowed_batch() {
        let dir = init_repo();
        let cfg = real_cfg(&dir);
        let got = std::sync::Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        let mut p = Pending {
            worktree: true,
            paths: ["x.o".to_string()].into_iter().collect(),
            ..Default::default()
        };
        flush(&cfg, std::mem::take(&mut p), &stop, &|c| {
            got.lock().unwrap().push(c)
        });
        assert!(
            got.lock().unwrap().is_empty(),
            "only ignored paths: no event"
        );
        let p = Pending {
            worktree: true,
            overflow: true,
            paths: ["x.o".to_string()].into_iter().collect(),
            ..Default::default()
        };
        flush(&cfg, p, &stop, &|c| got.lock().unwrap().push(c));
        let got = got.into_inner().unwrap();
        assert_eq!(
            got,
            vec![Change::Batch {
                refs: false,
                index: false,
                worktree: true,
                paths: vec![]
            }]
        );
    }

    struct Fake {
        added: Vec<PathBuf>,
        fail_after: usize,
    }

    impl AddWatch for Fake {
        fn add(&mut self, dir: &Path) -> Result<(), AddError> {
            if self.added.len() >= self.fail_after {
                return Err(AddError::Fatal("ENOSPC".into()));
            }
            self.added.push(dir.to_path_buf());
            Ok(())
        }
    }

    #[test]
    fn add_tree_skips_and_reports_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for d in [
            "a/b",
            "node_modules/x",
            ".git/objects/aa",
            "nested/.git",
            "c",
        ] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let ignored: HashSet<PathBuf> = [root.join("node_modules")].into_iter().collect();
        let cfg = cfg_for(root);
        let skip = worktree_skip(&cfg, &ignored);
        let mut f = Fake {
            added: vec![],
            fail_after: usize::MAX,
        };
        let n = add_tree(&mut f, root, &skip).unwrap();
        let mut got: Vec<String> = f
            .added
            .iter()
            .map(|p| rel_str(p.strip_prefix(root).unwrap()))
            .collect();
        got.sort();
        assert_eq!(got, vec!["", "a", "a/b", "c"]);
        assert_eq!(n, 4);

        let mut f = Fake {
            added: vec![],
            fail_after: 2,
        };
        assert_eq!(add_tree(&mut f, root, &skip).unwrap_err(), "ENOSPC");
    }

    fn git(root: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .current_dir(root)
            .args([
                "-c",
                "user.name=T",
                "-c",
                "user.email=t@example.com",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-q", "-b", "main"]);
        std::fs::write(dir.path().join(".gitignore"), "build/\n*.o\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "a\n").unwrap();
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-q", "-m", "init"]);
        dir
    }

    fn real_cfg(dir: &tempfile::TempDir) -> Config {
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let root = crate::repo::discover(&root).unwrap().1.root;
        cfg_for(&root)
    }

    /// Waits for a batch matching `pred`, ignoring others.
    fn expect(rx: &mpsc::Receiver<Change>, what: &str, pred: impl Fn(&Change) -> bool) -> Change {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if let Ok(c) = rx.recv_timeout(Duration::from_millis(100)) {
                if pred(&c) {
                    return c;
                }
            }
        }
        panic!("timed out waiting for {what}");
    }

    #[test]
    fn reports_worktree_index_and_refs_changes() {
        let dir = init_repo();
        let cfg = real_cfg(&dir);
        let root = cfg.root.clone();
        let (tx, rx) = mpsc::channel();
        let w = start(cfg, move |c| {
            let _ = tx.send(c);
        });
        assert_eq!(w.mode(), "inotify");
        std::thread::sleep(Duration::from_millis(200));

        std::fs::write(root.join("a.txt"), "changed\n").unwrap();
        let c = expect(&rx, "worktree change", |c| {
            matches!(c, Change::Batch { worktree: true, .. })
        });
        let Change::Batch { paths, .. } = c else {
            unreachable!()
        };
        assert_eq!(paths, vec!["a.txt".to_string()]);

        // ignored files are not reported
        std::fs::write(root.join("x.o"), "obj").unwrap();
        std::fs::write(root.join("b.txt"), "b\n").unwrap();
        let c = expect(
            &rx,
            "b.txt",
            |c| matches!(c, Change::Batch { paths, .. } if paths.contains(&"b.txt".to_string())),
        );
        let Change::Batch { paths, .. } = c else {
            unreachable!()
        };
        assert!(!paths.contains(&"x.o".to_string()), "{paths:?}");

        // a directory created later is watched too
        std::fs::create_dir(root.join("newdir")).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(root.join("newdir").join("f.txt"), "f\n").unwrap();
        expect(
            &rx,
            "file in new dir",
            |c| matches!(c, Change::Batch { paths, .. } if paths.contains(&"newdir/f.txt".to_string())),
        );

        git(&root, &["add", "a.txt"]);
        expect(&rx, "index change", |c| {
            matches!(c, Change::Batch { index: true, .. })
        });
        git(&root, &["commit", "-q", "-m", "second"]);
        expect(&rx, "refs change", |c| {
            matches!(c, Change::Batch { refs: true, .. })
        });
        drop(w);
    }

    /// A watch must not keep folders from being renamed or deleted, as an
    /// open handle on their subfolders does on Windows.
    #[test]
    fn watched_folders_can_be_renamed() {
        let dir = init_repo();
        let cfg = real_cfg(&dir);
        let root = cfg.root.clone();
        std::fs::create_dir_all(root.join("src/deep/er")).unwrap();
        std::fs::write(root.join("src/deep/er/f.txt"), "f\n").unwrap();
        let (tx, rx) = mpsc::channel();
        let w = start(cfg, move |c| {
            let _ = tx.send(c);
        });
        std::thread::sleep(Duration::from_millis(200));
        std::fs::rename(root.join("src"), root.join("moved")).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        std::fs::write(root.join("moved/deep/er/f.txt"), "changed\n").unwrap();
        expect(
            &rx,
            "file in the renamed folder",
            |c| matches!(c, Change::Batch { paths, .. } if paths.contains(&"moved/deep/er/f.txt".to_string())),
        );
        std::fs::remove_dir_all(root.join("moved")).unwrap();
        assert!(!root.join("moved").exists());
        drop(w);
    }

    #[test]
    fn ignored_and_nested_folders_stay_silent() {
        let dir = init_repo();
        let cfg = real_cfg(&dir);
        let root = cfg.root.clone();
        std::fs::create_dir_all(root.join("build/old")).unwrap();
        std::fs::create_dir_all(root.join("nested/sub")).unwrap();
        git(&root.join("nested"), &["init", "-q"]);
        let (tx, rx) = mpsc::channel();
        let w = start(cfg, move |c| {
            let _ = tx.send(c);
        });
        std::thread::sleep(Duration::from_millis(500));
        while rx.try_recv().is_ok() {}
        std::fs::write(root.join("build/old/x.txt"), "x\n").unwrap();
        std::fs::write(root.join("nested/sub/y.txt"), "y\n").unwrap();
        std::thread::sleep(Duration::from_millis(600));
        let got: Vec<Change> = rx.try_iter().collect();
        assert!(got.is_empty(), "{got:?}");
        drop(w);
    }

    #[test]
    fn skipped_paths_and_bursts() {
        let dir = init_repo();
        let cfg = real_cfg(&dir);
        let root = cfg.root.clone();
        std::fs::create_dir_all(root.join("lib/src")).unwrap();
        let mut s = Skipped {
            ignored: [root.join("target")].into(),
            ..Skipped::default()
        };
        assert!(s.contains(&cfg, &root.join("target")));
        assert!(s.contains(&cfg, &root.join("target/debug/a.o")));
        assert!(!s.contains(&cfg, &root.join("targets/a.o")));
        assert!(!s.contains(&cfg, &root.join(".git/refs/heads/x")));
        assert!(!s.contains(&cfg, &root.join("lib/src/a.c")));
        // lib becomes a repository of its own
        std::fs::create_dir_all(root.join("lib/.git")).unwrap();
        s.contains(&cfg, &root.join("lib/.git"));
        assert!(s.contains(&cfg, &root.join("lib/src/a.c")));
        assert!(!s.contains(&cfg, &root.join("lib")));

        let mut b = Burst::default();
        let (t, p) = (Instant::now(), Path::new("src/main.rs"));
        assert!((0..50).all(|_| !b.add(p, t)));
        assert!((0..500).any(|_| b.add(p, t)));
        assert!(!b.add(p, t + BURST * 2), "a new burst starts at zero");
    }

    #[test]
    fn falls_back_to_polling_when_out_of_watches() {
        let dir = init_repo();
        let mut cfg = real_cfg(&dir);
        cfg.max_watches = Some(0);
        let root = cfg.root.clone();
        let (tx, rx) = mpsc::channel();
        let w = start(cfg, move |c| {
            let _ = tx.send(c);
        });
        assert_eq!(w.mode(), "poll");
        // the ready point: Degraded is sent only after polling took its
        // baseline, so every change below is seen as a change
        let c = expect(&rx, "degraded", |c| matches!(c, Change::Degraded(_)));
        assert!(matches!(c, Change::Degraded(r) if r.contains("limit")));

        std::fs::write(root.join("a.txt"), "changed\n").unwrap();
        git(&root, &["add", "a.txt"]);
        expect(&rx, "polled index change", |c| {
            matches!(c, Change::Batch { index: true, .. })
        });
        git(&root, &["branch", "side"]);
        expect(&rx, "polled refs change", |c| {
            matches!(c, Change::Batch { refs: true, .. })
        });

        // work-tree edits are found by the periodic probe, including a second
        // edit to a file that is already modified, and new untracked files
        let has = |c: &Change, p: &str| matches!(c, Change::Batch { worktree: true, paths, .. } if paths.iter().any(|x| x == p));
        std::fs::write(root.join("a.txt"), "edited again\n").unwrap();
        expect(&rx, "probe sees a.txt", |c| has(c, "a.txt"));
        std::fs::write(root.join("a.txt"), "and once more, longer\n").unwrap();
        expect(&rx, "probe sees the second edit", |c| has(c, "a.txt"));
        std::fs::write(root.join("fresh.txt"), "new\n").unwrap();
        std::fs::write(root.join("ignored.o"), "obj\n").unwrap();
        let c = expect(&rx, "probe sees fresh.txt", |c| has(c, "fresh.txt"));
        assert!(
            !matches!(c, Change::Batch { paths, .. } if paths.iter().any(|p| p == "ignored.o"))
        );
        drop(w);
    }
}
