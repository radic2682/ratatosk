//! Reading a repository with gix: commits, refs, the laid-out graph.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use gix::bstr::ByteSlice;
use gix::ObjectId;
use ratatosk_protocol::{
    Branch, ChangeKind, CommitDetail, CompactDown, ErrorCode, FileChange, GraphOrder, GraphRow,
    RefKind, RefLabel, Refs, Remote, RpcError, Stash, Tag,
};

use crate::graph::{self, Layout};
use crate::store::{ReadAhead, Store};
use crate::{git, log};

pub fn open_gix(path: &Path) -> Result<gix::Repository, RpcError> {
    let mut repo = gix::open(path).map_err(|e| RpcError {
        code: ErrorCode::NotARepo,
        message: format!("cannot open repository\n{}: {e}", path.display()),
    })?;
    repo.object_cache_size_if_unset(32 * 1024 * 1024);
    Ok(repo)
}

fn internal(e: impl std::fmt::Display) -> RpcError {
    RpcError {
        code: ErrorCode::Internal,
        message: e.to_string(),
    }
}

// ───────────────────────── refs ─────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub struct RefEntry {
    pub full: String,
    /// Fully peeled target (the commit for annotated tags).
    pub id: ObjectId,
}

/// Everything about refs that changes the graph or the sidebar.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RefSnapshot {
    /// Full name of the checked-out branch; `None` when detached.
    pub head_ref: Option<String>,
    pub head_id: Option<ObjectId>,
    pub refs: Vec<RefEntry>,
    pub stashes: Vec<Stash>,
    /// Upstream settings live in the config file.
    pub config_stamp: u64,
    /// `.git/shallow` moves with `fetch --deepen` / `--unshallow`; commits
    /// that were missing may exist now.
    pub shallow_stamp: u64,
}

fn file_stamp(p: &Path) -> u64 {
    std::fs::metadata(p)
        .ok()
        .map(|m| {
            let t = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .unwrap_or_default();
            graph::stable_hash(format!("{}:{}", t.as_nanos(), m.len()).as_bytes())
        })
        .unwrap_or(0)
}

/// `git stash list` order (index 0 = newest), from the stash reflog.
pub fn read_stashes(common_dir: &Path) -> Vec<Stash> {
    let Ok(data) = std::fs::read(common_dir.join("logs/refs/stash")) else {
        return Vec::new();
    };
    let mut out: Vec<Stash> = data
        .split(|&b| b == b'\n')
        .filter(|l| !l.is_empty())
        .filter_map(|line| {
            let (head, msg) = match line.iter().position(|&b| b == b'\t') {
                Some(t) => (&line[..t], &line[t + 1..]),
                None => (line, &b""[..]),
            };
            let new = head.split(|&b| b == b' ').nth(1)?;
            Some(Stash {
                index: 0,
                message: String::from_utf8_lossy(msg).into_owned(),
                sha: String::from_utf8_lossy(new).into_owned(),
            })
        })
        .collect();
    out.reverse();
    for (i, s) in out.iter_mut().enumerate() {
        s.index = i as u32;
    }
    out
}

impl RefSnapshot {
    /// Reads all refs. Peeling a ref means reading its object; `commit`
    /// says which ids are known commits (they peel to themselves), so only
    /// new refs and tags pay for that.
    pub fn read(
        repo: &gix::Repository,
        commit: &dyn Fn(&ObjectId) -> bool,
    ) -> Result<RefSnapshot, RpcError> {
        let mut refs = Vec::new();
        let platform = repo.references().map_err(internal)?;
        for r in platform.all().map_err(internal)? {
            let mut r = match r {
                Ok(r) => r,
                Err(e) => {
                    log!("skipping unreadable ref: {e}");
                    continue;
                }
            };
            let full = r.name().as_bstr().to_str_lossy().into_owned();
            if !(full.starts_with("refs/heads/")
                || full.starts_with("refs/remotes/")
                || full.starts_with("refs/tags/"))
            {
                continue;
            }
            if let Some(id) = r.target().try_id().map(|id| id.to_owned()).filter(commit) {
                refs.push(RefEntry { full, id });
                continue;
            }
            match r.peel_to_id() {
                Ok(id) => refs.push(RefEntry {
                    full,
                    id: id.detach(),
                }),
                Err(e) => log!("skipping ref {full}: {e}"),
            }
        }
        refs.sort_by(|a, b| a.full.cmp(&b.full));
        let head_ref = repo
            .head_name()
            .ok()
            .flatten()
            .map(|n| n.as_bstr().to_str_lossy().into_owned());
        let head_id = repo.head_id().ok().map(|id| id.detach());
        Ok(RefSnapshot {
            head_ref,
            head_id,
            refs,
            stashes: read_stashes(repo.common_dir()),
            config_stamp: file_stamp(&repo.common_dir().join("config")),
            shallow_stamp: file_stamp(&repo.common_dir().join("shallow")),
        })
    }
}

