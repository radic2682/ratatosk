//! The agentless "server": reads `ClientMsg` frames from the session, answers
//! them by running ops through the loop, and writes `ServerMsg` frames back,
//! exactly as `ratatosk serve` would. Requests run one at a time (the loop is
//! single-threaded); a Ping while something runs is answered right away.
//! While a repository is open and nothing else runs, it is polled (status,
//! refs, index checksum) every few seconds and changes become events.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ratatosk_protocol::{is_mail_patch, MergeMode, PatchMode, MAX_PATCH};
use ratatosk_protocol::{
    read_frame, write_frame, BisectMarkKind, BisectState, ChangeKind, ClientMsg, CommitDetail,
    ConflictSide, DiffTarget, DirEntry, ErrorCode, Event, FileDiff, GraphOrder, OperationAction,
    PullMode, RepoInfo, Request, ResetMode, Response, RpcError, RpcResult, ServerMsg, Status,
    PROTOCOL_VERSION,
};

use ratatosk_protocol::{check_code_query, parse_code_hits, CODE_SEARCH_MAX};
use ratatosk_server::bisect;

use ratatosk_protocol::{mark_lost, parse_reflog, reflog_ref, MAX_REFLOG, MAX_REFLOG_LOST};

use super::conn::{Control, Loop};
use super::parse::{self, check_rel_path, check_rev, Keep, Parsed};
use super::pipe::{pipe, PipeReader, PipeWriter};
use super::repo::{self, Graph, GraphFilter, Known, Meta, Snapshot};
use super::wire::{parse_parts, Part, Reply};

/// What the loop said about the server when it started.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LoopInfo {
    pub os: String,
    pub arch: String,
    /// (major, minor) of the server's git; (0, 0) when unknown.
    pub git_version: (u32, u32),
}

/// `git version 2.43.0` → (2, 43).
pub fn parse_git_version(s: &str) -> (u32, u32) {
    let v = s
        .split_whitespace()
        .find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()) && w.contains('.'));
    let mut it = v.unwrap_or("").split('.').map(|p| {
        p.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
    });
    let major = it.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    let minor = it.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    (major, minor)
}

/// Shown in `RepoInfo.watch_mode`.
pub const WATCH_MODE: &str = "poll (agentless)";
/// Shown in `Hello.server_version`.
pub const SERVER_VERSION: &str = "agentless";

const POLL_MIN: Duration = Duration::from_secs(3);
const POLL_MAX: Duration = Duration::from_secs(60);
/// A poll may take this share of the time between polls at most.
const POLL_DUTY: u32 = 10;
/// A commit runs hooks and maybe a signing program.
const COMMIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_DIR_ENTRIES: usize = 100_000;
const MAX_SCAN_RESULTS: usize = 500;
const MAX_DETAIL_FILES: usize = 3000;
const MAX_COMPARE_FILES: usize = 3000;
const MAX_MESSAGE: usize = 256 * 1024;
const MAX_BLAME_LINES: usize = 20_000;
const MAX_BLOB_BYTES: u32 = 32 * 1024 * 1024;
const MAX_HISTORY: u32 = 10_000;
const MAX_STATUS_ENTRIES: usize = 100_000;
/// Commits whose author line is fetched in one `show` round trip at most.
const META_BATCH: usize = 2000;
/// Longest silence towards the loop; it quits after two minutes without a
/// request (a dropped network), so an idle session pings it.
const KEEPALIVE: Duration = Duration::from_secs(30);

/// What the run loop does next.
enum Next {
    Serve((u64, Request)),
    Poll,
    Keepalive,
}
/// How long a `SearchCode` may run here. The loop answers one request at a
/// time, so everything else waits for it: much less than
/// `CODE_SEARCH_BUDGET`, and the answer keeps what was found.
const SEARCH_BUDGET: Duration = Duration::from_secs(10);

/// Excluded tips sent with an incremental `rev-list`; they only bound the
/// walk, so a cap costs at most some commits fetched twice.
const MAX_NEGATIVES: usize = 1000;
/// Exit code of the poll's refs listing when nothing changed since the last
/// full listing (the loop remembers it), so 16k refs are not resent every tick.
const REFS_UNCHANGED: i32 = 75;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ───────────────────────── errors ─────────────────────────

/// A request failed (answered with an error), or the loop is gone (the
/// session is over).
enum Fail {
    Rpc(RpcError),
    Io(io::Error),
}

impl From<RpcError> for Fail {
    fn from(e: RpcError) -> Fail {
        Fail::Rpc(e)
    }
}

impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Fail {
        Fail::Io(e)
    }
}

type R<T> = Result<T, Fail>;

fn err(code: ErrorCode, message: impl Into<String>) -> Fail {
    Fail::Rpc(RpcError {
        code,
        message: message.into(),
    })
}

fn bad(message: impl Into<String>) -> Fail {
    err(ErrorCode::BadRequest, message)
}

fn unavailable() -> Fail {
    bad("not available in agentless mode")
}

fn git_failed(what: &str, r: &Reply) -> Fail {
    let detail = r.message();
    let message = if detail.is_empty() {
        format!("git {what} failed (exit code {})", r.rc)
    } else {
        format!("git {what} failed\n{detail}")
    };
    err(ErrorCode::GitFailed, message)
}

fn ensure_ok(what: &str, r: Reply) -> R<Reply> {
    if r.ok() {
        Ok(r)
    } else {
        Err(git_failed(what, &r))
    }
}

fn lit(path: &str) -> String {
    format!(":(literal){path}")
}

fn check_paths(paths: &[String]) -> R<()> {
    if paths.is_empty() {
        return Err(bad("no paths given"));
    }
    for p in paths {
        check_rel_path(p)?;
    }
    Ok(())
}

fn flag(b: bool) -> &'static str {
    if b {
        "1"
    } else {
        "0"
    }
}

fn first_line(b: &[u8]) -> Option<String> {
    String::from_utf8_lossy(b)
        .lines()
        .next()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
}

// ───────────────────────── plumbing ─────────────────────────

/// Frames out to the session.
#[derive(Clone)]
struct Out(Arc<Mutex<Option<PipeWriter>>>);

impl Out {
    fn send(&self, msg: &ServerMsg) {
        let mut buf = Vec::new();
        if let Err(e) = write_frame(&mut buf, msg) {
            // a response too large for one frame still releases its caller
            if let ServerMsg::Response { id, .. } = msg {
                buf.clear();
                let _ = write_frame(
                    &mut buf,
                    &ServerMsg::Response {
                        id: *id,
                        result: RpcResult::Err {
                            error: RpcError {
                                code: ErrorCode::Internal,
                                message: format!("answer too large: {e}"),
                            },
                        },
                    },
                );
            } else {
                return;
            }
        }
        if let Some(w) = lock(&self.0).as_mut() {
            let _ = w.write_all(&buf);
        }
    }

    fn respond(&self, id: u64, result: Result<Response, RpcError>) {
        let result = match result {
            Ok(value) => RpcResult::Ok { value },
            Err(error) => RpcResult::Err { error },
        };
        self.send(&ServerMsg::Response { id, result });
    }

    fn event(&self, event: Event) {
        self.send(&ServerMsg::Event { event });
    }

    /// Ends the session's view of the engine (it reads EOF).
    fn close(&self) {
        drop(lock(&self.0).take());
    }
}

#[derive(Default)]
struct QueueState {
    items: VecDeque<(u64, Request)>,
    closed: bool,
    busy: bool,
}

#[derive(Default)]
struct Queue {
    state: Mutex<QueueState>,
    cv: Condvar,
    /// Requests the client cancelled while they ran.
    cancelled: Mutex<HashSet<u64>>,
}

pub fn spawn(
    loop_in: Box<dyn Write + Send>,
    loop_out: Box<dyn BufRead + Send>,
    info: LoopInfo,
    session_id: &str,
) -> (PipeWriter, PipeReader) {
    let (client_w, mut engine_r) = pipe();
    let (engine_w, client_r) = pipe();
    let out = Out(Arc::new(Mutex::new(Some(engine_w))));
    out.send(&ServerMsg::Hello {
        server_version: SERVER_VERSION.into(),
        features: ratatosk_protocol::features(),
        protocol: PROTOCOL_VERSION,
        pid: 0,
        arch: info.arch.clone(),
    });
    let lp = Loop::new(loop_in, loop_out);
    let ctl = lp.control();
    let queue = Arc::new(Queue::default());
    let tag = &session_id[..8.min(session_id.len())];

    {
        let (queue, out, ctl) = (queue.clone(), out.clone(), ctl.clone());
        let _ = std::thread::Builder::new()
            .name(format!("agentless-in-{tag}"))
            .spawn(move || {
                loop {
                    let msg: ClientMsg = match read_frame(&mut engine_r) {
                        Ok(Some(m)) => m,
                        Ok(None) => break,
                        Err(ratatosk_protocol::FrameError::Json(e)) => {
                            log::warn!("agentless: unreadable request frame: {e}");
                            continue;
                        }
                        Err(_) => break,
                    };
                    match msg {
                        ClientMsg::Request {
                            id,
                            req: Request::Ping,
                        } if lock(&queue.state).busy => out.respond(id, Ok(Response::Pong)),
                        ClientMsg::Request { id, req } => {
                            lock(&queue.state).items.push_back((id, req));
                            queue.cv.notify_all();
                        }
                        ClientMsg::Cancel { id } => {
                            let removed = {
                                let mut st = lock(&queue.state);
                                let before = st.items.len();
                                st.items.retain(|(i, _)| *i != id);
                                before != st.items.len()
                            };
                            if removed {
                                out.respond(
                                    id,
                                    Err(RpcError {
                                        code: ErrorCode::Cancelled,
                                        message: "cancelled".into(),
                                    }),
                                );
                            } else if ctl.streaming_id() == Some(id) {
                                lock(&queue.cancelled).insert(id);
                                ctl.cancel(id);
                            }
                        }
                    }
                }
                // the session is gone: let the loop exit after its current op
                lock(&queue.state).closed = true;
                queue.cv.notify_all();
                ctl.close();
            });
    }

    {
        let mut engine = Engine {
            lp,
            ctl,
            out: out.clone(),
            queue,
            info,
            repo: None,
            last_active: Instant::now(),
        };
        let _ = std::thread::Builder::new()
            .name(format!("agentless-run-{tag}"))
            .spawn(move || {
                if let Err(e) = engine.run() {
                    log::info!("agentless: loop ended: {e}");
                }
                engine.ctl.close();
                engine.out.close();
            });
    }
    (client_w, client_r)
}

// ───────────────────────── engine ─────────────────────────

struct PollState {
    status: Vec<u8>,
    numstat: Vec<u8>,
    index: Vec<u8>,
}

struct OpenRepo {
    root: String,
    bare: bool,
    graph: Graph,
    metas: HashMap<String, Meta>,
    poll: Option<PollState>,
    poll_every: Duration,
    next_poll: Instant,
    /// Commits fetched so far (rebuilds fetch only new ones).
    known: Known,
    /// The last full refs listing of a poll, stood in when the loop says
    /// the refs did not change.
    refs_part: Part,
}

