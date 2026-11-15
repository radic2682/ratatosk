//! Request dispatch and the open-repository state.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use crossbeam_channel::Sender;
use strata_protocol::{
    ErrorCode, Event, RepoInfo, Request, Response, RpcError, RpcResult, ServerMsg,
};

use crate::diff::{self, check_rel_path};
use crate::git::{self, Output, Procs};
use crate::repo::{self, Graph, Location, RefSnapshot, Store};
use crate::watch::{self, Change, Watch};
use crate::{fsops, log, status};

pub struct Server {
    out: Sender<ServerMsg>,
    pub procs: Procs,
    repo: RwLock<Option<Arc<OpenRepo>>>,
    /// Serializes OpenRepo so two quick opens cannot interleave.
    opening: Mutex<()>,
}

pub struct OpenRepo {
    pub loc: Location,
    out: Sender<ServerMsg>,
    /// The commit store doubles as the rebuild lock.
    store: Mutex<Store>,
    graph: RwLock<Arc<Graph>>,
    watch: Mutex<Option<Watch>>,
    closed: AtomicBool,
}

impl OpenRepo {
    fn graph(&self) -> Arc<Graph> {
        self.graph.read().unwrap().clone()
    }

    fn send(&self, event: Event) {
        if !self.closed.load(Ordering::SeqCst) {
            let _ = self.out.send(ServerMsg::Event { event });
        }
    }

    /// Rebuilds the graph if refs moved since the last build; announces it
    /// with `RefsChanged`. Safe to call from several threads.
    pub fn refresh(&self) -> Result<bool, RpcError> {
        let mut store = self.store.lock().unwrap();
        let gix_repo = repo::open_gix(&self.loc.root)?;
        let snap = RefSnapshot::read(&gix_repo)?;
        let current = self.graph();
        if snap == current.snapshot {
            return Ok(false);
        }
        // Commits orphaned by rewrites pile up in the store; start over when
        // they clearly outnumber the live graph.
        if store.len() > current.rows.len() * 2 + 50_000 {
            *store = Store::default();
        }
        let g = repo::build_graph(&mut store, &gix_repo, &snap);
        let total = g.total();
        *self.graph.write().unwrap() = Arc::new(g);
        drop(store);
        self.send(Event::RefsChanged { total });
        Ok(true)
    }

    fn need_worktree(&self) -> Result<&Path, RpcError> {
        if self.loc.bare {
            return Err(bad("this is a bare repository; it has no work tree"));
        }
        Ok(&self.loc.root)
    }

    fn info(&self) -> RepoInfo {
        let g = self.graph();
        let snap = &g.snapshot;
        let name = self
            .loc
            .root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| fsops::display(&self.loc.root));
        let file_count = repo::open_gix(&self.loc.root)
            .map(|r| repo::file_count(&r))
            .unwrap_or(0);
        RepoInfo {
            root: fsops::display(&self.loc.root),
            name,
            head_branch: snap
                .head_ref
                .as_deref()
                .map(|r| r.strip_prefix("refs/heads/").unwrap_or(r).to_string()),
            head_sha: snap.head_id.map(|id| id.to_string()),
            commit_count: g.total(),
            file_count,
            watch_mode: self
                .watch
                .lock()
                .unwrap()
                .as_ref()
                .map(|w| w.mode())
                .unwrap_or("poll")
                .to_string(),
        }
    }
}

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// Rejects names git would read as options or that cannot be ref names.
fn check_ref_arg(what: &str, s: &str) -> Result<(), RpcError> {
    if s.is_empty() || s.starts_with('-') || s.chars().any(|c| c.is_control() || c == ' ') {
        return Err(bad(format!("invalid {what}: {s:?}")));
    }
    Ok(())
}

fn check_paths(paths: &[String]) -> Result<(), RpcError> {
    if paths.is_empty() {
        return Err(bad("no paths given"));
    }
    paths.iter().try_for_each(|p| check_rel_path(p))
}

/// Last meaningful line of git's output, for the `Done` summary.
fn summary(out: &Output) -> Option<String> {
    let pick = |b: &[u8]| {
        String::from_utf8_lossy(b)
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .map(str::to_string)
    };
    pick(&out.stdout).or_else(|| pick(&out.stderr))
}