fn short_name(full: &str) -> &str {
    full.strip_prefix("refs/heads/")
        .or_else(|| full.strip_prefix("refs/remotes/"))
        .or_else(|| full.strip_prefix("refs/tags/"))
        .unwrap_or(full)
}

// ───────────────────────── graph ─────────────────────────

/// Which branch tips the graph is built from, and in what row order (for
/// the session only).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GraphFilter {
    /// Refs left out of the graph (unless HEAD points there).
    pub hidden: Vec<String>,
    /// When not empty, only these refs (and HEAD) are graph tips.
    pub solo: Vec<String>,
    /// Row order (`SetGraphOrder`).
    pub order: GraphOrder,
}

impl GraphFilter {
    /// A ref matches by full name (`refs/heads/x`) or short name (`x`, `origin/x`).
    fn matches(list: &[String], full: &str) -> bool {
        let short = short_name(full);
        list.iter().any(|n| n == full || n == short)
    }

    pub fn allows(&self, full: &str) -> bool {
        if !self.solo.is_empty() {
            return Self::matches(&self.solo, full);
        }
        !Self::matches(&self.hidden, full)
    }
}

/// Rough JSON budget of one Log page; well under the frame limit.
const PAGE_BUDGET: usize = 16 * 1024 * 1024;

/// The laid-out graph: row order and lanes over a shared [`Store`].
pub struct Graph {
    /// Commit data; shared with the next build when it needs no new commits.
    pub store: Arc<Store>,
    /// Store slot of each row.
    slot: Vec<u32>,
    /// Row of each store slot, `u32::MAX` when it is not in the graph.
    row_of_slot: Vec<u32>,
    parent_start: Vec<u32>,
    parent_rows: Vec<u32>,
    /// Color seed per row; the layout needs it again to replay pages.
    seeds: Vec<u64>,
    pub layout: Layout,
    labels: HashMap<u32, Vec<RefLabel>>,
    pub refs: Refs,
    pub snapshot: RefSnapshot,
    pub filter: GraphFilter,
}

/// Lowercase hex digit `i` of `id`.
fn hex_digit(id: &ObjectId, i: usize) -> u8 {
    let b = id.as_bytes()[i / 2];
    let n = if i.is_multiple_of(2) { b >> 4 } else { b & 15 };
    b"0123456789abcdef"[n as usize]
}

/// Whether `id` in hex starts with `prefix` (lowercase hex).
fn hex_prefix(id: &ObjectId, prefix: &[u8]) -> bool {
    prefix.len() <= id.as_bytes().len() * 2
        && prefix
            .iter()
            .enumerate()
            .all(|(i, &c)| hex_digit(id, i) == c)
}

impl Graph {
    pub fn total(&self) -> u32 {
        self.slot.len() as u32
    }

    pub fn row_of(&self, id: &ObjectId) -> Option<u32> {
        let r = self.row_of_slot[self.store.slot_of(id)? as usize];
        (r != u32::MAX).then_some(r)
    }

    fn row_parents(&self, row: usize) -> &[u32] {
        &self.parent_rows[self.parent_start[row] as usize..self.parent_start[row + 1] as usize]
    }

    fn commit_time(&self, row: u32) -> i64 {
        self.store.commit_time(self.slot[row as usize])
    }

