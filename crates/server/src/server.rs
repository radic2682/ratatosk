//! Request dispatch and the open-repository state.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use crossbeam_channel::Sender;
use ratatosk_protocol::{
    check_fetch_refspec, ChangeKind, ErrorCode, Event, FileChange, LfsBlob, PullMode, RepoInfo,
    Request, Response, RpcError, RpcResult, ServerMsg,
};

use crate::bisect;
use crate::code_search;
use crate::diff::{self, check_rel_path, check_rev};
use crate::git::{self, Output, Procs};
use crate::ops::{self, conflict_or_failure, summary};
use crate::patch;
use crate::reflog;
use crate::repo::{self, Graph, GraphFilter, Location, RefSnapshot};
use crate::store::ReadAhead;
use crate::watch::{self, Change, Watch};
use crate::{
    flow, fsops, inspect, lfs, log, rebase_i, rebase_merges, sign, status, submodule, undo,
    worktree, write_file,
};

/// A commit runs hooks and maybe a signing program; one that waits for input
/// nobody can give must not hold the repository forever.
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);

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
    /// Held while the graph is rebuilt, so rebuilds run one at a time.
    rebuild: Mutex<()>,
    graph: RwLock<Arc<Graph>>,
    filter: Mutex<GraphFilter>,
    /// Held for every mutating request, so two writes never race for
    /// `index.lock` (or interleave a diff with the apply that uses it).
    writing: Mutex<()>,
    /// Undo/redo history of operations made through Ratatosk.
    undo: Mutex<undo::Journal>,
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

    /// Rebuilds the graph if refs (or the filter) changed since the last
    /// build, or always when `force`; announces it with `RefsChanged`.
    pub fn refresh(&self, force: bool) -> Result<bool, RpcError> {
        let _rebuild = self.rebuild.lock().unwrap();
        let gix_repo = repo::open_gix(&self.loc.root)?;
        let current = self.graph();
        let snap = RefSnapshot::read(&gix_repo, &|id| current.store.is_commit(id))?;
        let filter = self.filter.lock().unwrap().clone();
        if !force && snap == current.snapshot && filter == current.filter {
            return Ok(false);
        }
        // Commits orphaned by rewrites pile up in the store; start over when
        // they clearly outnumber the live graph. A changed shallow boundary
        // also invalidates commits remembered as missing.
        let base = (current.store.len() <= current.total() as usize * 2 + 50_000
            && snap.shallow_stamp == current.snapshot.shallow_stamp)
            .then(|| current.store.clone());
        drop(current);
        let ahead = match base {
            Some(_) => ReadAhead::default(),
            None => ReadAhead::load(&gix_repo),
        };
        let g = repo::build_graph(base, ahead, &gix_repo, &snap, &filter);
        let total = g.total();
        *self.graph.write().unwrap() = Arc::new(g);
        // sent under the lock so concurrent rebuilds announce in order
        self.send(Event::RefsChanged { total });
        Ok(true)
    }

    fn need_worktree(&self) -> Result<&Path, RpcError> {
        if self.loc.bare {
            return Err(bad("this is a bare repository; it has no work tree"));
        }
        Ok(&self.loc.root)
    }

    fn head_branch(&self) -> Option<String> {
        self.graph()
            .snapshot
            .head_ref
            .as_deref()
            .and_then(|h| h.strip_prefix("refs/heads/"))
            .map(str::to_string)
    }

    /// Sets `lfs` on files stored as Git LFS pointers.
    fn mark_lfs<'a>(&self, files: impl IntoIterator<Item = &'a mut FileChange>) {
        let mut files: Vec<&mut FileChange> = files.into_iter().collect();
        lfs::mark(
            &self.loc.root,
            &self.loc.common_dir,
            self.loc.bare,
            &mut files,
        );
    }

    /// The work tree root, or None for a bare repository.
    fn worktree_root(&self) -> Option<&Path> {
        (!self.loc.bare).then_some(self.loc.root.as_path())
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
            bare: self.loc.bare,
            submodules: submodule::list(&self.loc.root, self.loc.bare),
            lfs: lfs::info(&self.loc.root, &self.loc.common_dir, self.loc.bare),
            order: g.filter.order,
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

fn check_paths(paths: &[String]) -> Result<(), RpcError> {
    if paths.is_empty() {
        return Err(bad("no paths given"));
    }
    paths.iter().try_for_each(|p| check_rel_path(p))
}

/// Requests that run without an open repository or change no repository.
fn is_read(req: &Request) -> bool {
    use Request as R;
    matches!(
        req,
        R::Ping
            | R::Home
            | R::ListDir { .. }
            | R::Refs
            | R::Log { .. }
            | R::FindCommit { .. }
            | R::Search { .. }
            | R::SearchCode { .. }
            | R::CommitDetail { .. }
            | R::Status
            | R::Diff { .. }
            | R::Compare { .. }
            | R::FileHistory { .. }
            | R::Reflog { .. }
            | R::Blame { .. }
            | R::Blob { .. }
            | R::CommitTemplate
            | R::RebasePlan { .. }
            | R::UndoInfo
            | R::Worktrees
            | R::FlowConfig
            | R::LfsLocks
            | R::FormatPatch { .. }
    )
}

/// Mutations that also make sense in a bare repository.
fn works_bare(req: &Request) -> bool {
    use Request as R;
    matches!(
        req,
        R::Fetch { .. }
            | R::Push { .. }
            | R::CreateTag { .. }
            | R::DeleteTag { .. }
            | R::PushTag { .. }
            | R::DeleteRemoteBranch { .. }
            | R::AddRemote { .. }
            | R::RemoveRemote { .. }
            | R::RenameRemote { .. }
            | R::SetRemoteUrl { .. }
            | R::WorktreeAdd { .. }
            | R::WorktreeRemove { .. }
            | R::WorktreePrune
            | R::DeleteBranch { .. }
            | R::RenameBranch { .. }
            | R::Reset {
                mode: ratatosk_protocol::ResetMode::Soft,
                ..
            }
    ) || matches!(
        req,
        R::CreateBranch {
            checkout: false,
            ..
        }
    )
}

impl Server {
    pub fn new(out: Sender<ServerMsg>, procs: Procs) -> Arc<Server> {
        Arc::new(Server {
            out,
            procs,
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

    /// Answers one request. Runs on its own thread; every git it starts is
    /// tied to `id` for Cancel.
    pub fn handle(&self, id: u64, req: Request) -> Result<Response, RpcError> {
        self.procs.in_request(id, || self.dispatch(id, req))
    }

    fn dispatch(&self, id: u64, req: Request) -> Result<Response, RpcError> {
        use Request as R;
        if is_read(&req) {
            return self.read(req);
        }
        match req {
            R::OpenRepo { path } => self.open_repo(&path).map(|info| Response::Repo { info }),
            R::ScanRepos { path, depth } => Ok(Response::Repos {
                paths: ops::scan_repos(&path, depth)?,
            }),
            R::Clone { url, dir } => {
                let stream = |c: &mut std::process::Command| self.stream(id, c);
                Ok(Response::Done {
                    summary: ops::clone(&url, &dir, &stream)?,
                })
            }
            R::Init { path } => Ok(Response::Done {
                summary: ops::init(&path)?,
            }),
            R::SetGraphFilter { hidden, solo } => {
                let r = self.repo()?;
                {
                    let mut f = r.filter.lock().unwrap();
                    f.hidden = hidden;
                    f.solo = solo;
                }
                r.refresh(true)?;
                Ok(Response::Done { summary: None })
            }
            R::SetGraphOrder { order } => {
                let r = self.repo()?;
                r.filter.lock().unwrap().order = order;
                r.refresh(true)?;
                Ok(Response::Done { summary: None })
            }
            req => self.mutate(id, req),
        }
    }

    fn read(&self, req: Request) -> Result<Response, RpcError> {
        use Request as R;
        Ok(match req {
            R::Ping => Response::Pong,
            R::FormatPatch { shas, base } => {
                let r = self.repo()?;
                let out = patch::format_patch(&r.loc.root, &shas, base.as_deref())?;
                Response::Patch {
                    name: out.name,
                    data: out.data,
                    commits: out.commits,
                }
            }
            R::Home => {
                let (home, suggestions) = fsops::home()?;
                Response::Home { home, suggestions }
            }
            R::ListDir { path } => {
                let (path, entries) = fsops::list_dir(&path)?;
                Response::Dir { path, entries }
            }
            R::Refs => {
                let r = self.repo()?;
                let mut refs = r.graph().refs.clone();
                refs.submodules = submodule::list(&r.loc.root, r.loc.bare);
                Response::Refs { refs }
            }
            R::Log {
                offset,
                limit,
                compact,
            } => {
                let g = self.repo()?.graph();
                let (rows, lane_colors) = g.page(offset, limit.min(10_000), compact);
                Response::Log {
                    total: g.total(),
                    offset,
                    rows,
                    lane_colors,
                }
            }
            R::FindCommit { sha } => Response::Found {
                row: self.repo()?.graph().find(&sha),
            },
            R::Search { query, limit } => Response::SearchHits {
                rows: self.repo()?.graph().search(&query, limit.clamp(1, 10_000)),
            },
            R::SearchCode {
                query,
                regex,
                ignore_case,
                path,
                limit,
                all_refs,
            } => {
                let r = self.repo()?;
                let found = code_search::search(
                    &r.loc.root,
                    &r.graph().tips(),
                    &code_search::Query {
                        text: &query,
                        regex,
                        ignore_case,
                        path: path.as_deref(),
                        limit,
                        all_refs,
                    },
                    ratatosk_protocol::CODE_SEARCH_BUDGET,
                )?;
                Response::SearchCodeHits {
                    hits: found.hits,
                    truncated: found.truncated,
                    timed_out: found.timed_out,
                    all_refs,
                }
            }
            R::CommitDetail { sha } => {
                let r = self.repo()?;
                let mut detail = repo::commit_detail(&r.loc.root, &r.loc.root, &sha)?;
                r.mark_lfs(&mut detail.files);
                Response::CommitDetail { detail }
            }
            R::Status => {
                let r = self.repo()?;
                let mut status = status::status(r.need_worktree()?, &r.loc.git_dir)?;
                r.mark_lfs(status.staged.iter_mut().chain(status.unstaged.iter_mut()));
                Response::Status { status }
            }
            R::Diff {
                target,
                path,
                ignore_whitespace,
            } => {
                let r = self.repo()?;
                let root = match &target {
                    ratatosk_protocol::DiffTarget::Commit { .. } => r.loc.root.as_path(),
                    ratatosk_protocol::DiffTarget::Range { to: Some(_), .. } => {
                        r.loc.root.as_path()
                    }
                    _ => r.need_worktree()?,
                };
                Response::Diff {
                    diff: diff::file_diff(root, &target, &path, ignore_whitespace)?,
                }
            }
            R::Compare { from, to } => {
                let r = self.repo()?;
                let root = if to.is_some() {
                    r.loc.root.as_path()
                } else {
                    r.need_worktree()?
                };
                let (mut files, truncated) = inspect::compare(root, &from, to.as_deref())?;
                r.mark_lfs(&mut files);
                Response::Compare { files, truncated }
            }
            R::FileHistory { path, limit } => Response::History {
                entries: inspect::file_history(&self.repo()?.loc.root, &path, limit)?,
            },
            R::Reflog { reference, limit } => Response::Reflog {
                entries: reflog::read(&self.repo()?.loc.root, reference.as_deref(), limit)?,
            },
            R::Blame { path, rev } => {
                let r = self.repo()?;
                let root = if rev.is_some() {
                    r.loc.root.as_path()
                } else {
                    r.need_worktree()?
                };
                let (lines, truncated) = inspect::blame(root, &path, rev.as_deref())?;
                Response::Blame { lines, truncated }
            }
            R::Blob {
                rev,
                path,
                max_bytes,
                raw,
            } => {
                let r = self.repo()?;
                let root = if rev.is_some() {
                    r.loc.root.as_path()
                } else {
                    r.need_worktree()?
                };
                // read enough to recognise an LFS pointer even when the
                // caller asked for fewer bytes
                let max = max_bytes.min(inspect::MAX_BLOB_BYTES) as usize;
                let probe = max_bytes.max(lfs::MAX_POINTER as u32);
                let (mut data, mut size, mut truncated) =
                    inspect::blob(root, rev.as_deref(), &path, probe)?;
                let mut lfs = None;
                if !truncated && data.len() <= lfs::MAX_POINTER {
                    let found = if raw {
                        lfs::parse_pointer(&data).map(|(oid, real)| {
                            let len = data.len() as u64;
                            let blob = LfsBlob {
                                oid,
                                size: real,
                                smudged: false,
                            };
                            (std::mem::take(&mut data), len, false, blob)
                        })
                    } else {
                        lfs::smudge(root, &r.loc.common_dir, &path, &data, max)
                    };
                    if let Some((d, s, t, info)) = found {
                        (data, size, truncated, lfs) = (d, s, t, Some(info));
                    }
                }
                if data.len() > max {
                    data.truncate(max);
                    truncated = true;
                }
                Response::Blob {
                    data: inspect::base64(&data),
                    size,
                    truncated,
                    lfs,
                }
            }
            R::CommitTemplate => Response::Template {
                text: inspect::commit_template(&self.repo()?.loc.root)?,
            },
            R::RebasePlan { onto, keep_merges } => {
                let r = self.repo()?;
                let root = r.need_worktree()?;
                let (p, lines) = if keep_merges {
                    // planning runs `git rebase` (stopped before it changes
                    // anything); keep writes out meanwhile
                    let _write = r.writing.lock().unwrap();
                    let mp = rebase_merges::plan(root, &r.loc.git_dir, &onto)?;
                    (mp.plan, mp.lines)
                } else {
                    (rebase_i::plan_for(root, &onto)?, Vec::new())
                };
                Response::RebasePlan {
                    onto_sha: p.onto_sha,
                    head_sha: p.head_sha,
                    branch: p.branch,
                    commits: p.commits,
                    lines,
                }
            }
            R::UndoInfo => {
                let r = self.repo()?;
                let (undo, redo) = undo::info(&r.undo, r.need_worktree()?, &r.loc.git_dir);
                Response::Undo { undo, redo }
            }
            R::Worktrees => {
                let r = self.repo()?;
                Response::Worktrees {
                    worktrees: worktree::list(&r.loc.root, r.worktree_root())?,
                }
            }
            R::FlowConfig => Response::FlowConfig {
                config: flow::config(&self.repo()?.loc.root),
            },
            R::LfsLocks => {
                let r = self.repo()?;
                Response::LfsLocks {
                    locks: lfs::locks(r.need_worktree()?)?,
                }
            }
            other => unreachable!("not a read request: {other:?}"),
        })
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
            max_watches: std::env::var("RATATOSK_MAX_WATCHES")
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
        let t0 = std::time::Instant::now();
        let ahead = ReadAhead::load(&gix_repo);
        let snap = RefSnapshot::read(&gix_repo, &|id| ahead.contains(id))?;
        let t_snap = t0.elapsed();
        let filter = GraphFilter::default();
        let g = repo::build_graph(None, ahead, &gix_repo, &snap, &filter);
        let w = watch_thread
            .join()
            .map_err(|_| git::internal("watcher setup panicked"))?;
        let journal = undo::Journal::load(&loc.git_dir);
        let open = Arc::new(OpenRepo {
            loc,
            out: self.out.clone(),
            rebuild: Mutex::new(()),
            graph: RwLock::new(Arc::new(g)),
            filter: Mutex::new(filter),
            writing: Mutex::new(()),
            undo: journal,
            watch: Mutex::new(Some(w)),
            closed: AtomicBool::new(false),
        });
        if let Some(old) = self.repo.write().unwrap().replace(open.clone()) {
            old.closed.store(true, Ordering::SeqCst);
            old.watch.lock().unwrap().take();
        }
        let t_built = t0.elapsed();
        let info = open.info();
        *target.lock().unwrap() = Some(Arc::downgrade(&open));
        for c in pending.lock().unwrap().drain(..) {
            on_change(&open, c);
        }
        // Refs may have moved while the watches were still being added.
        if let Err(e) = open.refresh(false) {
            log!("catch-up refresh failed: {}", e.message);
        }
        log!(
            "open: read-ahead + refs {t_snap:?}, graph {:?}, total {:?}",
            t_built - t_snap,
            t0.elapsed()
        );
        Ok(info)
    }

    fn mutate(&self, id: u64, req: Request) -> Result<Response, RpcError> {
        let r = self.repo()?;
        let root = if works_bare(&req) {
            r.loc.root.clone()
        } else {
            r.need_worktree()?.to_path_buf()
        };
        // A fetch only touches objects and remote refs (git locks those
        // itself); letting it run beside staging keeps the UI responsive.
        let _write = if matches!(req, Request::Fetch { .. }) {
            None
        } else {
            Some(r.writing.lock().unwrap())
        };
        undo::drop_stale_pending(&r.undo, &root, &r.loc.git_dir, &req);
        let prep = undo::prepare(&root, &req);
        let result = self.run_mutation(id, &r, &root, req);
        undo::finish(&r.undo, &root, &r.loc.git_dir, prep, &result);
        // Refs may have moved even when the command failed (a pull that
        // fetched and then hit a conflict); the graph should show that.
        if let Err(e) = r.refresh(false) {
            log!("refresh after mutation failed: {}", e.message);
        }
        result.map(|summary| Response::Done { summary })
    }

    fn stream(&self, id: u64, c: &mut std::process::Command) -> Result<Output, RpcError> {
        let out = self.out.clone();
        git::run_streaming(c, |line| {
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
        let git_dir = r.loc.git_dir.as_path();
        let stream = |c: &mut std::process::Command| self.stream(id, c);
        match req {
            R::Stage { paths } => {
                check_paths(&paths)?;
                git::run_paths(
                    || git::cmd(root),
                    &["add", "-A"],
                    &paths,
                    Some(git::PATHS_ON_STDIN),
                    Output::ok,
                )?;
                Ok(None)
            }
            R::Unstage { mut paths } => {
                check_paths(&paths)?;
                if diff::has_head(root) {
                    add_rename_sources(root, &mut paths)?;
                    unstage(root, &paths)?;
                } else {
                    // -f: a file edited after staging matches neither the
                    // index nor HEAD; --cached keeps the work tree as it is
                    git::run_paths(
                        || git::cmd(root),
                        &["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch"],
                        &paths,
                        Some(git::STASH_PATHS_ON_STDIN),
                        Output::ok,
                    )?;
                }
                Ok(None)
            }
            R::StageHunk {
                path,
                hunk,
                reverse,
                hunk_id,
            } => {
                diff::stage_hunk(root, &path, hunk, reverse, hunk_id.as_deref())?;
                Ok(None)
            }
            R::StageLines {
                path,
                hunk,
                lines,
                reverse,
                hunk_id,
            } => {
                diff::stage_lines(root, &path, hunk, &lines, reverse, hunk_id.as_deref())?;
                Ok(None)
            }
            R::DiscardHunk {
                path,
                hunk,
                lines,
                hunk_id,
            } => {
                diff::discard_hunk(root, &path, hunk, lines.as_deref(), hunk_id.as_deref())?;
                Ok(None)
            }
            R::Discard { paths } => {
                check_paths(&paths)?;
                // `git add -N` files are new files, and checking them out would
                // leave them empty: untrack them, so clean removes them
                let picked = |f: &str| {
                    paths.iter().any(|p| {
                        let rest = f.strip_prefix(p.trim_end_matches('/'));
                        rest.is_some_and(|r| r.is_empty() || r.starts_with('/'))
                    })
                };
                let mut new = diff::intent_to_add(root)?;
                new.retain(|f| picked(f));
                if !new.is_empty() {
                    unindex(root, &new.into_iter().collect::<Vec<_>>())?;
                }
                let tracked = diff::tracked(root, &paths)?;
                if !tracked.is_empty() {
                    git::run_paths(
                        || git::cmd(root),
                        &["checkout", "-q"],
                        &tracked,
                        Some(git::PATHS_ON_STDIN),
                        Output::ok,
                    )?;
                }
                // removes only untracked files, so it is safe on tracked paths too
                git::run_paths(
                    || git::cmd(root),
                    &["clean", "-f", "-d", "-q"],
                    &paths,
                    None,
                    Output::ok,
                )
                .map_err(|e| git::partly_done(e, !tracked.is_empty()))?;
                Ok(None)
            }
            R::Ignore { pattern } => ops::ignore(root, &pattern),
            R::Commit {
                message,
                amend,
                sign_off,
                no_verify,
                sign,
            } => {
                let mut c = git::cmd(root);
                c.arg("commit");
                sign::commit_flag(&mut c, sign);
                if amend {
                    c.arg("--amend");
                }
                if sign_off {
                    c.arg("--signoff");
                }
                if no_verify {
                    c.arg("--no-verify");
                }
                let out = if message.trim().is_empty() {
                    if !amend {
                        return Err(bad("commit message is empty"));
                    }
                    git::run_with_timeout(c.arg("--no-edit"), None, COMMIT_TIMEOUT)?
                } else {
                    git::run_with_timeout(
                        c.args(["-F", "-"]),
                        Some(message.as_bytes()),
                        COMMIT_TIMEOUT,
                    )?
                };
                let out = out
                    .into_result("commit")
                    .map_err(|e| sign::explain(root, sign, e))?;
                Ok(String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .map(|l| l.trim().to_string()))
            }
            R::Checkout { branch } => {
                check_rev("branch", &branch)?;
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
                    check_rev("branch", local)?;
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
                check_rev("branch name", &name)?;
                if let Some(s) = &start {
                    check_rev("start point", s)?;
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
                check_rev("branch name", &name)?;
                let out = git::run_ok(
                    git::cmd(root).args(["branch", if force { "-D" } else { "-d" }, &name]),
                    "branch",
                )?;
                Ok(summary(&out))
            }
            R::RenameBranch { from, to } => {
                check_rev("branch name", &from)?;
                check_rev("branch name", &to)?;
                git::run_ok(git::cmd(root).args(["branch", "-m", &from, &to]), "branch")?;
                Ok(None)
            }
            R::Merge { branch, mode } => ops::merge(root, git_dir, &branch, mode, &stream),
            R::ApplyPatch { data, mode } => patch::apply_patch(root, git_dir, &data, mode),
            R::CherryPick { sha } => ops::pick(root, git_dir, &sha, false, &stream),
            R::Revert { sha } => ops::pick(root, git_dir, &sha, true, &stream),
            R::Reset { target, mode } => ops::reset(root, &target, mode),
            R::Rebase { onto } => ops::rebase(root, git_dir, &onto, &stream),
            R::BisectStart { bad, good } => bisect::start(root, git_dir, bad.as_deref(), &good),
            R::BisectMark { mark, sha } => bisect::mark(root, git_dir, mark, sha.as_deref()),
            R::BisectReset => bisect::reset(root, git_dir),
            R::BisectNext => bisect::next(root, git_dir),
            R::Operation { action } => rebase_i::operation(root, git_dir, action),
            R::RebaseInteractive {
                onto,
                steps,
                keep_merges,
            } => rebase_i::run(root, git_dir, &onto, &steps, keep_merges, &stream),
            R::Undo { id } => undo::undo(&r.undo, root, git_dir, id),
            R::Redo { id } => undo::redo(&r.undo, root, git_dir, id),
            R::ResolveConflict { path, side } => ops::resolve_conflict(root, &path, side),
            R::CreateTag {
                name,
                target,
                message,
            } => ops::create_tag(root, &name, &target, message.as_deref()),
            R::DeleteTag { name } => ops::delete_tag(root, &name),
            R::PushTag {
                name,
                remote,
                delete,
            } => ops::push_tag(
                root,
                &name,
                remote.as_deref(),
                delete,
                r.head_branch().as_deref(),
                &stream,
            ),
            R::DeleteRemoteBranch { remote, name } => {
                ops::delete_remote_branch(root, &remote, &name, &stream)
            }
            R::AddRemote { name, url } => ops::add_remote(root, &name, &url),
            R::RemoveRemote { name } => ops::remove_remote(root, &name),
            R::RenameRemote { from, to } => ops::rename_remote(root, &from, &to),
            R::SetRemoteUrl { name, url } => ops::set_remote_url(root, &name, &url),
            R::Fetch {
                remote,
                prune,
                refspecs,
                background,
            } => {
                for s in &refspecs {
                    check_fetch_refspec(s).map_err(bad)?;
                }
                let mut c = git::cmd(root);
                if background {
                    git::never_ask(root, &mut c);
                }
                c.args(["fetch", "--progress"]);
                if prune {
                    c.arg("--prune");
                }
                match &remote {
                    Some(rm) => {
                        check_rev("remote", rm)?;
                        if refspecs.is_empty() {
                            c.arg(rm);
                        } else {
                            c.arg("--").arg(rm).args(&refspecs);
                        }
                    }
                    None if !refspecs.is_empty() => {
                        return Err(bad("a fetch with refspecs needs a remote"));
                    }
                    None => {
                        c.arg("--all");
                    }
                };
                let out = stream(&mut c)?.into_result("fetch")?;
                Ok(summary(&out))
            }
            R::Pull { mode } => {
                let mut c = git::cmd(root);
                c.args(["pull", "--progress", "--no-edit"]);
                match mode {
                    PullMode::Default => {}
                    PullMode::FastForwardOnly => {
                        c.arg("--ff-only");
                    }
                    PullMode::Merge => {
                        c.arg("--no-rebase");
                    }
                    PullMode::Rebase => {
                        c.arg("--rebase");
                    }
                }
                let out = stream(&mut c)?;
                if !out.ok() {
                    return Err(conflict_or_failure("pull", &out, git_dir));
                }
                Ok(summary(&out))
            }
            R::Push {
                force,
                set_upstream,
                tags,
                branch,
            } => {
                let mut c = git::cmd(root);
                c.args(["push", "--progress"]);
                if force {
                    // never clobber commits we have not seen: the lease alone
                    // passes after any background fetch, so also require that
                    // the remote tip is part of what we push (git >= 2.30)
                    c.arg("--force-with-lease");
                    if git::version() >= (2, 30) {
                        c.arg("--force-if-includes");
                    }
                }
                if tags {
                    c.arg("--follow-tags");
                }
                match branch {
                    Some(b) => {
                        let (remote, refspec) = ops::push_target(root, &b)?;
                        if set_upstream {
                            c.arg("-u");
                        }
                        c.arg(remote).arg(refspec);
                    }
                    None if set_upstream => {
                        let branch = r.head_branch().ok_or_else(|| {
                            bad("HEAD is detached; check out a branch to push it")
                        })?;
                        let remote = ops::default_remote(root, Some(&branch))?;
                        c.args(["-u", &remote, &branch]);
                    }
                    None => {}
                }
                let out = stream(&mut c)?.into_result("push")?;
                Ok(summary(&out))
            }
            R::StashSave {
                message,
                include_untracked,
                paths,
            } => {
                let mut c = git::cmd(root);
                c.args(["stash", "push"]);
                if include_untracked {
                    c.arg("--include-untracked");
                }
                if let Some(m) = message.as_deref().filter(|m| !m.trim().is_empty()) {
                    c.args(["-m", m]);
                }
                let out = match paths.filter(|p| !p.is_empty()) {
                    Some(p) if git::too_long_for_git(&p) => {
                        check_paths(&p)?;
                        if !all_changes(root, git_dir, &p, include_untracked)? {
                            return Err(bad(
                                "too many files to stash at once on Windows; stash fewer files, or all changes",
                            ));
                        }
                        git::run_ok(&mut c, "stash")?
                    }
                    Some(p) => stash_paths(root, &mut c, p)?,
                    None => git::run_ok(&mut c, "stash")?,
                };
                Ok(summary(&out))
            }
            R::StashClear => {
                git::run_ok(git::cmd(root).args(["stash", "clear"]), "stash clear")?;
                Ok(None)
            }
            R::StashApply { index, sha } => {
                stash_op(root, git_dir, "apply", index, sha.as_deref(), r)
            }
            R::StashPop { index, sha } => stash_op(root, git_dir, "pop", index, sha.as_deref(), r),
            R::StashDrop { index, sha } => {
                stash_op(root, git_dir, "drop", index, sha.as_deref(), r)
            }
            R::SubmoduleUpdate {
                paths,
                init,
                recursive,
            } => submodule::update(root, &paths, init, recursive, &stream),
            R::SubmoduleSync { paths, recursive } => submodule::sync(root, &paths, recursive),
            R::WorktreeAdd {
                path,
                branch,
                new_branch,
                start,
            } => worktree::add(
                root,
                &path,
                branch.as_deref(),
                new_branch,
                start.as_deref(),
                &stream,
            ),
            R::WorktreeRemove { path, force } => {
                worktree::remove(root, r.worktree_root(), &path, force)
            }
            R::WorktreePrune => worktree::prune(root),
            R::LfsLock { path } => lfs::lock(root, &path),
            R::LfsUnlock { path, force } => lfs::unlock(root, &path, force),
            R::WriteFile {
                path,
                content_base64,
                stage,
            } => write_file::write_file(root, &path, &content_base64, stage),
            R::FlowInit {
                main,
                develop,
                prefixes,
            } => flow::init(root, &main, &develop, &prefixes),
            R::FlowStart { kind, name, base } => {
                flow::start(root, &r.undo, kind, &name, base.as_deref())
            }
            R::FlowFinish {
                kind,
                name,
                tag_message,
                delete_branch,
            } => flow::finish(
                root,
                git_dir,
                &r.undo,
                kind,
                &name,
                tag_message.as_deref(),
                delete_branch,
                &stream,
            ),
            other => unreachable!("handled before run_mutation: {other:?}"),
        }
    }
}

/// A staged rename is one row in the UI, under its new path; this adds the old
/// paths, so an operation takes the staged deletion along.
fn add_rename_sources(root: &Path, paths: &mut Vec<String>) -> Result<(), RpcError> {
    let renames = diff::renames(root, &["--cached"])?;
    let sources: Vec<String> = paths
        .iter()
        .filter_map(|p| renames.get(p).cloned())
        .collect();
    paths.extend(sources);
    Ok(())
}

fn unstage(root: &Path, paths: &[String]) -> Result<(), RpcError> {
    git::run_paths(
        || git::cmd(root),
        &["reset", "-q", "HEAD"],
        paths,
        Some(git::PATHS_ON_STDIN),
        // exit 1 only means "there are still unstaged changes"
        |o| o.ok() || o.status.code() == Some(1),
    )?;
    Ok(())
}

/// Takes files out of the index and leaves them in the work tree.
fn unindex(root: &Path, paths: &[String]) -> Result<(), RpcError> {
    git::run_paths(
        || git::cmd(root),
        &["rm", "--cached", "-q"],
        paths,
        Some(git::STASH_PATHS_ON_STDIN),
        Output::ok,
    )?;
    Ok(())
}

/// Stashing `paths` is the same as stashing everything.
fn all_changes(
    root: &Path,
    git_dir: &Path,
    paths: &[String],
    untracked: bool,
) -> Result<bool, RpcError> {
    let picked: std::collections::HashSet<&str> = paths.iter().map(String::as_str).collect();
    let st = status::status(root, git_dir)?;
    Ok(st.staged.iter().chain(&st.unstaged).all(|f| {
        let picked = picked.contains(f.path.as_str());
        match f.kind {
            ChangeKind::Untracked => picked == untracked,
            _ => picked,
        }
    }))
}

/// `git stash push` (in `c`) for some paths only.
fn stash_paths(
    root: &Path,
    c: &mut std::process::Command,
    mut paths: Vec<String>,
) -> Result<Output, RpcError> {
    check_paths(&paths)?;
    add_rename_sources(root, &mut paths)?;
    // git finds the paths to stash in the index, where a staged deletion is
    // missing: unstage it, and the stash takes it from the work tree
    let gone = diff::staged_deletions(root)?;
    let gone: Vec<String> = paths
        .iter()
        .filter(|p| gone.contains(*p))
        .cloned()
        .collect();
    if !gone.is_empty() {
        unstage(root, &gone)?;
    }
    let out = if git::version() >= git::STASH_PATHS_ON_STDIN {
        let input = git::paths_on_stdin(c, &paths);
        git::run_with_input(c, Some(&input))
    } else {
        // one stash cannot be made in batches; too many paths fail to start
        git::run(c.arg("--").args(git::lits(&paths)))
    };
    let out = out.and_then(|o| o.into_result("stash"));
    if out.is_err() && !gone.is_empty() {
        if let Err(e) = unindex(root, &gone) {
            log!("staging the deletions again failed: {}", e.message);
        }
    }
    out
}

fn stash_op(
    root: &Path,
    git_dir: &Path,
    verb: &str,
    index: u32,
    sha: Option<&str>,
    r: &OpenRepo,
) -> Result<Option<String>, RpcError> {
    let name = format!("stash@{{{index}}}");
    match sha {
        // the stash list may have shifted since the client looked
        Some(sha) => {
            let out = git::run(git::read_cmd(root).args(["rev-parse", "--verify", "-q", &name]))?;
            let current = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !out.ok() || !current.eq_ignore_ascii_case(sha.trim()) {
                return Err(RpcError {
                    code: ErrorCode::Conflict,
                    message: "The stash list changed; refresh and try again.".into(),
                });
            }
        }
        None => {
            if !r.graph().snapshot.stashes.iter().any(|s| s.index == index) {
                return Err(RpcError {
                    code: ErrorCode::NotFound,
                    message: format!("no {name}"),
                });
            }
        }
    }
    let out = git::run(git::cmd(root).args(["stash", verb, &name]))?;
    if !out.ok() {
        return Err(if verb == "drop" {
            git::git_failed("stash drop", &out)
        } else {
            conflict_or_failure("stash", &out, git_dir)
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
                if let Err(e) = r.refresh(false) {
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