/// A failed merge-like command: `Conflict` when git stopped on conflicts.
fn merge_failure(what: &str, out: &Output) -> RpcError {
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stdout.contains("CONFLICT")
        || stderr.contains("CONFLICT")
        || stdout.contains("Automatic merge failed")
    {
        let detail = format!("{}\n{}", stdout.trim(), stderr.trim());
        return RpcError {
            code: ErrorCode::Conflict,
            message: format!("git {what} stopped on conflicts\n{}", detail.trim()),
        };
    }
    git::git_failed(what, out)
}

impl Server {
    pub fn new(out: Sender<ServerMsg>) -> Arc<Server> {
        Arc::new(Server {
            out,
            procs: Procs::default(),
            repo: RwLock::new(None),
            opening: Mutex::new(()),
        })
    }

    pub fn respond(&self, id: u64, result: Result<Response, RpcError>) {
        let result = match result {
            Ok(value) => RpcResult::Ok { value },
            Err(error) => RpcResult::Err { error },
        };
        let _ = self.out.send(ServerMsg::Response { id, result });
    }

    fn repo(&self) -> Result<Arc<OpenRepo>, RpcError> {
        self.repo.read().unwrap().clone().ok_or_else(|| RpcError {
            code: ErrorCode::NoRepo,
            message: "no repository is open".into(),
        })
    }

    pub fn handle(&self, id: u64, req: Request) -> Result<Response, RpcError> {
        use Request as R;
        match req {
            R::Ping => Ok(Response::Pong),
            R::Home => {
                let (home, suggestions) = fsops::home()?;
                Ok(Response::Home { home, suggestions })
            }
            R::ListDir { path } => {
                let (path, entries) = fsops::list_dir(&path)?;
                Ok(Response::Dir { path, entries })
            }
            R::OpenRepo { path } => self.open_repo(&path).map(|info| Response::Repo { info }),
            R::Refs => Ok(Response::Refs {
                refs: self.repo()?.graph().refs.clone(),
            }),
            R::Log { offset, limit } => {
                let g = self.repo()?.graph();
                Ok(Response::Log {
                    total: g.total(),
                    offset,
                    rows: g.page(offset, limit.min(10_000)),
                })
            }
            R::FindCommit { sha } => Ok(Response::Found {
                row: self.repo()?.graph().find(&sha),
            }),
            R::Search { query, limit } => Ok(Response::SearchHits {
                rows: self.repo()?.graph().search(&query, limit.clamp(1, 10_000)),
            }),
            R::CommitDetail { sha } => {
                let r = self.repo()?;
                Ok(Response::CommitDetail {
                    detail: repo::commit_detail(&r.loc.root, &r.loc.root, &sha)?,
                })
            }
            R::Status => {
                let r = self.repo()?;
                Ok(Response::Status {
                    status: status::status(r.need_worktree()?, &r.loc.git_dir)?,
                })
            }
            R::Diff { target, path } => {
                let r = self.repo()?;
                let root = match target {
                    strata_protocol::DiffTarget::Commit { .. } => r.loc.root.as_path(),
                    _ => r.need_worktree()?,
                };
                Ok(Response::Diff {
                    diff: diff::file_diff(root, &target, &path)?,
                })
            }
            req => self.mutate(id, req),
        }
    }