    /// Rows `offset..offset + limit` (fewer when the JSON would get too big).
    /// With `compact`, also the page's `laneColors` and rows in the compact
    /// encoding (see `GraphRow`); `None` means full rows.
    pub fn page(
        &self,
        offset: u32,
        limit: u32,
        compact: bool,
    ) -> (Vec<GraphRow>, Option<Vec<Option<u16>>>) {
        let start = (offset as usize).min(self.slot.len());
        let end = start.saturating_add(limit as usize).min(self.slot.len());
        let parents = |r| self.row_parents(r);
        let seeds = |r| self.seeds[r];
        // compact pages also need the row above, for the lines arriving at `start`
        let from = if compact {
            start.saturating_sub(1)
        } else {
            start
        };
        let mut downs = self.layout.downs(from, end, parents, seeds);
        let above = if from < start {
            downs.remove(0)
        } else {
            Vec::new()
        };
        let colors = ratatosk_protocol::arriving_colors(&above);
        let compacted = if compact {
            ratatosk_protocol::compact_downs(&colors, &self.layout.lane[start..end], &downs)
        } else {
            None
        };
        let lane_colors = compacted.is_some().then_some(colors);
        let mut downs = match compacted {
            Some(c) => c,
            None => downs
                .into_iter()
                .map(|down| CompactDown {
                    down,
                    bends: Vec::new(),
                })
                .collect(),
        }
        .into_iter();
        let st = &*self.store;
        let mut size = 0usize;
        let mut rows = Vec::with_capacity(end - start);
        for r in start..end {
            let s = self.slot[r];
            let sha = st.id(s).to_string();
            let (author, email) = st.person_name(s);
            let CompactDown { down, bends } = downs.next().unwrap_or_default();
            let row = GraphRow {
                short: sha[..7.min(sha.len())].to_string(),
                sha,
                parents: st
                    .parents(s)
                    .iter()
                    .map(|&p| st.id(p).to_string())
                    .collect(),
                summary: st.summary(s).to_string(),
                author: author.to_string(),
                email: email.to_string(),
                time: st.author_time(s),
                lane: self.layout.lane[r],
                color: self.layout.color[r],
                down,
                refs: self.labels.get(&(r as u32)).cloned().unwrap_or_default(),
                bends,
            };
            // rough JSON size; a short page is valid (the client pages by row count)
            size += 400
                + row.summary.len()
                + row.author.len()
                + row.email.len()
                + 45 * row.parents.len()
                + 40 * row.down.len()
                + 6 * row.bends.len()
                + row.refs.iter().map(|l| 60 + l.name.len()).sum::<usize>();
            if size > PAGE_BUDGET && !rows.is_empty() {
                break;
            }
            rows.push(row);
        }
        (rows, lane_colors)
    }

    /// The commits the graph is built from: the filtered refs and HEAD.
    pub fn tips(&self) -> Vec<String> {
        let snap = &self.snapshot;
        snap.refs
            .iter()
            .filter(|r| self.filter.allows(&r.full))
            .map(|r| r.id)
            .chain(snap.head_id)
            .filter(|id| self.row_of(id).is_some())
            .map(|id| id.to_string())
            .collect()
    }

    /// Full id, or a unique-enough hex prefix (first match, newest first).
    pub fn find(&self, sha: &str) -> Option<u32> {
        let sha = sha.trim().to_ascii_lowercase();
        if sha.len() < 4 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        if let Ok(id) = ObjectId::from_hex(sha.as_bytes()) {
            return self.row_of(&id);
        }
        self.slot
            .iter()
            .position(|&s| hex_prefix(&self.store.id(s), sha.as_bytes()))
            .map(|r| r as u32)
    }