struct Engine {
    lp: Loop,
    ctl: Control,
    out: Out,
    queue: Arc<Queue>,
    info: LoopInfo,
    repo: Option<OpenRepo>,
    /// When the loop last heard from us; it gives up after a long silence
    /// (see `script`), so an idle session sends a `ping` op now and then.
    last_active: Instant,
}

/// The work-tree diff of one path, with what the caller needs to know about it.
struct RawDiff {
    bytes: Vec<u8>,
    old_path: Option<String>,
    unmerged: bool,
    untracked: bool,
}

/// Requests that leave the repository as it was (no poll afterwards).
fn is_read(req: &Request) -> bool {
    use Request as Q;
    matches!(
        req,
        Q::Ping
            | Q::Home
            | Q::ListDir { .. }
            | Q::ScanRepos { .. }
            | Q::OpenRepo { .. }
            | Q::Refs
            | Q::Log { .. }
            | Q::FindCommit { .. }
            | Q::Search { .. }
            | Q::SearchCode { .. }
            | Q::CommitDetail { .. }
            | Q::Status
            | Q::Diff { .. }
            | Q::Compare { .. }
            | Q::FileHistory { .. }
            | Q::Reflog { .. }
            | Q::Blame { .. }
            | Q::Blob { .. }
            | Q::CommitTemplate
            | Q::FormatPatch { .. }
            | Q::UndoInfo
            | Q::SetGraphFilter { .. }
            | Q::SetGraphOrder { .. }
    )
}

impl Engine {
    fn run(&mut self) -> io::Result<()> {
        loop {
            let next = {
                let mut st = lock(&self.queue.state);
                loop {
                    if st.closed {
                        return Ok(());
                    }
                    if let Some(item) = st.items.pop_front() {
                        st.busy = true;
                        break Next::Serve(item);
                    }
                    let now = Instant::now();
                    let keep = self.last_active + KEEPALIVE;
                    match self.repo.as_ref().map(|r| r.next_poll) {
                        Some(due) if now >= due => {
                            st.busy = true;
                            break Next::Poll;
                        }
                        _ if now >= keep => {
                            st.busy = true;
                            break Next::Keepalive;
                        }
                        due => {
                            let until = due.map_or(keep, |d| d.min(keep));
                            st = self
                                .queue
                                .cv
                                .wait_timeout(st, until.saturating_duration_since(now))
                                .unwrap_or_else(|e| e.into_inner())
                                .0;
                        }
                    }
                }
            };
            let result = match next {
                Next::Serve((id, req)) => self.serve(id, req),
                Next::Poll => self.poll(true),
                Next::Keepalive => self.call("ping", &[], b"").map(|_| ()),
            };
            self.last_active = Instant::now();
            lock(&self.queue.state).busy = false;
            result?;
        }
    }

    /// Answers one request; an `Err` ends the session.
    fn serve(&mut self, id: u64, req: Request) -> io::Result<()> {
        let mutation = !is_read(&req);
        let result = self.dispatch(id, req);
        let cancelled = lock(&self.queue.cancelled).remove(&id);
        let result = match result {
            Ok(r) => Ok(r),
            Err(Fail::Rpc(e)) if cancelled => Err(RpcError {
                code: ErrorCode::Cancelled,
                message: format!("cancelled\n{}", e.message),
            }),
            Err(Fail::Rpc(e)) => Err(e),
            Err(Fail::Io(e)) => {
                self.out.respond(
                    id,
                    Err(RpcError {
                        code: ErrorCode::Disconnected,
                        message: format!("the connection was lost\n{e}"),
                    }),
                );
                return Err(e);
            }
        };
        // refs may have moved even when the command failed (a pull that
        // fetched, then stopped on a conflict): events go out before the answer
        if mutation && self.repo.is_some() {
            self.poll(true)?;
        }
        self.out.respond(id, result);
        Ok(())
    }

    fn repo(&self) -> R<&OpenRepo> {
        self.repo
            .as_ref()
            .ok_or_else(|| err(ErrorCode::NoRepo, "no repository is open"))
    }

    fn root(&self) -> R<String> {
        Ok(self.repo()?.root.clone())
    }

    fn worktree(&self) -> R<String> {
        let r = self.repo()?;
        if r.bare {
            return Err(bad("this is a bare repository; it has no work tree"));
        }
        Ok(r.root.clone())
    }

    fn call(&mut self, op: &str, args: &[&str], payload: &[u8]) -> io::Result<Reply> {
        let args: Vec<&[u8]> = args.iter().map(|a| a.as_bytes()).collect();
        self.lp.call(op, &args, payload)
    }

    fn call_owned(&mut self, op: &str, args: &[String], payload: &[u8]) -> io::Result<Reply> {
        let args: Vec<&[u8]> = args.iter().map(|a| a.as_bytes()).collect();
        self.lp.call(op, &args, payload)
    }

    fn stream(
        &mut self,
        id: u64,
        op: &str,
        args: &[String],
        payload: &[u8],
        timeout: Option<Duration>,
    ) -> R<Reply> {
        let args: Vec<&[u8]> = args.iter().map(|a| a.as_bytes()).collect();
        let out = self.out.clone();
        let (reply, timed_out) = self
            .lp
            .stream(id, op, &args, payload, timeout, &mut |line| {
                out.send(&ServerMsg::Progress { id, line })
            })?;
        if timed_out {
            return Err(err(
                ErrorCode::GitFailed,
                format!(
                    "git {op} did not finish in time (a hook or signing program may be waiting for input)\n{}",
                    reply.message()
                ),
            ));
        }
        Ok(reply)
    }