    fn open_repo(&self, path: &str) -> Result<RepoInfo, RpcError> {
        let _one_at_a_time = self.opening.lock().unwrap();
        let path = fsops::expand(path)?;
        let (gix_repo, loc) = repo::discover(&path)?;
        let cfg = watch::Config {
            root: loc.root.clone(),
            git_dir: loc.git_dir.clone(),
            common_dir: loc.common_dir.clone(),
            bare: loc.bare,
            max_watches: std::env::var("STRATA_MAX_WATCHES")
                .ok()
                .and_then(|v| v.parse().ok()),
        };
        // Watches are set up while the graph loads.
        let pending: Arc<Mutex<Vec<Change>>> = Arc::default();
        let target: Arc<Mutex<Option<std::sync::Weak<OpenRepo>>>> = Arc::default();
        let watch_thread = {
            let pending = pending.clone();
            let target = target.clone();
            std::thread::spawn(move || {
                watch::start(cfg, move |c| {
                    let t = target.lock().unwrap().clone();
                    match t.and_then(|w| w.upgrade()) {
                        Some(r) => on_change(&r, c),
                        // the graph is still loading; replay once it is ready
                        None => pending.lock().unwrap().push(c),
                    }
                })
            })
        };
        let snap = RefSnapshot::read(&gix_repo)?;
        let mut store = Store::default();
        let g = repo::build_graph(&mut store, &gix_repo, &snap);
        let w = watch_thread
            .join()
            .map_err(|_| git::internal("watcher setup panicked"))?;
        let open = Arc::new(OpenRepo {
            loc,
            out: self.out.clone(),
            store: Mutex::new(store),
            graph: RwLock::new(Arc::new(g)),
            watch: Mutex::new(Some(w)),
            closed: AtomicBool::new(false),
        });
        if let Some(old) = self.repo.write().unwrap().replace(open.clone()) {
            old.closed.store(true, Ordering::SeqCst);
            old.watch.lock().unwrap().take();
        }
        let info = open.info();
        {
            let mut t = target.lock().unwrap();
            *t = Some(Arc::downgrade(&open));
        }
        for c in pending.lock().unwrap().drain(..) {
            on_change(&open, c);
        }
        Ok(info)
    }

    fn mutate(&self, id: u64, req: Request) -> Result<Response, RpcError> {
        let r = self.repo()?;
        let root = r.need_worktree()?.to_path_buf();
        let result = self.run_mutation(id, &r, &root, req);
        // Refs may have moved even when the command failed (a pull that
        // fetched and then hit a conflict); the graph should show that.
        if let Err(e) = r.refresh() {
            log!("refresh after mutation failed: {}", e.message);
        }
        result.map(|summary| Response::Done { summary })
    }

    fn stream(&self, id: u64, c: &mut std::process::Command) -> Result<Output, RpcError> {
        let out = self.out.clone();
        git::run_streaming(c, id, &self.procs, |line| {
            let _ = out.send(ServerMsg::Progress { id, line });
        })
    }