    /// Rows whose summary, author name/email or id match, newest first.
    pub fn search(&self, query: &str, limit: u32) -> Vec<u32> {
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return Vec::new();
        }
        let hex = q.len() >= 4 && q.bytes().all(|b| b.is_ascii_hexdigit());
        let ascii = q.is_ascii();
        let mut buf = String::new();
        let mut contains = |hay: &str| -> bool {
            if ascii && hay.is_ascii() {
                // byte-wise case-insensitive search without allocating
                hay.as_bytes()
                    .windows(q.len())
                    .any(|w| w.eq_ignore_ascii_case(q.as_bytes()))
            } else {
                buf.clear();
                buf.push_str(&hay.to_lowercase());
                buf.contains(&q)
            }
        };
        let st = &*self.store;
        // authors repeat: match each name/email pair once
        let person_hit: Vec<bool> = st
            .people()
            .iter()
            .map(|(n, e)| contains(n) || contains(e))
            .collect();
        let mut hits = Vec::new();
        for (r, &s) in self.slot.iter().enumerate() {
            let m = person_hit[st.person(s) as usize]
                || (hex && hex_prefix(&st.id(s), q.as_bytes()))
                || contains(st.summary(s));
            if m {
                hits.push(r as u32);
                if hits.len() >= limit as usize {
                    break;
                }
            }
        }
        hits
    }
}

/// Lays out the graph for `snap`. Commits come from `base` (the previous
/// graph's store, or an empty one when starting over); a copy of it is
/// extended when some are missing, taking them from `ahead` first.
pub fn build_graph(
    base: Option<Arc<Store>>,
    mut ahead: ReadAhead,
    repo: &gix::Repository,
    snap: &RefSnapshot,
    filter: &GraphFilter,
) -> Graph {
    let t0 = Instant::now();
    let mut store = base.unwrap_or_default();
    let before = store.len();
    let wanted: Vec<ObjectId> = snap
        .refs
        .iter()
        .filter(|r| filter.allows(&r.full))
        .map(|r| r.id)
        .chain(snap.head_id)
        .collect();
    // a tip seen before is loaded with everything below it (or known missing)
    let complete = wanted.iter().all(|id| store.slot_of(id).is_some());
    let mut direct = 0;
    let mut tip_of: HashMap<ObjectId, Option<u32>> = HashMap::new();
    if !complete {
        let st = Arc::make_mut(&mut store);
        st.reserve_for(&ahead);
        for &id in &wanted {
            tip_of
                .entry(id)
                .or_insert_with(|| st.ensure(repo, &mut ahead, id, &mut direct));
        }
    }
    drop(ahead);
    let st = &*store;
    let tip = |id: &ObjectId| -> Option<u32> {
        match tip_of.get(id) {
            Some(s) => *s,
            None => st.slot_of(id).filter(|&s| st.is_loaded(s)),
        }
    };
    let mut tips: Vec<u32> = snap
        .refs
        .iter()
        .filter(|r| filter.allows(&r.full))
        .filter_map(|r| tip(&r.id))
        .collect();
    let head_slot = snap.head_id.as_ref().and_then(tip);
    tips.extend(head_slot);
    let t_load = t0.elapsed();

    // reachable set
    let mut seen = vec![false; st.len()];
    let mut nodes: Vec<u32> = Vec::new();
    let mut stack = tips;
    while let Some(i) = stack.pop() {
        if std::mem::replace(&mut seen[i as usize], true) || !st.is_loaded(i) {
            continue;
        }
        nodes.push(i);
        for &p in st.parents(i) {
            if !seen[p as usize] {
                stack.push(p);
            }
        }
    }
    drop(seen);

    let order = {
        let parents: Vec<&[u32]> = (0..st.len() as u32).map(|s| st.parents(s)).collect();
        let by_author = filter.order == GraphOrder::AuthorDate;
        let time: Vec<i64> = (0..st.len() as u32)
            .map(|s| {
                if by_author {
                    st.author_time(s)
                } else {
                    st.commit_time(s)
                }
            })
            .collect();
        graph::order_commits(filter.order, &nodes, &parents, &time, head_slot)
    };
    drop(nodes);

    let n = order.len();
    let mut row_of_slot = vec![u32::MAX; st.len()];
    for (r, &s) in order.iter().enumerate() {
        row_of_slot[s as usize] = r as u32;
    }
    let mut parent_start = Vec::with_capacity(n + 1);
    let mut parent_rows = Vec::with_capacity(n + n / 4);
    parent_start.push(0);
    for &s in &order {
        for &p in st.parents(s) {
            let pr = row_of_slot[p as usize];
            if pr != u32::MAX {
                parent_rows.push(pr);
            }
        }
        parent_start.push(parent_rows.len() as u32);
    }
    let row_of = |id: &ObjectId| -> Option<u32> {
        let r = row_of_slot[st.slot_of(id)? as usize];
        (r != u32::MAX).then_some(r)
    };

    // Line colors follow branch names, so a branch keeps its color as it
    // grows; `origin/x` and `x` share one.
    let mut seed_name: HashMap<u32, &str> = HashMap::new();
    for r in snap.refs.iter().rev() {
        let Some(row) = row_of(&r.id) else {
            continue;
        };
        let name = if let Some(n) = r.full.strip_prefix("refs/heads/") {
            n
        } else if let Some(n) = r.full.strip_prefix("refs/remotes/") {
            match n.split_once('/') {
                Some((_, b)) if b != "HEAD" => b,
                _ => continue,
            }
        } else {
            continue;
        };
        // local names win over remote ones (the reverse walk visits heads last)
        seed_name.insert(row, name);
    }
    let seeds: Vec<u64> = (0..n)
        .map(|r| match seed_name.get(&(r as u32)) {
            Some(name) => graph::stable_hash(name.as_bytes()),
            None => graph::stable_hash(st.id(order[r]).as_bytes()),
        })
        .collect();
    drop(seed_name);
    let layout = {
        let ps = |r: usize| &parent_rows[parent_start[r] as usize..parent_start[r + 1] as usize];
        graph::layout(n, ps, |r| seeds[r])
    };
    let t_layout = t0.elapsed();
    let decoded = st.len();

    let mut g = Graph {
        store,
        slot: order,
        row_of_slot,
        parent_start,
        parent_rows,
        seeds,
        layout,
        labels: HashMap::new(),
        refs: Refs {
            head: None,
            local: vec![],
            remotes: vec![],
            tags: vec![],
            stashes: vec![],
            submodules: vec![],
        },
        snapshot: snap.clone(),
        filter: filter.clone(),
    };
    g.labels = make_labels(&g, snap);
    g.refs = make_refs(&g, repo, snap);
    log!(
        "graph: {} rows ({} commits decoded, {} new, {} read one by one), load {:?}, layout {:?}, total {:?}, width {}",
        g.total(),
        decoded,
        decoded - before,
        direct,
        t_load,
        t_layout - t_load,
        t0.elapsed(),
        g.layout.width
    );
    g
}