    fn dispatch(&mut self, id: u64, req: Request) -> R<Response> {
        use Request as Q;
        let done = |summary: Option<String>| Ok(Response::Done { summary });
        match req {
            Q::Ping => {
                self.call("ping", &[], b"")?;
                Ok(Response::Pong)
            }
            Q::Home => self.home(),
            Q::ListDir { path } => self.list_dir(&path),
            Q::ScanRepos { path, depth } => self.scan(&path, depth),
            Q::OpenRepo { path } => self.open_repo(&path),
            Q::Refs => Ok(Response::Refs {
                refs: self.repo()?.graph.refs.clone(),
            }),
            Q::Log {
                offset,
                limit,
                compact,
            } => self.log(offset, limit.min(10_000), compact),
            Q::FindCommit { sha } => Ok(Response::Found {
                row: self.repo()?.graph.find(&sha),
            }),
            Q::Search { query, limit } => self.search(&query, limit.clamp(1, 10_000)),
            Q::SearchCode {
                query,
                regex,
                ignore_case,
                path,
                limit,
                all_refs,
            } => self.search_code(
                id,
                &query,
                regex,
                ignore_case,
                path.as_deref(),
                limit,
                all_refs,
            ),
            Q::CommitDetail { sha } => Ok(Response::CommitDetail {
                detail: self.commit_detail(&sha)?,
            }),
            Q::Status => Ok(Response::Status {
                status: self.status()?,
            }),
            Q::Diff {
                target,
                path,
                ignore_whitespace,
            } => Ok(Response::Diff {
                diff: self.file_diff(&target, &path, ignore_whitespace)?,
            }),
            Q::Compare { from, to } => self.compare(&from, to.as_deref()),
            Q::FileHistory { path, limit } => {
                check_rel_path(&path)?;
                let root = self.root()?;
                let n = format!("{}", limit.clamp(1, MAX_HISTORY));
                let r = ensure_ok("log", self.call("hist", &[&root, &n, &lit(&path)], b"")?)?;
                Ok(Response::History {
                    entries: parse::parse_history(&r.out, &path),
                })
            }
            Q::Reflog { reference, limit } => self.reflog(reference.as_deref(), limit),
            Q::Blame { path, rev } => {
                check_rel_path(&path)?;
                let root = match rev {
                    Some(_) => self.root()?,
                    None => self.worktree()?,
                };
                let rev = rev.unwrap_or_default();
                if !rev.is_empty() {
                    check_rev("revision", &rev)?;
                }
                let r = ensure_ok("blame", self.call("blame", &[&root, &rev, &path], b"")?)?;
                let (lines, truncated) = parse::parse_blame(&r.out, MAX_BLAME_LINES);
                Ok(Response::Blame { lines, truncated })
            }
            Q::Blob {
                rev,
                path,
                max_bytes,
                ..
            } => self.blob(rev.as_deref(), &path, max_bytes),
            Q::CommitTemplate => {
                let root = self.root()?;
                let r = self.call("tmpl", &[&root], b"")?;
                let mut text = String::from_utf8_lossy(&r.out).into_owned();
                while text.ends_with('\u{FFFD}') && r.out.len() == 65536 {
                    text.pop();
                }
                Ok(Response::Template {
                    text: (r.ok() && !r.out.is_empty()).then_some(text),
                })
            }
            Q::UndoInfo => {
                self.repo()?;
                Ok(Response::Undo {
                    undo: None,
                    redo: None,
                })
            }
            Q::SetGraphFilter { hidden, solo } => {
                let g = &self.repo()?.graph;
                let (snap, order) = (g.snap.clone(), g.filter.order);
                let filter = GraphFilter {
                    hidden,
                    solo,
                    order,
                };
                self.rebuild(snap, Some(filter))?;
                done(None)
            }
            Q::SetGraphOrder { order } => {
                let g = &self.repo()?.graph;
                let snap = g.snap.clone();
                let filter = GraphFilter {
                    order,
                    ..g.filter.clone()
                };
                self.rebuild(snap, Some(filter))?;
                done(None)
            }
            Q::Clone { url, dir } => self.clone_repo(id, &url, &dir),
            Q::Init { path } => {
                if path.trim().is_empty() || path.trim().starts_with('-') {
                    return Err(bad(format!("invalid directory: {path:?}")));
                }
                let r = ensure_ok("init", self.call("init", &[path.trim()], b"")?)?;
                done(first_line(&r.out))
            }
            Q::Stage { paths } => {
                check_paths(&paths)?;
                let root = self.worktree()?;
                let mut args = vec![root];
                args.extend(paths.iter().map(|p| lit(p)));
                ensure_ok("add", self.call_owned("add", &args, b"")?)?;
                done(None)
            }
            Q::Unstage { paths } => self.unstage(paths),
            Q::StageHunk {
                path,
                hunk,
                reverse,
                hunk_id,
            } => {
                self.stage_hunk(&path, hunk, reverse, hunk_id.as_deref())?;
                done(None)
            }
            Q::StageLines {
                path,
                hunk,
                lines,
                reverse,
                hunk_id,
            } => {
                self.stage_lines(&path, hunk, &lines, reverse, hunk_id.as_deref())?;
                done(None)
            }
            Q::DiscardHunk {
                path,
                hunk,
                lines,
                hunk_id,
            } => {
                self.discard_hunk(&path, hunk, lines.as_deref(), hunk_id.as_deref())?;
                done(None)
            }
            Q::Discard { paths } => {
                check_paths(&paths)?;
                let root = self.worktree()?;
                let mut args = vec![root];
                args.extend(paths.iter().map(|p| lit(p)));
                ensure_ok("checkout", self.call_owned("discard", &args, b"")?)?;
                done(None)
            }
            Q::Ignore { pattern } => {
                if pattern.trim().is_empty() || pattern.contains(['\n', '\r', '\0']) {
                    return Err(bad(format!("invalid ignore pattern: {pattern:?}")));
                }
                let root = self.worktree()?;
                let r = ensure_ok("ignore", self.call("ignore", &[&root, &pattern], b"")?)?;
                done(
                    (String::from_utf8_lossy(&r.out).trim() == "already")
                        .then(|| format!("{pattern} is already ignored")),
                )
            }
            Q::Commit {
                message,
                amend,
                sign_off,
                no_verify,
                sign,
            } => {
                let root = self.worktree()?;
                let no_edit = message.trim().is_empty();
                if no_edit && !amend {
                    return Err(bad("commit message is empty"));
                }
                let sign = match sign {
                    Some(true) => "y",
                    Some(false) => "n",
                    None => "",
                };
                let args = [
                    root,
                    flag(amend).into(),
                    flag(sign_off).into(),
                    flag(no_verify).into(),
                    flag(no_edit).into(),
                    sign.into(),
                ];
                let payload = if no_edit { &[][..] } else { message.as_bytes() };
                let r = self.stream(id, "commit", &args, payload, Some(COMMIT_TIMEOUT))?;
                let r = ensure_ok("commit", r)?;
                done(first_line(&r.out))
            }
            Q::Checkout { branch } => self.checkout(&branch),
            Q::CherryPick { sha } => self.pick(id, &sha, false),
            Q::Revert { sha } => self.pick(id, &sha, true),
            Q::Reset { target, mode } => {
                check_rev("target", &target)?;
                let root = self.root()?;
                let m = match mode {
                    ResetMode::Soft => "s",
                    ResetMode::Mixed => "m",
                    ResetMode::Hard => "h",
                };
                let r = ensure_ok("reset", self.call("reset", &[&root, &target, m], b"")?)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::Operation { action } => self.operation(id, action),
            Q::BisectStart { bad, good } => self.bisect_start(bad.as_deref(), &good),
            Q::BisectMark { mark, sha } => self.bisect_mark(mark, sha.as_deref()),
            Q::BisectReset => self.bisect_reset(),
            Q::BisectNext => self.bisect_next(),
            Q::ResolveConflict { path, side } => self.resolve(&path, side),
            Q::Rebase { onto } => {
                check_rev("branch", &onto)?;
                let root = self.worktree()?;
                let r = self.stream(id, "rebase", &[root, onto], b"", None)?;
                if !r.ok() {
                    return Err(self.conflict_or_failure("rebase", &r)?);
                }
                done(parse::summary(&r.out, &r.err))
            }
            Q::CreateTag {
                name,
                target,
                message,
            } => {
                check_rev("tag name", &name)?;
                check_rev("target", &target)?;
                let root = self.root()?;
                match message.filter(|m| !m.trim().is_empty()) {
                    Some(m) => ensure_ok(
                        "tag",
                        self.call("taga", &[&root, &name, &target], m.as_bytes())?,
                    )?,
                    None => ensure_ok("tag", self.call("tag", &[&root, &name, &target], b"")?)?,
                };
                done(None)
            }
            Q::DeleteTag { name } => {
                check_rev("tag name", &name)?;
                let root = self.root()?;
                let r = ensure_ok("tag", self.call("tagd", &[&root, &name], b"")?)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::PushTag {
                name,
                remote,
                delete,
            } => {
                check_rev("tag name", &name)?;
                let root = self.root()?;
                let remote = match remote {
                    Some(r) => {
                        check_rev("remote", &r)?;
                        r
                    }
                    None => {
                        let head = self.head_branch();
                        self.default_remote(head.as_deref())?
                    }
                };
                let refspec = if delete {
                    format!(":refs/tags/{name}")
                } else {
                    format!("refs/tags/{name}")
                };
                let r = self.stream(id, "pushref", &[root, remote, refspec], b"", None)?;
                let r = ensure_ok("push", r)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::AddRemote { name, url } => {
                check_rev("remote name", &name)?;
                parse::check_url(&url)?;
                self.remote_cmd("add", &name, &url)
            }
            Q::RemoveRemote { name } => {
                check_rev("remote name", &name)?;
                self.remote_cmd("remove", &name, "")
            }
            Q::RenameRemote { from, to } => {
                check_rev("remote name", &from)?;
                check_rev("remote name", &to)?;
                self.remote_cmd("rename", &from, &to)
            }
            Q::SetRemoteUrl { name, url } => {
                check_rev("remote name", &name)?;
                parse::check_url(&url)?;
                self.remote_cmd("set-url", &name, &url)
            }
            Q::CreateBranch {
                name,
                start,
                checkout,
            } => {
                check_rev("branch name", &name)?;
                if let Some(s) = &start {
                    check_rev("start point", s)?;
                }
                let root = self.root()?;
                let start = start.unwrap_or_default();
                let op = if checkout { "cob" } else { "br" };
                ensure_ok("branch", self.call(op, &[&root, &name, &start], b"")?)?;
                done(None)
            }
            Q::DeleteBranch { name, force } => {
                check_rev("branch name", &name)?;
                let root = self.root()?;
                let f = if force { "1" } else { "0" };
                let r = ensure_ok("branch", self.call("brdel", &[&root, &name, f], b"")?)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::RenameBranch { from, to } => {
                check_rev("branch name", &from)?;
                check_rev("branch name", &to)?;
                let root = self.root()?;
                ensure_ok("branch", self.call("brmv", &[&root, &from, &to], b"")?)?;
                done(None)
            }
            Q::FormatPatch { shas, base } => self.format_patch(&shas, base.as_deref()),
            Q::ApplyPatch { data, mode } => self.apply_patch(&data, mode),
            Q::Merge { branch, mode } => {
                check_rev("branch", &branch)?;
                let root = self.worktree()?;
                let op = match mode {
                    MergeMode::Default => "merge",
                    MergeMode::NoFf => "mergenf",
                    MergeMode::FfOnly => "mergeff",
                    MergeMode::Squash => "mergesq",
                };
                let r = self.stream(id, op, &[root, branch], b"", None)?;
                if !r.ok() {
                    return Err(self.conflict_or_failure("merge", &r)?);
                }
                done(parse::summary(&r.out, &r.err))
            }
            Q::Fetch {
                remote,
                prune,
                refspecs,
                background,
            } => {
                for s in &refspecs {
                    ratatosk_protocol::check_fetch_refspec(s)
                        .map_err(|m| err(ErrorCode::BadRequest, m))?;
                }
                let root = self.root()?;
                let remote = match remote {
                    Some(r) => {
                        check_rev("remote", &r)?;
                        r
                    }
                    None if !refspecs.is_empty() => {
                        return Err(err(
                            ErrorCode::BadRequest,
                            "a fetch with refspecs needs a remote",
                        ));
                    }
                    None => String::new(),
                };
                let flag = |on: bool| String::from(if on { "1" } else { "0" });
                let mut args = vec![root, flag(prune), flag(background), remote];
                args.extend(refspecs);
                let r = ensure_ok("fetch", self.stream(id, "fetch", &args, b"", None)?)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::Pull { mode } => {
                let root = self.worktree()?;
                let m = match mode {
                    PullMode::Default => "d",
                    PullMode::FastForwardOnly => "f",
                    PullMode::Merge => "m",
                    PullMode::Rebase => "r",
                };
                let r = self.stream(id, "pull", &[root, m.into()], b"", None)?;
                if !r.ok() {
                    return Err(self.conflict_or_failure("pull", &r)?);
                }
                done(parse::summary(&r.out, &r.err))
            }
            Q::Push {
                force,
                set_upstream,
                tags,
                branch,
            } => self.push(id, force, set_upstream, tags, branch),
            Q::DeleteRemoteBranch { remote, name } => {
                check_rev("remote", &remote)?;
                check_rev("branch name", &name)?;
                let root = self.root()?;
                let r = self.stream(id, "pushdel", &[root, remote, name], b"", None)?;
                let r = ensure_ok("push", r)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::StashSave {
                message,
                include_untracked,
                paths,
            } => {
                let root = self.worktree()?;
                let mut paths = paths.filter(|p| !p.is_empty()).unwrap_or_default();
                let mut gone = Vec::new();
                if !paths.is_empty() {
                    check_paths(&paths)?;
                    gone = self.staged_deletions(&mut paths)?;
                }
                let msg = message.filter(|m| !m.trim().is_empty()).unwrap_or_default();
                let mut args = vec![
                    root,
                    (if include_untracked { "1" } else { "0" }).into(),
                    msg,
                    (if paths.is_empty() { "" } else { "1" }).into(),
                ];
                args.extend(paths.iter().map(|p| lit(p)));
                // git finds the paths to stash in the index, where a staged
                // deletion is missing: unstage it, and the stash takes it
                // from the work tree
                let mut deleted = vec![args[0].clone()];
                deleted.extend(gone.iter().map(|p| lit(p)));
                if !gone.is_empty() {
                    ensure_ok("reset", self.call_owned("unstage", &deleted, b"")?)?;
                }
                let r = self.call_owned("stash", &args, b"")?;
                if !r.ok() && !gone.is_empty() {
                    self.call_owned("rmc", &deleted, b"")?;
                }
                let r = ensure_ok("stash", r)?;
                done(parse::summary(&r.out, &r.err))
            }
            Q::StashClear => {
                let root = self.worktree()?;
                ensure_ok("stash clear", self.call("stashclear", &[&root], b"")?)?;
                done(None)
            }
            Q::StashApply { index, sha } => self.stash_op("apply", index, sha.as_deref()),
            Q::StashPop { index, sha } => self.stash_op("pop", index, sha.as_deref()),
            Q::StashDrop { index, sha } => self.stash_op("drop", index, sha.as_deref()),
            _ => Err(unavailable()),
        }
    }

    // ── browsing ──

    fn home(&mut self) -> R<Response> {
        let r = self.call("home", &[], b"")?;
        let mut home = String::new();
        let mut dirs = Vec::new();
        let mut repos = Vec::new();
        for rec in r.out.split(|&b| b == 0).filter(|r| !r.is_empty()) {
            let s = String::from_utf8_lossy(&rec[1..]).into_owned();
            match rec[0] {
                b'h' => home = s,
                b'd' => dirs.push(s),
                b'r' => repos.push(s),
                _ => {}
            }
        }
        if home.is_empty() {
            return Err(err(ErrorCode::NotFound, "HOME is not set"));
        }
        repos.truncate(30);
        dirs.extend(repos);
        Ok(Response::Home {
            home,
            suggestions: dirs,
        })
    }

    fn list_dir(&mut self, path: &str) -> R<Response> {
        let path = path.trim();
        if path.is_empty() {
            return Err(bad("empty path"));
        }
        let r = self.call("ls", &[path], b"")?;
        if r.rc == 97 {
            return Err(err(ErrorCode::NotFound, r.message()));
        }
        let r = ensure_ok("ls", r)?;
        let mut recs = r.out.split(|&b| b == 0);
        let shown = String::from_utf8_lossy(recs.next().unwrap_or_default()).into_owned();
        let mut entries: Vec<DirEntry> = recs
            .filter(|r| r.len() > 1)
            .map(|rec| DirEntry {
                name: String::from_utf8_lossy(&rec[1..]).into_owned(),
                is_dir: rec[0] != b'f',
                is_repo: rec[0] == b'r',
            })
            .collect();
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.name.cmp(&b.name))
        });
        entries.truncate(MAX_DIR_ENTRIES);
        Ok(Response::Dir {
            path: shown,
            entries,
        })
    }

    fn scan(&mut self, path: &str, depth: u32) -> R<Response> {
        let path = path.trim();
        if path.is_empty() {
            return Err(bad("empty path"));
        }
        // a repository `depth` levels down has its .git one level further
        let max = format!("{}", depth.min(4) + 1);
        let r = self.call("scan", &[path, &max], b"")?;
        if r.rc == 97 {
            return Err(err(ErrorCode::NotFound, r.message()));
        }
        let mut paths: Vec<String> = String::from_utf8_lossy(&r.out)
            .lines()
            .filter_map(|l| l.strip_suffix("/.git").map(str::to_string))
            .collect();
        paths.sort();
        // repositories are not searched further
        let mut out: Vec<String> = Vec::new();
        for p in paths {
            if !out.iter().any(|o| p.starts_with(&format!("{o}/"))) {
                out.push(p);
            }
        }
        out.truncate(MAX_SCAN_RESULTS);
        Ok(Response::Repos { paths: out })
    }

    fn clone_repo(&mut self, id: u64, url: &str, dir: &str) -> R<Response> {
        parse::check_url(url)?;
        if dir.trim().is_empty() || dir.trim().starts_with('-') {
            return Err(bad(format!("invalid directory: {dir:?}")));
        }
        let r = self.stream(id, "clone", &[url.into(), dir.trim().into()], b"", None)?;
        if r.rc == 3 {
            return Err(bad(r.message()));
        }
        let r = ensure_ok("clone", r)?;
        Ok(Response::Done {
            summary: first_line(&r.out),
        })
    }

    // ── the open repository ──

    fn open_repo(&mut self, path: &str) -> R<Response> {
        let path = path.trim();
        if path.is_empty() {
            return Err(bad("empty path"));
        }
        let r = self.call("open", &[path], b"")?;
        if r.rc == 97 {
            return Err(err(
                ErrorCode::NotFound,
                format!("no such directory: {path}"),
            ));
        }
        let parts = r.parts();
        let get = |i: usize| parts.get(i).cloned().unwrap_or_default();
        if !get(0).ok() {
            return Err(err(
                ErrorCode::NotARepo,
                format!("not a git repository\n{path}: {}", r.message()),
            ));
        }
        let bare = get(0).text() == "true";
        let root = if bare { get(1).text() } else { get(3).text() };
        if root.is_empty() {
            return Err(err(
                ErrorCode::NotARepo,
                format!("not a git repository\n{path}: {}", r.message()),
            ));
        }
        let file_count = if bare {
            0
        } else {
            get(4).text().parse().unwrap_or(0)
        };
        let name = root
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or(&root)
            .to_string();

        // snapshot, status baseline and all commits in one round trip (the
        // rev-list runs beside the status on the server)
        let poll = self.call("pollg", &[&root], b"")?;
        let parts = poll.parts();
        let snap = repo::parse_snapshot(&parts);
        let refs_part = parts.first().cloned().unwrap_or_default();
        let mut known = Known::default();
        if let Some(rl) = parts.get(repo::SNAP_PARTS + 3).filter(|p| p.ok()) {
            known.add_revlist(&rl.data);
        }
        let filter = GraphFilter::default();
        let graph = self.build_graph(&root, snap, filter, &mut known, None)?;
        let baseline = poll_state(&parts);
        self.repo = Some(OpenRepo {
            root: root.clone(),
            bare,
            graph,
            metas: HashMap::new(),
            poll: Some(baseline),
            poll_every: POLL_MIN,
            next_poll: Instant::now() + POLL_MIN,
            known,
            refs_part,
        });
        let r = self.repo()?;
        let snap = &r.graph.snap;
        Ok(Response::Repo {
            info: RepoInfo {
                root,
                name,
                head_branch: snap
                    .head_ref
                    .as_deref()
                    .map(|h| h.strip_prefix("refs/heads/").unwrap_or(h).to_string()),
                head_sha: snap.head_id.clone(),
                commit_count: r.graph.total(),
                file_count,
                watch_mode: WATCH_MODE.into(),
                bare,
                submodules: vec![],
                lfs: None,
                order: r.graph.filter.order,
            },
        })
    }

    /// Lays out the graph for `snap`, fetching only commits `known` lacks:
    /// `rev-list <tips not known> --not <known tips>`, the old positions of
    /// moved refs first (from `old`, the previous snapshot).
    fn build_graph(
        &mut self,
        root: &str,
        snap: Snapshot,
        filter: GraphFilter,
        known: &mut Known,
        old: Option<&Snapshot>,
    ) -> io::Result<Graph> {
        // author-date order needs author times, fetched only for it
        let with_author = filter.order == GraphOrder::AuthorDate;
        if with_author && !known.with_author() {
            *known = Known::default();
        }
        let tips = repo::tips(&snap, &filter);
        let missing: Vec<&String> = tips.iter().filter(|t| !known.contains(t)).collect();
        if !missing.is_empty() {
            let mut payload = String::new();
            for t in &missing {
                payload.push_str(t);
                payload.push('\n');
            }
            let mut negatives: Vec<&str> = Vec::new();
            if let Some(old) = old {
                let now: HashSet<(&str, &str)> = snap
                    .refs
                    .iter()
                    .map(|r| (r.full.as_str(), r.id.as_str()))
                    .collect();
                negatives.extend(
                    old.refs
                        .iter()
                        .filter(|r| r.commit && !now.contains(&(r.full.as_str(), r.id.as_str())))
                        .map(|r| r.id.as_str()),
                );
                negatives.extend(old.head_id.as_deref());
            }
            let rank = |full: &str| {
                !(full.starts_with("refs/heads/") || full.starts_with("refs/remotes/"))
            };
            let mut current: Vec<&repo::RefEntry> = snap.refs.iter().filter(|r| r.commit).collect();
            current.sort_by_key(|r| rank(&r.full));
            negatives.extend(current.iter().map(|r| r.id.as_str()));
            let mut seen = HashSet::new();
            for n in negatives
                .into_iter()
                .filter(|n| known.contains(n) && seen.insert(*n))
                .take(MAX_NEGATIVES)
            {
                payload.push('^');
                payload.push_str(n);
                payload.push('\n');
            }
            let mode = if with_author { "x" } else { "t" };
            let r = self.call("revlist", &[root, mode], payload.as_bytes())?;
            if r.ok() {
                known.set_with_author(with_author);
                known.add_revlist(&r.out);
            } else {
                // a partial list would break "everything below a known commit is known"
                log::warn!("agentless: rev-list failed: {}", r.message());
            }
        }
        let g = Graph::build_known(snap, filter, known);
        // commits nothing reaches any more (rewrites, deleted branches) pile up
        if known.len() > g.total() as usize * 2 + 50_000 {
            *known = Known::default();
        }
        Ok(g)
    }

    /// Rebuilds the graph for `snap` (and a new filter) and says so.
    fn rebuild(&mut self, snap: Snapshot, filter: Option<GraphFilter>) -> io::Result<()> {
        let Some(r) = self.repo.as_ref() else {
            return Ok(());
        };
        let root = r.root.clone();
        let filter = filter.unwrap_or_else(|| r.graph.filter.clone());
        let old = r.graph.snap.clone();
        let mut known = self
            .repo
            .as_mut()
            .map(|r| std::mem::take(&mut r.known))
            .unwrap_or_default();
        let g = self.build_graph(&root, snap, filter, &mut known, Some(&old));
        if let Some(r) = self.repo.as_mut() {
            r.known = known;
        }
        let g = g?;
        let total = g.total();
        if let Some(r) = self.repo.as_mut() {
            r.graph = g;
        }
        self.out.event(Event::RefsChanged { total });
        Ok(())
    }

    fn head_branch(&self) -> Option<String> {
        self.repo
            .as_ref()?
            .graph
            .snap
            .head_ref
            .as_deref()
            .and_then(|h| h.strip_prefix("refs/heads/"))
            .map(str::to_string)
    }

    /// Fetches author lines and summaries for `shas` not loaded yet.
    fn ensure_metas(&mut self, shas: Vec<String>) -> io::Result<()> {
        let Some(r) = self.repo.as_ref() else {
            return Ok(());
        };
        let root = r.root.clone();
        let missing: Vec<String> = shas
            .into_iter()
            .filter(|s| !r.metas.contains_key(s))
            .collect();
        for chunk in missing.chunks(META_BATCH) {
            let mut payload = chunk.join("\n");
            payload.push('\n');
            let rep = self.call("show", &[&root], payload.as_bytes())?;
            let metas = repo::parse_metas(&rep.out, true);
            if let Some(r) = self.repo.as_mut() {
                r.metas.extend(metas);
            }
        }
        Ok(())
    }

    fn log(&mut self, offset: u32, limit: u32, compact: bool) -> R<Response> {
        let g = &self.repo()?.graph;
        let (start, end) = g.page_range(offset, limit);
        let shas = g.shas[start..end].to_vec();
        self.ensure_metas(shas)?;
        let r = self.repo()?;
        let (rows, lane_colors) = r.graph.page(offset, limit, compact, &r.metas);
        Ok(Response::Log {
            total: r.graph.total(),
            offset,
            rows,
            lane_colors,
        })
    }

    fn search(&mut self, query: &str, limit: u32) -> R<Response> {
        let r = self.repo()?;
        let complete = r.graph.shas.iter().all(|s| r.metas.contains_key(s));
        let hex_only =
            query.trim().len() >= 4 && query.trim().bytes().all(|b| b.is_ascii_hexdigit());
        if !complete && !(hex_only && query.trim().len() >= 40) {
            // every message once, over the graph's tips (one long round trip)
            let root = r.root.clone();
            let tips = repo::tips(&r.graph.snap, &r.graph.filter);
            let mut payload = tips.join("\n");
            payload.push('\n');
            let rep = self.call("meta", &[&root], payload.as_bytes())?;
            let metas = repo::parse_metas(&rep.out, false);
            if let Some(r) = self.repo.as_mut() {
                for (sha, m) in metas {
                    // keep entries that already have the author time
                    r.metas.entry(sha).or_insert(m);
                }
            }
        }
        let r = self.repo()?;
        Ok(Response::SearchHits {
            rows: r.graph.search(query, limit, &r.metas),
        })
    }

    /// `SearchCode`, over the same tips as `ratatosk serve` but with a shorter
    /// time budget ([`SEARCH_BUDGET`]).
    #[allow(clippy::too_many_arguments)]
    fn search_code(
        &mut self,
        id: u64,
        query: &str,
        regex: bool,
        ignore_case: bool,
        path: Option<&str>,
        limit: u32,
        all_refs: bool,
    ) -> R<Response> {
        check_code_query(query).map_err(bad)?;
        let path = path.filter(|p| !p.is_empty());
        if let Some(p) = path {
            check_rel_path(p)?;
        }
        let r = self.repo()?;
        let tips = match all_refs {
            // git names every ref itself; only HEAD has to be given
            true => r.graph.snap.head_id.iter().cloned().collect(),
            false => repo::tips(&r.graph.snap, &r.graph.filter),
        };
        let root = r.root.clone();
        let limit = limit.clamp(1, CODE_SEARCH_MAX) as usize;
        let (mut hits, mut timed_out) = (Vec::new(), false);
        // no revisions on stdin would make `git log` fall back to HEAD
        if !tips.is_empty() || all_refs {
            let mut input = tips.join("\n");
            input.push('\n');
            if tips.is_empty() {
                input.clear();
            }
            let args: [&[u8]; 7] = [
                root.as_bytes(),
                if regex { b"g" } else { b"s" },
                flag(ignore_case).as_bytes(),
                query.as_bytes(),
                &(limit + 1).to_string().into_bytes(),
                &path.map(lit).unwrap_or_default().into_bytes(),
                flag(all_refs).as_bytes(),
            ];
            let (reply, late) = self.lp.stream(
                id,
                "pickaxe",
                &args,
                input.as_bytes(),
                Some(SEARCH_BUDGET),
                &mut |_| {},
            )?;
            if !late && !reply.ok() {
                return Err(git_failed("log", &reply));
            }
            hits = parse_code_hits(&reply.out);
            timed_out = late;
        }
        let truncated = timed_out || hits.len() > limit;
        hits.truncate(limit);
        Ok(Response::SearchCodeHits {
            hits,
            truncated,
            timed_out,
            all_refs,
        })
    }

    fn commit_detail(&mut self, sha: &str) -> R<CommitDetail> {
        let sha = sha.trim().to_ascii_lowercase();
        if !repo::is_hex_id(&sha) {
            return Err(bad(format!("expected a full commit id, got {sha:?}")));
        }
        let root = self.root()?;
        let r = self.call("detail", &[&root, &sha], b"")?;
        let parts = r.parts();
        let head = parts.first().cloned().unwrap_or_default();
        if !head.ok() || head.data.is_empty() {
            return Err(err(ErrorCode::NotFound, format!("no such commit: {sha}")));
        }
        let f: Vec<&[u8]> = head.data.splitn(8, |&b| b == 0).collect();
        let s =
            |i: usize| String::from_utf8_lossy(f.get(i).copied().unwrap_or_default()).into_owned();
        let num = |i: usize| s(i).trim().parse::<i64>().unwrap_or(0);
        let mut message = s(7);
        while message.ends_with('\n') {
            message.pop();
        }
        if message.len() > MAX_MESSAGE {
            let mut cut = MAX_MESSAGE;
            while !message.is_char_boundary(cut) {
                cut -= 1;
            }
            message.truncate(cut);
            message.push('…');
        }
        let tree = parts.get(1).cloned().unwrap_or_default();
        if !tree.ok() {
            return Err(err(
                ErrorCode::GitFailed,
                format!("git diff-tree failed\n{}", r.message()),
            ));
        }
        let mut files = parse::parse_raw_numstat(&tree.data);
        let files_truncated = files.len() > MAX_DETAIL_FILES;
        files.truncate(MAX_DETAIL_FILES);
        Ok(CommitDetail {
            sha: s(0).trim().to_string(),
            parents: s(1).split_whitespace().map(str::to_string).collect(),
            author: s(2).trim().to_string(),
            email: s(3).trim().to_string(),
            time: num(4),
            committer: s(5).trim().to_string(),
            commit_time: num(6),
            message,
            files,
            files_truncated,
            signature: None,
        })
    }

    fn status(&mut self) -> R<Status> {
        let root = self.worktree()?;
        let r = self.call("status", &[&root], b"")?;
        let parts = r.parts();
        let get = |i: usize| parts.get(i).cloned().unwrap_or_default();
        if !get(0).ok() {
            return Err(git_failed("status", &r));
        }
        let mut p = parse::parse_porcelain(&get(0).data);
        let unstaged = if get(1).ok() {
            parse::parse_numstat(&get(1).data)
        } else {
            HashMap::new()
        };
        let staged = if get(2).ok() {
            parse::parse_numstat(&get(2).data)
        } else {
            HashMap::new()
        };
        for f in &mut p.staged {
            if let Some(&(a, r)) = staged.get(&f.path) {
                (f.added, f.removed) = (a, r);
            }
        }
        for f in &mut p.unstaged {
            if f.kind != ChangeKind::Untracked {
                if let Some(&(a, r)) = unstaged.get(&f.path) {
                    (f.added, f.removed) = (a, r);
                }
            }
        }
        for list in [&mut p.staged, &mut p.unstaged] {
            list.truncate(MAX_STATUS_ENTRIES);
        }
        let markers = String::from_utf8_lossy(&get(3).data).into_owned();
        let bisect = if markers.lines().any(|l| l == "BISECT_LOG") {
            Some(Box::new(self.bisect_state(&root)?.0))
        } else {
            None
        };
        Ok(Status {
            branch: p.branch,
            upstream: p.upstream,
            ahead: p.ahead,
            behind: p.behind,
            staged: p.staged,
            unstaged: p.unstaged,
            operation: parse::operation(&markers),
            squash: parse::squash_pending(&markers),
            bisect,
        })
    }

    fn compare(&mut self, from: &str, to: Option<&str>) -> R<Response> {
        check_rev("revision", from)?;
        if let Some(t) = to {
            check_rev("revision", t)?;
        }
        let root = match to {
            Some(_) => self.root()?,
            None => self.worktree()?,
        };
        let r = ensure_ok(
            "diff",
            self.call("cmp", &[&root, from, to.unwrap_or("")], b"")?,
        )?;
        let mut files = parse::parse_raw_numstat(&r.out);
        let truncated = files.len() > MAX_COMPARE_FILES;
        files.truncate(MAX_COMPARE_FILES);
        Ok(Response::Compare { files, truncated })
    }

    fn reflog(&mut self, reference: Option<&str>, limit: u32) -> R<Response> {
        let full = reflog_ref(reference).ok_or_else(|| bad("invalid reference"))?;
        let root = self.root()?;
        let n = format!("{}", limit.clamp(1, MAX_REFLOG));
        let r = ensure_ok("log", self.call("reflog", &[&root, &full, &n], b"")?)?;
        let mut entries = parse_reflog(&r.out, reference.unwrap_or("HEAD"));
        if !entries.is_empty() {
            let shas: String = entries.iter().map(|e| format!("{}\n", e.sha)).collect();
            let max = MAX_REFLOG_LOST.to_string();
            let lost = self.call("lost", &[&root, &max], shas.as_bytes())?;
            mark_lost(&mut entries, &ensure_ok("rev-list", lost)?.out);
        }
        Ok(Response::Reflog { entries })
    }

    fn blob(&mut self, rev: Option<&str>, path: &str, max_bytes: u32) -> R<Response> {
        check_rel_path(path)?;
        let max = format!("{}", max_bytes.min(MAX_BLOB_BYTES));
        let r = match rev {
            None => {
                let root = self.worktree()?;
                let r = self.call("wtblob", &[&root, path, &max], b"")?;
                match r.rc {
                    4 => {
                        return Err(err(
                            ErrorCode::NotFound,
                            format!("cannot read file\n{path}"),
                        ))
                    }
                    5 => {
                        return Err(bad(format!(
                            "{path} is a symlink or points outside the repository"
                        )))
                    }
                    _ => r,
                }
            }
            Some(rev) => {
                let object = match rev {
                    ":" => format!(":{path}"),
                    ":1" | ":2" | ":3" => format!("{rev}:{path}"),
                    _ => {
                        check_rev("revision", rev)?;
                        format!("{rev}:{path}")
                    }
                };
                let root = self.root()?;
                self.call("blob", &[&root, &object, &max], b"")?
            }
        };
        let parts = r.parts();
        let size_part = parts.first().cloned().unwrap_or_default();
        if !size_part.ok() {
            return Err(err(
                ErrorCode::NotFound,
                format!("no such file\n{}", r.message()),
            ));
        }
        let size: u64 = size_part.text().parse().unwrap_or(0);
        let data = parts.get(1).cloned().unwrap_or_default().data;
        let truncated = size > data.len() as u64;
        Ok(Response::Blob {
            data: parse::base64(&data),
            size,
            truncated,
            lfs: None,
        })
    }

    // ── diffs and staging ──

    fn raw_diff(&mut self, target: &DiffTarget, path: &str, ws: bool) -> R<RawDiff> {
        check_rel_path(path)?;
        let w = if ws { "1" } else { "0" };
        match target {
            DiffTarget::Unstaged => {
                let root = self.worktree()?;
                let r = self.call("diffw", &[&root, w, path], b"")?;
                match r.rc {
                    3 => {
                        return Err(bad(format!(
                            "{path} is a directory (probably a nested repository); it has no diff"
                        )))
                    }
                    4 => return Err(err(ErrorCode::NotFound, format!("no such file\n{path}"))),
                    _ => {}
                }
                let nl = r
                    .out
                    .iter()
                    .position(|&b| b == b'\n')
                    .unwrap_or(r.out.len());
                let kind = r.out[..nl].to_vec();
                let part = parse_parts(r.out.get(nl + 1..).unwrap_or_default())
                    .into_iter()
                    .next()
                    .unwrap_or(Part {
                        rc: r.rc,
                        data: vec![],
                    });
                let lenient = kind != b"t"; // --no-index and -2 exit 1 on differences
                if part.rc != 0 && !(lenient && part.rc == 1) {
                    return Err(git_failed(
                        "diff",
                        &Reply {
                            rc: part.rc,
                            out: vec![],
                            err: r.err,
                        },
                    ));
                }
                Ok(RawDiff {
                    bytes: part.data,
                    old_path: None,
                    unmerged: kind == b"c",
                    untracked: kind == b"u",
                })
            }
            DiffTarget::Staged => {
                let root = self.worktree()?;
                self.range_diff(&root, "c", "", "", path, ws)
            }
            DiffTarget::Commit { sha } => {
                let sha = sha.trim();
                if !sha.bytes().all(|b| b.is_ascii_hexdigit()) || sha.len() < 4 {
                    return Err(bad(format!("not a commit id: {sha}")));
                }
                let root = self.root()?;
                self.range_diff(&root, "k", sha, "", path, ws)
            }
            DiffTarget::Range { from, to } => {
                check_rev("revision", from)?;
                match to {
                    Some(to) => {
                        check_rev("revision", to)?;
                        let root = self.root()?;
                        self.range_diff(&root, "R", from, to, path, ws)
                    }
                    None => {
                        let root = self.worktree()?;
                        self.range_diff(&root, "r", from, "", path, ws)
                    }
                }
            }
        }
    }

    fn renames(&mut self, root: &str, kind: &str, a: &str, b: &str) -> R<HashMap<String, String>> {
        let r = self.call("names", &[root, kind, a, b], b"")?;
        Ok(if r.ok() {
            parse::parse_renames(&r.out)
        } else {
            HashMap::new()
        })
    }

    fn range_diff(
        &mut self,
        root: &str,
        kind: &str,
        a: &str,
        b: &str,
        path: &str,
        ws: bool,
    ) -> R<RawDiff> {
        let old = self.renames(root, kind, a, b)?.remove(path);
        let w = if ws { "1" } else { "0" };
        let old_arg = old.clone().unwrap_or_default();
        let r = self.call("diffr", &[root, kind, a, b, w, path, &old_arg], b"")?;
        let r = ensure_ok("diff", r)?;
        Ok(RawDiff {
            bytes: r.out,
            old_path: old,
            unmerged: false,
            untracked: false,
        })
    }

    fn file_diff(&mut self, target: &DiffTarget, path: &str, ws: bool) -> R<FileDiff> {
        let raw = self.raw_diff(target, path, ws)?;
        let mut p = parse::parse(&raw.bytes, Some(parse::MAX_LINES));
        for h in &mut p.hunks {
            if ws {
                h.id = format!("{}{}", parse::WS_ID_PREFIX, h.id);
            }
            if ws || raw.unmerged {
                h.complete = false;
            }
        }
        Ok(FileDiff {
            path: path.to_string(),
            old_path: raw.old_path,
            binary: p.binary,
            truncated: p.truncated,
            hunks: p.hunks,
            lfs: false,
        })
    }

    fn current_hunk(
        &mut self,
        target: &DiffTarget,
        path: &str,
        hunk: u32,
        hunk_id: Option<&str>,
    ) -> R<(Parsed, RawDiff)> {
        if hunk_id.is_some_and(|id| id.starts_with(parse::WS_ID_PREFIX)) {
            return Err(bad("Turn off ignore-whitespace to stage or discard hunks."));
        }
        let raw = self.raw_diff(target, path, false)?;
        if raw.unmerged {
            return Err(bad(format!(
                "{path} has conflicts; resolve it (take a side or stage the whole file) first"
            )));
        }
        let p = parse::parse(&raw.bytes, None);
        if p.binary {
            return Err(bad(format!("{path} is binary; stage the whole file")));
        }
        if p.multi_section {
            return Err(bad(format!(
                "{path} changed type (file and symlink); stage the whole file"
            )));
        }
        if p.header_only() && p.has_mode_change() {
            return Err(bad(format!(
                "only the file mode of {path} changed; stage the whole file"
            )));
        }
        let stale = || err(ErrorCode::Conflict, parse::STALE_DIFF);
        let Some(h) = p.hunks.get(hunk as usize) else {
            return Err(match hunk_id {
                Some(_) => stale(),
                None => err(ErrorCode::NotFound, format!("no hunk {hunk} in {path}")),
            });
        };
        if hunk_id.is_some_and(|id| id != h.id) {
            return Err(stale());
        }
        if !h.complete || p.raw_hunks[hunk as usize].is_none() {
            return Err(bad(format!(
                "hunk {hunk} of {path} is incomplete and cannot be staged"
            )));
        }
        Ok((p, raw))
    }

    fn apply(&mut self, patch: &[u8], cached: bool, reverse: bool, recount: bool) -> R<()> {
        let root = self.worktree()?;
        let f = |b: bool| if b { "1" } else { "0" };
        let r = self.call("apply", &[&root, f(cached), f(reverse), f(recount)], patch)?;
        ensure_ok("apply", r)?;
        Ok(())
    }

    fn stage_hunk(&mut self, path: &str, hunk: u32, reverse: bool, hunk_id: Option<&str>) -> R<()> {
        check_rel_path(path)?;
        let target = if reverse {
            DiffTarget::Staged
        } else {
            DiffTarget::Unstaged
        };
        let (p, raw) = self.current_hunk(&target, path, hunk, hunk_id)?;
        if raw.untracked {
            // an untracked file is one all-added hunk; staging it adds the file
            let root = self.worktree()?;
            ensure_ok("add", self.call("addp", &[&root, &lit(path)], b"")?)?;
            return Ok(());
        }
        let patch = parse::hunk_patch(&p, path, hunk as usize)
            .ok_or_else(|| bad(format!("no complete hunk {hunk} in {path}")))?;
        self.apply(&patch, true, reverse, false)
    }

    fn stage_lines(
        &mut self,
        path: &str,
        hunk: u32,
        lines: &[u32],
        reverse: bool,
        hunk_id: Option<&str>,
    ) -> R<()> {
        check_rel_path(path)?;
        let target = if reverse {
            DiffTarget::Staged
        } else {
            DiffTarget::Unstaged
        };
        let (mut p, raw) = self.current_hunk(&target, path, hunk, hunk_id)?;
        let mut intent_added = false;
        if raw.untracked {
            // an intent-to-add entry turns the file into an ordinary diff
            let root = self.worktree()?;
            ensure_ok("add", self.call("addn", &[&root, &lit(path)], b"")?)?;
            intent_added = true;
            match self.current_hunk(&target, path, hunk, None) {
                Ok((q, _)) => p = q,
                Err(e) => {
                    let _ = self.call("rmc", &[&root, &lit(path)], b"")?;
                    return Err(e);
                }
            }
        }
        let keep = if reverse {
            Keep::Reverse
        } else {
            Keep::Forward
        };
        let result = parse::lines_patch(&p, path, hunk as usize, lines, keep)
            .map_err(Fail::Rpc)
            .and_then(|patch| self.apply(&patch, true, reverse, true));
        if result.is_err() && intent_added {
            let root = self.worktree()?;
            let _ = self.call("rmc", &[&root, &lit(path)], b"")?;
        }
        result
    }

    fn discard_hunk(
        &mut self,
        path: &str,
        hunk: u32,
        lines: Option<&[u32]>,
        hunk_id: Option<&str>,
    ) -> R<()> {
        check_rel_path(path)?;
        let (p, raw) = self.current_hunk(&DiffTarget::Unstaged, path, hunk, hunk_id)?;
        if raw.untracked {
            if lines.is_some() {
                return Err(bad(format!(
                    "{path} is untracked; discard the whole file instead of single lines"
                )));
            }
            let root = self.worktree()?;
            ensure_ok("clean", self.call("cleanf", &[&root, &lit(path)], b"")?)?;
            return Ok(());
        }
        let (patch, recount) = match lines {
            Some(sel) => (
                parse::lines_patch(&p, path, hunk as usize, sel, Keep::Reverse)?,
                true,
            ),
            None => (
                parse::hunk_patch(&p, path, hunk as usize)
                    .ok_or_else(|| bad(format!("no complete hunk {hunk} in {path}")))?,
                false,
            ),
        };
        self.apply(&patch, false, true, recount)?;
        if parse::creates_file(&patch) {
            let root = self.worktree()?;
            ensure_ok("rm", self.call("rmc", &[&root, &lit(path)], b"")?)?;
        }
        Ok(())
    }

    /// The staged deletions among `paths`. A staged rename is one row under
    /// its new path; its old path is added to both lists.
    fn staged_deletions(&mut self, paths: &mut Vec<String>) -> R<Vec<String>> {
        let mut gone = Vec::new();
        for f in self.status()?.staged {
            if !paths.contains(&f.path) {
                continue;
            }
            match f.kind {
                ChangeKind::Deleted => gone.push(f.path),
                ChangeKind::Renamed => {
                    paths.extend(f.old_path.clone());
                    gone.extend(f.old_path);
                }
                _ => {}
            }
        }
        Ok(gone)
    }

    fn unstage(&mut self, mut paths: Vec<String>) -> R<Response> {
        check_paths(&paths)?;
        let root = self.worktree()?;
        // a staged rename is one row; unstaging it also unstages the old path
        let renames = self.renames(&root, "c", "", "")?;
        let sources: Vec<String> = paths
            .iter()
            .filter_map(|p| renames.get(p).cloned())
            .collect();
        paths.extend(sources);
        let mut args = vec![root];
        args.extend(paths.iter().map(|p| lit(p)));
        ensure_ok("reset", self.call_owned("unstage", &args, b"")?)?;
        Ok(Response::Done { summary: None })
    }

    // ── history-changing operations ──

    fn conflict_or_failure(&mut self, what: &str, r: &Reply) -> R<Fail> {
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&r.out),
            String::from_utf8_lossy(&r.err)
        );
        let lower = text.to_lowercase();
        let mut conflict = text.contains("CONFLICT")
            || text.contains("Automatic merge failed")
            || text.contains("could not apply")
            || lower.contains("unmerged files")
            || lower.contains("needs merge")
            || lower.contains("fix conflicts");
        if !conflict && lower.contains("conflict") {
            let root = self.root()?;
            let st = self.call("opst", &[&root], b"")?;
            conflict = !String::from_utf8_lossy(&st.out).trim().is_empty();
        }
        Ok(if conflict {
            err(
                ErrorCode::Conflict,
                format!("git {what} stopped on conflicts\n{}", text.trim()),
            )
        } else {
            git_failed(what, r)
        })
    }

    fn checkout(&mut self, branch: &str) -> R<Response> {
        check_rev("branch", branch)?;
        let root = self.worktree()?;
        let g = &self.repo()?.graph;
        let has = |full: &str| g.snap.refs.iter().any(|e| e.full == full);
        let (op, args): (&str, Vec<String>) = if has(&format!("refs/heads/{branch}")) {
            ("co", vec![root, branch.into()])
        } else if has(&format!("refs/remotes/{branch}")) {
            let remote = g
                .refs
                .remotes
                .iter()
                .filter(|rm| branch.starts_with(&format!("{}/", rm.name)))
                .max_by_key(|rm| rm.name.len())
                .map(|rm| rm.name.clone())
                .unwrap_or_else(|| branch.split('/').next().unwrap_or_default().to_string());
            let local = branch[remote.len() + 1..].to_string();
            check_rev("branch", &local)?;
            if has(&format!("refs/heads/{local}")) {
                ("co", vec![root, local])
            } else {
                ("cotrack", vec![root, local, branch.into()])
            }
        } else {
            ("co", vec![root, branch.into()])
        };
        let r = ensure_ok("checkout", self.call_owned(op, &args, b"")?)?;
        Ok(Response::Done {
            summary: parse::summary(&r.out, &r.err),
        })
    }

    fn pick(&mut self, id: u64, sha: &str, revert: bool) -> R<Response> {
        check_rev("commit", sha)?;
        let root = self.worktree()?;
        let what = if revert { "revert" } else { "cherry-pick" };
        let r = self.stream(
            id,
            "pick",
            &[root, sha.into(), (if revert { "1" } else { "0" }).into()],
            b"",
            None,
        )?;
        if !r.ok() {
            return Err(self.conflict_or_failure(what, &r)?);
        }
        Ok(Response::Done {
            summary: parse::summary(&r.out, &r.err),
        })
    }

    fn operation(&mut self, id: u64, action: OperationAction) -> R<Response> {
        let root = self.worktree()?;
        let st = self.call("opst", &[&root], b"")?;
        let markers = String::from_utf8_lossy(&st.out).into_owned();
        if action == OperationAction::Abort && parse::squash_pending(&markers) {
            let r = ensure_ok("reset", self.call("sqabort", &[&root], b"")?)?;
            return Ok(Response::Done {
                summary: parse::summary(&r.out, &r.err),
            });
        }
        let op = parse::operation(&markers).ok_or_else(|| {
            bad("nothing in progress: no merge, rebase, cherry-pick or revert to finish")
        })?;
        let verb = match action {
            OperationAction::Abort => "abort",
            OperationAction::Continue => "continue",
            OperationAction::Skip => "skip",
        };
        match (op.as_str(), action) {
            ("merge", OperationAction::Skip) => {
                return Err(bad("a merge cannot be skipped; abort or continue it"))
            }
            ("merge" | "rebase" | "cherry-pick" | "revert" | "am", _) => {}
            ("bisect", OperationAction::Abort) => {}
            _ => return Err(bad(format!("cannot {verb} a {op} from here"))),
        }
        let r = self.stream(id, "oper", &[root, op.clone(), verb.into()], b"", None)?;
        if !r.ok() {
            return Err(self.conflict_or_failure(&op, &r)?);
        }
        Ok(Response::Done {
            summary: parse::summary(&r.out, &r.err),
        })
    }

    // ── patches (the server's are in `crates/server/src/patch.rs`) ──

    fn format_patch(&mut self, shas: &[String], base: Option<&str>) -> R<Response> {
        let root = self.root()?;
        let tip = shas.first().ok_or_else(|| bad("no commits given"))?.clone();
        for s in shas {
            check_rev("commit", s)?;
        }
        if shas.len() > 500 {
            return Err(bad("more than 500 commits"));
        }
        let (data, commits) = match base {
            Some(base) => {
                check_rev("base", base)?;
                if shas.len() != 1 {
                    return Err(bad("a range has one tip"));
                }
                let range = format!("{base}..{tip}");
                let n = ensure_ok("rev-list", self.call("fpcount", &[&root, &range], b"")?)?;
                let n: u32 = String::from_utf8_lossy(&n.out).trim().parse().unwrap_or(0);
                if n == 0 {
                    return Err(bad("there are no commits to export"));
                }
                if n > 500 {
                    return Err(bad("more than 500 commits"));
                }
                let r = self.call("fpatchr", &[&root, &range], b"")?;
                (ensure_ok("format-patch", r)?.out, n)
            }
            None => {
                let mut args = vec![root.clone()];
                args.extend(shas.iter().cloned());
                let r = self.call_owned("fpatch", &args, b"")?;
                if r.rc == 3 {
                    return Err(bad(r.message()));
                }
                (ensure_ok("format-patch", r)?.out, shas.len() as u32)
            }
        };
        if data.len() > MAX_PATCH {
            return Err(bad(format!(
                "the patch is larger than {} MB",
                MAX_PATCH / (1024 * 1024)
            )));
        }
        let r = ensure_ok("log", self.call("fpname", &[&root, &tip], b"")?)?;
        let text = String::from_utf8_lossy(&r.out).into_owned();
        let (short, subject) = text.trim().split_once('\0').unwrap_or((text.trim(), ""));
        let name = if commits == 1 {
            let subject: String = subject.chars().take(52).collect();
            let subject = if subject.is_empty() { short } else { &subject };
            format!("0001-{subject}.patch")
        } else {
            format!("{commits}-patches-{short}.patch")
        };
        Ok(Response::Patch {
            name,
            data: parse::base64(&data),
            commits,
        })
    }

    fn apply_patch(&mut self, data: &str, mode: PatchMode) -> R<Response> {
        let root = self.worktree()?;
        let too_big = || {
            bad(format!(
                "the patch is larger than {} MB",
                MAX_PATCH / (1024 * 1024)
            ))
        };
        if data.len() > MAX_PATCH / 3 * 4 + MAX_PATCH / 16 {
            return Err(too_big());
        }
        let patch = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
            .map_err(|_| bad("content is not valid base64"))?;
        if patch.len() > MAX_PATCH {
            return Err(too_big());
        }
        if patch.iter().all(u8::is_ascii_whitespace) {
            return Err(bad("the patch is empty"));
        }
        if mode == PatchMode::Apply {
            let r = self.call("wapply", &[&root], &patch)?;
            ensure_ok("apply", r)?;
            return Ok(Response::Done { summary: None });
        }
        let st = self.call("opst", &[&root], b"")?;
        if let Some(op) = parse::operation(&String::from_utf8_lossy(&st.out)) {
            return Err(bad(format!(
                "a {op} is in progress; finish or abort it first"
            )));
        }
        if !is_mail_patch(&patch) {
            return Err(bad("the patch has no commit information (not mail format)"));
        }
        let r = self.call("am", &[&root], &patch)?;
        if r.rc == 3 {
            return Err(bad(r.message()));
        }
        if !r.ok() {
            let st = self.call("opst", &[&root], b"")?;
            if parse::operation(&String::from_utf8_lossy(&st.out)).as_deref() == Some("am") {
                let text = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&r.out),
                    String::from_utf8_lossy(&r.err)
                );
                return Err(err(
                    ErrorCode::Conflict,
                    format!("git am stopped\n{}", text.trim()),
                ));
            }
            return Err(git_failed("am", &r));
        }
        Ok(Response::Done { summary: None })
    }

    // ── bisect (the parsing is the server's: `ratatosk_server::bisect`) ──

    /// The bisect in progress and the text of `BISECT_TERMS`.
    fn bisect_state(&mut self, root: &str) -> R<(BisectState, String)> {
        let r = self.call("bisectst", &[root], b"")?;
        let part: Vec<String> = r
            .parts()
            .iter()
            .map(|p| {
                if p.ok() {
                    String::from_utf8_lossy(&p.data).into_owned()
                } else {
                    String::new()
                }
            })
            .collect();
        let get = |i: usize| part.get(i).map(String::as_str).unwrap_or_default();
        let mut s = bisect::parse(&bisect::Raw {
            start: get(0),
            terms: get(1),
            log: get(2),
            refs: get(3),
            head: get(4),
        });
        let terms = get(1).to_string();
        if bisect::wants_counts(&s) {
            let mut args = vec![root.to_string()];
            args.extend(s.bad.clone());
            args.extend(s.good.iter().cloned());
            let r = self.call_owned("bisectn", &args, b"")?;
            if r.ok() {
                let vars = String::from_utf8_lossy(&r.out).into_owned();
                (s.remaining, s.steps) = bisect::parse_vars(&vars);
                if bisect::wants_candidates(&vars) {
                    let r = self.call_owned("bisectc", &args, b"")?;
                    let list = bisect::parse_candidates(&String::from_utf8_lossy(&r.out));
                    s.candidates = (r.ok() && !list.is_empty()).then_some(list);
                }
            }
        }
        Ok((s, terms))
    }

    fn bisecting(&mut self, root: &str) -> R<bool> {
        let st = self.call("opst", &[root], b"")?;
        Ok(String::from_utf8_lossy(&st.out)
            .lines()
            .any(|l| l == "BISECT_LOG"))
    }

    fn commit_of(&mut self, root: &str, rev: &str) -> R<String> {
        check_rev("commit", rev)?;
        let spec = format!("{rev}^{{commit}}");
        let r = ensure_ok("rev-parse", self.call("revp", &[root, &spec], b"")?)?;
        Ok(String::from_utf8_lossy(&r.out).trim().to_string())
    }

    fn is_ancestor(&mut self, root: &str, a: &str, b: &str) -> R<bool> {
        Ok(self.call("bisectanc", &[root, a, b], b"")?.ok())
    }

    fn require_clean(&mut self) -> R<()> {
        let st = self.status()?;
        if st.staged.is_empty() && st.unstaged.iter().all(|f| f.kind == ChangeKind::Untracked) {
            Ok(())
        } else {
            Err(bisect::dirty_error().into())
        }
    }

    fn bisect_start(&mut self, bad_rev: Option<&str>, good_revs: &[String]) -> R<Response> {
        let root = self.worktree()?;
        let st = self.call("opst", &[&root], b"")?;
        if let Some(op) = parse::operation(&String::from_utf8_lossy(&st.out)) {
            return Err(bisect::busy_error(&op).into());
        }
        if bad_rev.is_none() && good_revs.is_empty() {
            return Err(bad("name a bad or a good commit to start with"));
        }
        let first = match bad_rev {
            Some(r) => Some(self.commit_of(&root, r)?),
            None => None,
        };
        let mut good = Vec::new();
        for r in good_revs {
            let sha = self.commit_of(&root, r)?;
            if let Some(b) = &first {
                if self.is_ancestor(&root, b, &sha)? {
                    return Err(bisect::order_error().into());
                }
            }
            good.push(sha);
        }
        self.require_clean()?;
        let mut args = vec![root.clone(), "start".to_string()];
        if let Some(b) = &first {
            args.push(b.clone());
            args.extend(good.iter().cloned());
        }
        let mut r = self.call_owned("bisect", &args, b"")?;
        if r.ok() && first.is_none() {
            for g in &good {
                r = self.call("bisect", &[&root, "mark", "good", g], b"")?;
                if !r.ok() {
                    break;
                }
            }
        }
        if !r.ok() {
            // leave nothing half started
            self.call("bisect", &[&root, "reset"], b"")?;
            return Err(git_failed("bisect", &r));
        }
        Ok(Response::Done { summary: None })
    }

    fn bisect_mark(&mut self, mark: BisectMarkKind, sha: Option<&str>) -> R<Response> {
        let root = self.worktree()?;
        if !self.bisecting(&root)? {
            return Err(bisect::not_bisecting().into());
        }
        let (before, terms) = self.bisect_state(&root)?;
        let sha = self.commit_of(&root, sha.unwrap_or("HEAD"))?;
        match mark {
            BisectMarkKind::Good => {
                if let Some(b) = &before.bad {
                    if self.is_ancestor(&root, b, &sha)? {
                        return Err(bisect::order_error().into());
                    }
                }
            }
            BisectMarkKind::Bad => {
                for g in &before.good {
                    if self.is_ancestor(&root, &sha, g)? {
                        return Err(bisect::order_error().into());
                    }
                }
            }
            BisectMarkKind::Skip => {}
        }
        if before.bad.is_none() || before.good.is_empty() {
            self.require_clean()?;
        }
        let word = bisect::mark_word(mark, &terms);
        let r = self.call("bisect", &[&root, "mark", &word, &sha], b"")?;
        if !r.ok() && self.bisect_state(&root)?.0.suspects.is_empty() {
            return Err(git_failed("bisect", &r));
        }
        Ok(Response::Done { summary: None })
    }

    fn bisect_next(&mut self) -> R<Response> {
        let root = self.worktree()?;
        if !self.bisecting(&root)? {
            return Err(bisect::not_bisecting().into());
        }
        let r = self.call("bisect", &[&root, "next"], b"")?;
        if !r.ok() && self.bisect_state(&root)?.0.suspects.is_empty() {
            return Err(git_failed("bisect", &r));
        }
        Ok(Response::Done { summary: None })
    }

    fn bisect_reset(&mut self) -> R<Response> {
        let root = self.worktree()?;
        if !self.bisecting(&root)? {
            return Err(bisect::not_bisecting().into());
        }
        ensure_ok("bisect reset", self.call("bisect", &[&root, "reset"], b"")?)?;
        Ok(Response::Done { summary: None })
    }

    fn resolve(&mut self, path: &str, side: ConflictSide) -> R<Response> {
        check_rel_path(path)?;
        let root = self.worktree()?;
        let r = ensure_ok("ls-files", self.call("lsu", &[&root, &lit(path)], b"")?)?;
        let stages: HashSet<u8> = r
            .out
            .split(|&b| b == 0)
            .filter_map(|rec| {
                let tab = rec.iter().position(|&b| b == b'\t')?;
                rec[..tab]
                    .split(|&b| b == b' ')
                    .nth(2)
                    .and_then(|s| s.first().copied())
            })
            .collect();
        if stages.is_empty() {
            return Err(bad(format!("{path} has no conflict")));
        }
        let (want, name) = match side {
            ConflictSide::Ours => (b'2', "ours"),
            ConflictSide::Theirs => (b'3', "theirs"),
        };
        if stages.contains(&want) {
            ensure_ok(
                "checkout",
                self.call("take", &[&root, name, &lit(path)], b"")?,
            )?;
            Ok(Response::Done {
                summary: Some(format!("{path}: took {name}")),
            })
        } else {
            ensure_ok("rm", self.call("rm", &[&root, &lit(path)], b"")?)?;
            Ok(Response::Done {
                summary: Some(format!("{path}: deleted ({name} side removed it)")),
            })
        }
    }

    // ── remotes ──

    fn config(&mut self, key: &str) -> R<Option<String>> {
        let root = self.root()?;
        let r = self.call("cfg", &[&root, key], b"")?;
        Ok(r.ok()
            .then(|| String::from_utf8_lossy(&r.out).trim().to_string())
            .filter(|s| !s.is_empty()))
    }

    fn remote_names(&mut self) -> R<Vec<String>> {
        let root = self.root()?;
        let r = self.call("remotes", &[&root], b"")?;
        Ok(if r.ok() {
            String::from_utf8_lossy(&r.out)
                .lines()
                .map(str::to_string)
                .collect()
        } else {
            Vec::new()
        })
    }

    /// Configured push remote, the branch's remote, else origin, else the only one.
    fn default_remote(&mut self, branch: Option<&str>) -> R<String> {
        let mut configured = None;
        if let Some(b) = branch {
            configured = self.config(&format!("branch.{b}.pushRemote"))?;
        }
        if configured.is_none() {
            configured = self.config("remote.pushDefault")?;
        }
        if configured.is_none() {
            if let Some(b) = branch {
                configured = self.config(&format!("branch.{b}.remote"))?;
            }
        }
        if let Some(r) = configured.filter(|r| r != ".") {
            return Ok(r);
        }
        let names = self.remote_names()?;
        if names.iter().any(|n| n == "origin") {
            return Ok("origin".into());
        }
        match names.as_slice() {
            [only] => Ok(only.clone()),
            [] => Err(bad("this repository has no remote")),
            _ => Err(bad(
                "several remotes are configured and none is set for this branch; choose one",
            )),
        }
    }

    fn push(
        &mut self,
        id: u64,
        force: bool,
        set_upstream: bool,
        tags: bool,
        branch: Option<String>,
    ) -> R<Response> {
        let root = self.root()?;
        let (remote, refspec) = match branch {
            Some(b) => {
                check_rev("branch", &b)?;
                let local = format!("refs/heads/{b}");
                if !self.repo()?.graph.snap.refs.iter().any(|r| r.full == local) {
                    return Err(err(ErrorCode::NotFound, format!("no local branch {b}")));
                }
                let remote = self.default_remote(Some(&b))?;
                let upstream_remote = self.config(&format!("branch.{b}.remote"))?;
                let dest = self
                    .config(&format!("branch.{b}.merge"))?
                    .filter(|m| {
                        m.starts_with("refs/heads/")
                            && upstream_remote.as_deref() == Some(remote.as_str())
                    })
                    .unwrap_or_else(|| local.clone());
                (remote, format!("{local}:{dest}"))
            }
            None if set_upstream => {
                let b = self
                    .head_branch()
                    .ok_or_else(|| bad("HEAD is detached; check out a branch to push it"))?;
                let remote = self.default_remote(Some(&b))?;
                (remote, b)
            }
            None => (String::new(), String::new()),
        };
        let if_includes = force && self.info.git_version >= (2, 30);
        let f = |b: bool| (if b { "1" } else { "0" }).to_string();
        let args = [
            root,
            f(force),
            f(if_includes),
            f(tags),
            f(set_upstream && !remote.is_empty()),
            remote,
            refspec,
        ];
        let r = ensure_ok("push", self.stream(id, "push", &args, b"", None)?)?;
        Ok(Response::Done {
            summary: parse::summary(&r.out, &r.err),
        })
    }

    fn remote_cmd(&mut self, verb: &str, a: &str, b: &str) -> R<Response> {
        let root = self.root()?;
        let what = format!("remote {verb}");
        ensure_ok(&what, self.call("remote", &[&root, verb, a, b], b"")?)?;
        Ok(Response::Done { summary: None })
    }

    fn stash_op(&mut self, verb: &str, index: u32, sha: Option<&str>) -> R<Response> {
        let root = self.worktree()?;
        let name = format!("stash@{{{index}}}");
        match sha {
            Some(sha) => {
                let r = self.call("revp", &[&root, &name], b"")?;
                let current = String::from_utf8_lossy(&r.out).trim().to_string();
                if !r.ok() || !current.eq_ignore_ascii_case(sha.trim()) {
                    return Err(err(
                        ErrorCode::Conflict,
                        "The stash list changed; refresh and try again.",
                    ));
                }
            }
            None => {
                if !self
                    .repo()?
                    .graph
                    .snap
                    .stashes
                    .iter()
                    .any(|s| s.index == index)
                {
                    return Err(err(ErrorCode::NotFound, format!("no {name}")));
                }
            }
        }
        let n = format!("{index}");
        let r = self.call("stashx", &[&root, verb, &n], b"")?;
        if !r.ok() {
            return Err(if verb == "drop" {
                git_failed("stash drop", &r)
            } else {
                self.conflict_or_failure("stash", &r)?
            });
        }
        Ok(Response::Done {
            summary: parse::summary(&r.out, &r.err),
        })
    }

    // ── live updates ──

    /// Polls the open repository; with `emit`, changes become events.
    fn poll(&mut self, emit: bool) -> io::Result<()> {
        let Some(r) = self.repo.as_ref() else {
            return Ok(());
        };
        let root = r.root.clone();
        let started = Instant::now();
        let rep = self.call("poll", &[&root], b"")?;
        let mut parts = rep.parts();
        if parts.first().is_some_and(|p| p.rc == REFS_UNCHANGED) {
            match self.repo.as_ref().map(|r| r.refs_part.clone()) {
                Some(p) if !p.data.is_empty() || p.rc != REFS_UNCHANGED => parts[0] = p,
                _ => parts = self.call("poll", &[&root, "f"], b"")?.parts(),
            }
        } else if let (Some(r), Some(p)) = (self.repo.as_mut(), parts.first()) {
            r.refs_part = p.clone();
        }
        let snap = repo::parse_snapshot(&parts);
        let new = poll_state(&parts);
        let refs_moved = self
            .repo
            .as_ref()
            .is_some_and(|r| r.graph.snap.raw != snap.raw);
        if refs_moved {
            if emit {
                self.rebuild(snap, None)?;
            } else if let Some(r) = self.repo.as_mut() {
                let (root, filter, old) =
                    (r.root.clone(), r.graph.filter.clone(), r.graph.snap.clone());
                let mut known = std::mem::take(&mut r.known);
                let g = self.build_graph(&root, snap, filter, &mut known, Some(&old));
                if let Some(r) = self.repo.as_mut() {
                    r.known = known;
                }
                let g = g?;
                if let Some(r) = self.repo.as_mut() {
                    r.graph = g;
                }
            }
        }
        let Some(r) = self.repo.as_mut() else {
            return Ok(());
        };
        if let (true, Some(old)) = (emit, &r.poll) {
            if old.index != new.index {
                self.out.event(Event::IndexChanged);
            }
            if old.status != new.status || old.numstat != new.numstat {
                let paths = changed_paths(old, &new);
                self.out.event(Event::WorkTreeChanged { paths });
            }
        }
        r.poll = Some(new);
        // slow repositories are polled less often
        let took = started.elapsed();
        r.poll_every = (took * POLL_DUTY).clamp(POLL_MIN, POLL_MAX);
        r.next_poll = Instant::now() + r.poll_every;
        Ok(())
    }
}