    fn run_mutation(
        &self,
        id: u64,
        r: &OpenRepo,
        root: &Path,
        req: Request,
    ) -> Result<Option<String>, RpcError> {
        use Request as R;
        match req {
            R::Stage { paths } => {
                check_paths(&paths)?;
                git::run_ok(
                    git::cmd(root)
                        .args(["add", "-A", "--"])
                        .args(git::lits(&paths)),
                    "add",
                )?;
                Ok(None)
            }
            R::Unstage { paths } => {
                check_paths(&paths)?;
                if diff::has_head(root) {
                    let out = git::run(
                        git::cmd(root)
                            .args(["reset", "-q", "HEAD", "--"])
                            .args(git::lits(&paths)),
                    )?;
                    // exit 1 only means "there are still unstaged changes"
                    if !out.ok() && out.status.code() != Some(1) {
                        return Err(git::git_failed("reset", &out));
                    }
                } else {
                    git::run_ok(
                        git::cmd(root)
                            .args(["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--"])
                            .args(git::lits(&paths)),
                        "rm",
                    )?;
                }
                Ok(None)
            }
            R::StageHunk {
                path,
                hunk,
                reverse,
            } => {
                diff::stage_hunk(root, &path, hunk, reverse)?;
                Ok(None)
            }
            R::Discard { paths } => {
                check_paths(&paths)?;
                let mut tracked = Vec::new();
                for p in &paths {
                    if diff::is_tracked(root, p)? {
                        tracked.push(p.clone());
                    }
                }
                if !tracked.is_empty() {
                    git::run_ok(
                        git::cmd(root)
                            .args(["checkout", "-q", "--"])
                            .args(git::lits(&tracked)),
                        "checkout",
                    )?;
                }
                // removes only untracked files, so it is safe on tracked paths too
                git::run_ok(
                    git::cmd(root)
                        .args(["clean", "-f", "-d", "-q", "--"])
                        .args(git::lits(&paths)),
                    "clean",
                )?;
                Ok(None)
            }
            R::Commit { message, amend } => {
                let mut c = git::cmd(root);
                c.arg("commit");
                if amend {
                    c.arg("--amend");
                }
                let out = if message.trim().is_empty() {
                    if !amend {
                        return Err(bad("commit message is empty"));
                    }
                    git::run(c.arg("--no-edit"))?
                } else {
                    git::run_with_input(c.args(["-F", "-"]), Some(message.as_bytes()))?
                };
                let out = out.into_result("commit")?;
                Ok(String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .map(|l| l.trim().to_string()))
            }
            R::Checkout { branch } => {
                check_ref_arg("branch", &branch)?;
                let g = r.graph();
                let has = |full: &str| g.snapshot.refs.iter().any(|e| e.full == full);
                let mut c = git::cmd(root);
                if has(&format!("refs/heads/{branch}")) {
                    c.args(["checkout", "-q", &branch, "--"]);
                } else if has(&format!("refs/remotes/{branch}")) {
                    // check out a remote branch as a local tracking branch
                    let remote = g
                        .refs
                        .remotes
                        .iter()
                        .filter(|rm| branch.starts_with(&format!("{}/", rm.name)))
                        .max_by_key(|rm| rm.name.len())
                        .map(|rm| rm.name.clone())
                        .unwrap_or_else(|| {
                            branch.split('/').next().unwrap_or_default().to_string()
                        });
                    let local = &branch[remote.len() + 1..];
                    if has(&format!("refs/heads/{local}")) {
                        c.args(["checkout", "-q", local, "--"]);
                    } else {
                        c.args(["checkout", "-q", "-b", local, "--track", &branch]);
                    }
                } else {
                    // tag or commit: detached HEAD
                    c.args(["checkout", "-q", &branch, "--"]);
                }
                let out = git::run(&mut c)?;
                if !out.ok() {
                    return Err(git::git_failed("checkout", &out));
                }
                Ok(summary(&out))
            }
            R::CreateBranch {
                name,
                start,
                checkout,
            } => {
                check_ref_arg("branch name", &name)?;
                if let Some(s) = &start {
                    check_ref_arg("start point", s)?;
                }
                let mut c = git::cmd(root);
                if checkout {
                    c.args(["checkout", "-q", "-b", &name]);
                } else {
                    c.args(["branch", &name]);
                }
                if let Some(s) = &start {
                    c.arg(s);
                }
                git::run_ok(&mut c, "branch")?;
                Ok(None)
            }
            R::DeleteBranch { name, force } => {
                check_ref_arg("branch name", &name)?;
                let out = git::run_ok(
                    git::cmd(root).args(["branch", if force { "-D" } else { "-d" }, &name]),
                    "branch",
                )?;
                Ok(summary(&out))
            }
            R::RenameBranch { from, to } => {
                check_ref_arg("branch name", &from)?;
                check_ref_arg("branch name", &to)?;
                git::run_ok(git::cmd(root).args(["branch", "-m", &from, &to]), "branch")?;
                Ok(None)
            }
            R::Merge { branch } => {
                check_ref_arg("branch", &branch)?;
                let out = self.stream(
                    id,
                    git::cmd(root).args(["merge", "--progress", "--no-edit", &branch]),
                )?;
                if !out.ok() {
                    return Err(merge_failure("merge", &out));
                }
                Ok(summary(&out))
            }
            R::Fetch { remote } => {
                let mut c = git::cmd(root);
                c.args(["fetch", "--progress"]);
                match &remote {
                    Some(rm) => {
                        check_ref_arg("remote", rm)?;
                        c.arg(rm)
                    }
                    None => c.arg("--all"),
                };
                let out = self.stream(id, &mut c)?.into_result("fetch")?;
                Ok(summary(&out))
            }
            R::Pull => {
                let out =
                    self.stream(id, git::cmd(root).args(["pull", "--progress", "--no-edit"]))?;
                if !out.ok() {
                    return Err(merge_failure("pull", &out));
                }
                Ok(summary(&out))
            }
            R::Push {
                force,
                set_upstream,
            } => {
                let mut c = git::cmd(root);
                c.args(["push", "--progress"]);
                if force {
                    // never clobber commits we have not seen
                    c.arg("--force-with-lease");
                }
                if set_upstream {
                    let g = r.graph();
                    let branch = g
                        .snapshot
                        .head_ref
                        .as_deref()
                        .and_then(|h| h.strip_prefix("refs/heads/"))
                        .ok_or_else(|| bad("HEAD is detached; check out a branch to push it"))?
                        .to_string();
                    let remote = push_remote(root, &branch, &g)?;
                    c.args(["-u", &remote, &branch]);
                }
                let out = self.stream(id, &mut c)?.into_result("push")?;
                Ok(summary(&out))
            }
            R::StashSave {
                message,
                include_untracked,
            } => {
                let mut c = git::cmd(root);
                c.args(["stash", "push"]);
                if include_untracked {
                    c.arg("--include-untracked");
                }
                if let Some(m) = message.as_deref().filter(|m| !m.trim().is_empty()) {
                    c.args(["-m", m]);
                }
                let out = git::run_ok(&mut c, "stash")?;
                Ok(summary(&out))
            }
            R::StashApply { index } => stash_op(root, "apply", index, r),
            R::StashPop { index } => stash_op(root, "pop", index, r),
            R::StashDrop { index } => stash_op(root, "drop", index, r),
            R::Ping
            | R::Home
            | R::ListDir { .. }
            | R::OpenRepo { .. }
            | R::Refs
            | R::Log { .. }
            | R::FindCommit { .. }
            | R::Search { .. }
            | R::CommitDetail { .. }
            | R::Status
            | R::Diff { .. } => {
                unreachable!("read requests are handled in Server::handle")
            }
        }
    }
}