fn make_labels(g: &Graph, snap: &RefSnapshot) -> HashMap<u32, Vec<RefLabel>> {
    let mut labels: HashMap<u32, Vec<RefLabel>> = HashMap::new();
    let mut push = |id: &ObjectId, name: String, kind: RefKind| {
        if let Some(row) = g.row_of(id) {
            labels.entry(row).or_default().push(RefLabel {
                name,
                kind,
                color: g.layout.color[row as usize],
            });
        }
    };
    if snap.head_ref.is_none() {
        if let Some(h) = &snap.head_id {
            push(h, "HEAD".into(), RefKind::Head);
        }
    }
    let rank = |full: &str| {
        if Some(full) == snap.head_ref.as_deref() {
            0
        } else if full.starts_with("refs/heads/") {
            1
        } else if full.starts_with("refs/remotes/") {
            2
        } else {
            3
        }
    };
    let mut ordered: Vec<&RefEntry> = snap.refs.iter().collect();
    ordered.sort_by_key(|r| rank(&r.full));
    for r in ordered {
        let kind = match rank(&r.full) {
            0 => RefKind::Head,
            1 => RefKind::Local,
            2 if r.full.ends_with("/HEAD") => continue,
            2 => RefKind::Remote,
            _ => RefKind::Tag,
        };
        push(&r.id, short_name(&r.full).to_string(), kind);
    }
    labels
}