fn poll_state(parts: &[Part]) -> PollState {
    let get = |i: usize| parts.get(i).map(|p| p.data.clone()).unwrap_or_default();
    PollState {
        status: get(repo::SNAP_PARTS),
        numstat: get(repo::SNAP_PARTS + 1),
        index: get(repo::SNAP_PARTS + 2),
    }
}

/// Up to 20 paths whose status record or line counts differ.
fn changed_paths(old: &PollState, new: &PollState) -> Vec<String> {
    fn records(status: &[u8], numstat: &[u8]) -> HashMap<String, Vec<u8>> {
        let mut m: HashMap<String, Vec<u8>> = HashMap::new();
        let mut recs = status.split(|&b| b == 0).peekable();
        while let Some(rec) = recs.next() {
            if rec.is_empty() || rec[0] == b'#' {
                continue;
            }
            let n = match rec[0] {
                b'1' => 8,
                b'2' => 9,
                b'u' => 10,
                b'?' | b'!' => 1,
                _ => continue,
            };
            let path = rec.splitn(n + 1, |&b| b == b' ').nth(n).unwrap_or_default();
            if rec[0] == b'2' {
                recs.next(); // the original path
            }
            m.insert(String::from_utf8_lossy(path).into_owned(), rec.to_vec());
        }
        for (path, (a, r)) in parse::parse_numstat(numstat) {
            m.entry(path)
                .or_default()
                .extend_from_slice(format!("\t{a:?} {r:?}").as_bytes());
        }
        m
    }
    let a = records(&old.status, &old.numstat);
    let b = records(&new.status, &new.numstat);
    let mut out: Vec<String> = a
        .iter()
        .filter(|(k, v)| b.get(*k) != Some(v))
        .map(|(k, _)| k.clone())
        .chain(b.keys().filter(|k| !a.contains_key(*k)).cloned())
        .collect();
    out.sort();
    out.dedup();
    out.truncate(20);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_versions() {
        assert_eq!(parse_git_version("git version 2.43.0"), (2, 43));
        assert_eq!(
            parse_git_version("git version 2.39.3 (Apple Git-146)"),
            (2, 39)
        );
        assert_eq!(parse_git_version(""), (0, 0));
    }

    #[test]
    fn changed_paths_compare_records_and_counts() {
        let old = PollState {
            status: b"# branch.oid x\x001 .M N... 100644 100644 100644 a b f.txt\x00? new.txt\x00"
                .to_vec(),
            numstat: b"1\t0\tf.txt\x00".to_vec(),
            index: vec![],
        };
        let new = PollState {
            status: b"1 .M N... 100644 100644 100644 a b f.txt\x002 R. N... 100644 100644 100644 a b R100 to.txt\x00from.txt\x00"
                .to_vec(),
            numstat: b"2\t0\tf.txt\x00".to_vec(),
            index: vec![],
        };
        assert_eq!(
            changed_paths(&old, &new),
            vec!["f.txt", "new.txt", "to.txt"]
        );
        assert!(changed_paths(&new, &new).is_empty());
    }
}