/// Where `push -u` should go: the configured push remote, else the branch's
/// remote, else `origin`, else the only remote.
fn push_remote(root: &Path, branch: &str, g: &Graph) -> Result<String, RpcError> {
    let get = |key: &str| -> Option<String> {
        let out = git::run(git::read_cmd(root).args(["config", "--get", key])).ok()?;
        out.ok()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
    };
    if let Some(r) = get(&format!("branch.{branch}.pushRemote"))
        .or_else(|| get("remote.pushDefault"))
        .or_else(|| get(&format!("branch.{branch}.remote")))
    {
        if r != "." {
            return Ok(r);
        }
    }
    let names: Vec<&str> = g.refs.remotes.iter().map(|r| r.name.as_str()).collect();
    if names.contains(&"origin") {
        return Ok("origin".into());
    }
    match names.as_slice() {
        [only] => Ok(only.to_string()),
        [] => Err(bad("this repository has no remote to push to")),
        _ => Err(bad("several remotes are configured and none is set for this branch; push from a terminal once with -u")),
    }
}

fn stash_op(root: &Path, verb: &str, index: u32, r: &OpenRepo) -> Result<Option<String>, RpcError> {
    if !r.graph().snapshot.stashes.iter().any(|s| s.index == index) {
        return Err(RpcError {
            code: ErrorCode::NotFound,
            message: format!("no stash@{{{index}}}"),
        });
    }
    let out = git::run(git::cmd(root).args(["stash", verb, &format!("stash@{{{index}}}")]))?;
    if !out.ok() {
        return Err(if verb == "drop" {
            git::git_failed("stash drop", &out)
        } else {
            merge_failure("stash", &out)
        });
    }
    Ok(summary(&out))
}

/// Routes watcher output to events (and graph rebuilds).
fn on_change(r: &OpenRepo, c: Change) {
    match c {
        Change::Degraded(reason) => r.send(Event::WatchDegraded { reason }),
        Change::Batch {
            refs,
            index,
            worktree,
            paths,
        } => {
            if refs {
                if let Err(e) = r.refresh() {
                    log!("graph rebuild failed: {}", e.message);
                }
            }
            if index {
                r.send(Event::IndexChanged);
            }
            if worktree {
                r.send(Event::WorkTreeChanged { paths });
            }
        }
    }
}