fn make_refs(g: &Graph, repo: &gix::Repository, snap: &RefSnapshot) -> Refs {
    let by_name: HashMap<&str, &RefEntry> =
        snap.refs.iter().map(|r| (r.full.as_str(), r)).collect();
    let color_of = |id: &ObjectId| {
        g.row_of(id)
            .map(|r| g.layout.color[r as usize])
            .unwrap_or(0)
    };
    let branch = |r: &RefEntry| Branch {
        name: short_name(&r.full).to_string(),
        sha: r.id.to_string(),
        is_head: Some(r.full.as_str()) == snap.head_ref.as_deref(),
        upstream: None,
        ahead: 0,
        behind: 0,
        color: color_of(&r.id),
    };

    let mut local = Vec::new();
    for r in snap
        .refs
        .iter()
        .filter(|r| r.full.starts_with("refs/heads/"))
    {
        let mut b = branch(r);
        let Ok(full) = gix::refs::FullName::try_from(r.full.as_str()) else {
            local.push(b);
            continue;
        };
        if let Some(Ok(up)) =
            repo.branch_remote_tracking_ref_name(full.as_ref(), gix::remote::Direction::Fetch)
        {
            let up = up.as_bstr().to_str_lossy().into_owned();
            if let Some(u) = by_name.get(up.as_str()) {
                b.upstream = Some(short_name(&up).to_string());
                if let (Some(a), Some(z)) = (g.row_of(&r.id), g.row_of(&u.id)) {
                    (b.ahead, b.behind) = graph::ahead_behind(a, z, |row| g.row_parents(row));
                }
            }
        }
        local.push(b);
    }

    let mut names: Vec<String> = repo
        .remote_names()
        .iter()
        .map(|n| n.to_str_lossy().into_owned())
        .collect();
    // remotes known only by their refs (config removed) still show up
    for r in snap.refs.iter() {
        if let Some(rest) = r.full.strip_prefix("refs/remotes/") {
            if !names.iter().any(|n| rest.starts_with(&format!("{n}/"))) {
                if let Some((first, _)) = rest.split_once('/') {
                    names.push(first.to_string());
                }
            }
        }
    }
    names.sort();
    names.dedup();
    let config = repo.config_snapshot();
    let mut remotes: Vec<Remote> = names
        .iter()
        .map(|n| Remote {
            name: n.clone(),
            url: config
                .string(format!("remote.{n}.url").as_str())
                .map(|u| u.to_str_lossy().into_owned()),
            branches: Vec::new(),
        })
        .collect();
    for r in snap.refs.iter() {
        let Some(rest) = r.full.strip_prefix("refs/remotes/") else {
            continue;
        };
        if rest.ends_with("/HEAD") {
            continue;
        }
        // the longest remote name that prefixes the ref (names may contain '/')
        if let Some(remote) = remotes
            .iter_mut()
            .filter(|rm| rest.starts_with(&format!("{}/", rm.name)))
            .max_by_key(|rm| rm.name.len())
        {
            remote.branches.push(branch(r));
        }
    }

    let mut tags: Vec<(i64, Tag)> = snap
        .refs
        .iter()
        .filter(|r| r.full.starts_with("refs/tags/"))
        .map(|r| {
            let t = g
                .row_of(&r.id)
                .map(|row| g.commit_time(row))
                .unwrap_or(i64::MIN);
            (
                t,
                Tag {
                    name: short_name(&r.full).to_string(),
                    sha: r.id.to_string(),
                },
            )
        })
        .collect();
    tags.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));

    let head = match (&snap.head_ref, &snap.head_id) {
        (Some(r), _) => Some(short_name(r).to_string()),
        (None, Some(id)) => Some(id.to_string()),
        _ => None,
    };
    Refs {
        head,
        local,
        remotes,
        tags: tags.into_iter().map(|(_, t)| t).collect(),
        stashes: snap.stashes.clone(),
        submodules: Vec::new(),
    }
}

// ───────────────────────── commit detail ─────────────────────────

/// `git diff-tree --raw --numstat -z` output → file list.
pub fn parse_raw_numstat(data: &[u8]) -> Vec<FileChange> {
    let mut files: Vec<FileChange> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut recs = data.split(|&b| b == 0).peekable();
    let lossy = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        if rec[0] == b':' {
            // ":100644 100644 <old> <new> M" then path(s)
            let status = rec.rsplit(|&b| b == b' ').next().unwrap_or_default();
            let kind = match status.first() {
                Some(b'A') => ChangeKind::Added,
                Some(b'D') => ChangeKind::Deleted,
                Some(b'R') => ChangeKind::Renamed,
                Some(b'C') => ChangeKind::Copied,
                Some(b'T') => ChangeKind::TypeChanged,
                Some(b'U') => ChangeKind::Conflicted,
                _ => ChangeKind::Modified,
            };
            let (path, old_path) = if matches!(kind, ChangeKind::Renamed | ChangeKind::Copied) {
                let old = lossy(recs.next().unwrap_or_default());
                (lossy(recs.next().unwrap_or_default()), Some(old))
            } else {
                (lossy(recs.next().unwrap_or_default()), None)
            };
            at.insert(path.clone(), files.len());
            files.push(FileChange {
                path,
                old_path,
                kind,
                added: None,
                removed: None,
                lfs: false,
                submodule: None,
            });
        } else {
            let mut parts = rec.splitn(3, |&b| b == b'\t');
            let (Some(a), Some(r), Some(p)) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let path = if p.is_empty() {
                let _old = recs.next();
                lossy(recs.next().unwrap_or_default())
            } else {
                lossy(p)
            };
            let num = |b: &[u8]| {
                std::str::from_utf8(b)
                    .ok()
                    .and_then(|s| s.parse::<u32>().ok())
            };
            if let Some(&i) = at.get(&path) {
                files[i].added = num(a);
                files[i].removed = num(r);
            }
        }
    }
    files
}

pub fn commit_detail(root: &Path, repo_path: &Path, sha: &str) -> Result<CommitDetail, RpcError> {
    let repo = open_gix(repo_path)?;
    let not_found = || RpcError {
        code: ErrorCode::NotFound,
        message: format!("no such commit: {sha}"),
    };
    let id = ObjectId::from_hex(sha.trim().as_bytes()).map_err(|_| RpcError {
        code: ErrorCode::BadRequest,
        message: format!("expected a full commit id, got {sha:?}"),
    })?;
    let commit = repo.find_commit(id).map_err(|_| not_found())?;
    let c = commit.decode().map_err(internal)?;
    let author = c.author().map_err(internal)?;
    let committer = c.committer().map_err(internal)?;
    // the parents of a shallow clone's boundary are not there; to git (and in
    // the graph) such a commit has none
    let shallow = repo.shallow_commits().map_err(internal)?;
    let boundary = shallow.is_some_and(|s| s.iter().any(|b| *b == id));
    let parents: Vec<String> = c
        .parents()
        .filter(|_| !boundary)
        .map(|p| p.to_string())
        .collect();
    let signed = c.extra_headers().find("gpgsig").is_some()
        || c.extra_headers().find("gpgsig-sha256").is_some();
    let mut message = c.message.to_str_lossy().into_owned();
    while message.ends_with('\n') {
        message.pop();
    }

    let mut cmd = git::read_cmd(root);
    cmd.args([
        "diff-tree",
        "-r",
        "-M",
        "-z",
        "--raw",
        "--numstat",
        "--no-commit-id",
        "--no-ext-diff",
    ]);
    match parents.first() {
        Some(p) => cmd.arg(p).arg(id.to_string()),
        None => cmd.arg("--root").arg(id.to_string()),
    };
    let out = git::run_ok(&mut cmd, "diff-tree")?;
    let mut files = parse_raw_numstat(&out.stdout);
    let files_truncated = files.len() > MAX_DETAIL_FILES;
    files.truncate(MAX_DETAIL_FILES);
    if message.len() > MAX_MESSAGE {
        let mut cut = MAX_MESSAGE;
        while !message.is_char_boundary(cut) {
            cut -= 1;
        }
        message.truncate(cut);
        message.push('…');
    }
    Ok(CommitDetail {
        files_truncated,
        sha: id.to_string(),
        parents,
        author: author.name.trim().to_str_lossy().into_owned(),
        email: author.email.trim().to_str_lossy().into_owned(),
        time: author.seconds(),
        committer: committer.name.trim().to_str_lossy().into_owned(),
        commit_time: committer.seconds(),
        message,
        files,
        signature: crate::sign::signature(root, &id.to_string(), signed),
    })
}

/// Files listed in a commit detail; imports and vendoring commits can touch
/// far more, and the list is only for browsing.
pub const MAX_DETAIL_FILES: usize = 3000;
/// Bytes of commit message sent; keeps the response well inside one frame.
const MAX_MESSAGE: usize = 256 * 1024;

// ───────────────────────── repository location ─────────────────────────

pub struct Location {
    /// Work tree root (the git dir for a bare repository).
    pub root: PathBuf,
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
    pub bare: bool,
}

pub fn discover(path: &Path) -> Result<(gix::Repository, Location), RpcError> {
    if !path.exists() {
        return Err(RpcError {
            code: ErrorCode::NotFound,
            message: format!("no such directory: {}", path.display()),
        });
    }
    let mut repo = gix::discover(path).map_err(|e| RpcError {
        code: ErrorCode::NotARepo,
        message: format!("not a git repository\n{}: {e}", path.display()),
    })?;
    repo.object_cache_size_if_unset(32 * 1024 * 1024);
    let git_dir = abs(repo.git_dir());
    let common_dir = abs(repo.common_dir());
    let (root, bare) = match repo.workdir() {
        Some(w) => (abs(w), false),
        None => (git_dir.clone(), true),
    };
    Ok((
        repo,
        Location {
            root,
            git_dir,
            common_dir,
            bare,
        },
    ))
}

fn abs(p: &Path) -> PathBuf {
    let p = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|d| d.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    let c = std::fs::canonicalize(&p).unwrap_or(p);
    strip_verbatim(c)
}

fn strip_verbatim(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = p.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.as_bytes().get(1) == Some(&b':') {
                    return PathBuf::from(rest);
                }
            }
        }
    }
    p
}

pub fn file_count(repo: &gix::Repository) -> u32 {
    repo.open_index()
        .map(|i| i.entries().len() as u32)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_numstat_with_rename_and_binary() {
        let mut d = Vec::new();
        for rec in [
            &b":100644 100644 aaaa bbbb M"[..],
            b"src/a b.rs",
            b":000000 100644 0000 cccc A",
            b"\xed\x95\x9c.txt",
            b":100644 100644 dddd dddd R095",
            b"old.txt",
            b"new.txt",
            b":100644 000000 eeee 0000 D",
            b"img.png",
            b"2\t1\tsrc/a b.rs",
            b"5\t0\t\xed\x95\x9c.txt",
            b"1\t1\t",
            b"old.txt",
            b"new.txt",
            b"-\t-\timg.png",
        ] {
            d.extend_from_slice(rec);
            d.push(0);
        }
        let f = parse_raw_numstat(&d);
        type Row<'a> = (
            &'a str,
            Option<&'a str>,
            ChangeKind,
            Option<u32>,
            Option<u32>,
        );
        let got: Vec<Row> = f
            .iter()
            .map(|f| {
                (
                    f.path.as_str(),
                    f.old_path.as_deref(),
                    f.kind,
                    f.added,
                    f.removed,
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                ("src/a b.rs", None, ChangeKind::Modified, Some(2), Some(1)),
                ("한.txt", None, ChangeKind::Added, Some(5), Some(0)),
                (
                    "new.txt",
                    Some("old.txt"),
                    ChangeKind::Renamed,
                    Some(1),
                    Some(1)
                ),
                ("img.png", None, ChangeKind::Deleted, None, None),
            ]
        );
    }

    #[test]
    fn stash_reflog_is_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("logs/refs")).unwrap();
        let z = "0".repeat(40);
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        std::fs::write(
            dir.path().join("logs/refs/stash"),
            format!("{z} {a} A U Thor <a@example.com> 1700000000 +0000\tWIP on main: first\n{a} {b} A U Thor <a@example.com> 1700000100 +0000\tOn main: second\n"),
        )
        .unwrap();
        let s = read_stashes(dir.path());
        assert_eq!(s.len(), 2);
        assert_eq!(
            (s[0].index, s[0].sha.as_str(), s[0].message.as_str()),
            (0, b.as_str(), "On main: second")
        );
        assert_eq!((s[1].index, s[1].sha.as_str()), (1, a.as_str()));
        assert!(read_stashes(&dir.path().join("none")).is_empty());
    }
}
