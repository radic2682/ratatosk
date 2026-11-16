//! The commit graph of an agentless session, built on the client from
//! `git rev-list --parents --timestamp` with the same ordering and lane
//! layout `ratatosk serve` uses (`ratatosk-graph-core`), plus refs and the
//! sidebar data from `git for-each-ref`.

use std::collections::HashMap;

use ratatosk_graph_core as graph;
use ratatosk_protocol::{
    Branch, CompactDown, GraphOrder, GraphRow, RefKind, RefLabel, Refs, Remote, Stash, Tag,
};

use super::wire::Part;

/// Rough JSON budget of one Log page; well under the frame limit.
const PAGE_BUDGET: usize = 16 * 1024 * 1024;
/// Summaries are one line in the UI.
const MAX_SUMMARY: usize = 1000;

#[derive(Debug, Clone, PartialEq)]
pub struct RefEntry {
    pub full: String,
    /// Peeled target (the commit for annotated tags).
    pub id: String,
    /// The target is a commit (a graph tip).
    pub commit: bool,
    /// Full name of the configured upstream, if any.
    pub upstream: Option<String>,
}

/// Everything about refs that changes the graph or the sidebar.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    pub refs: Vec<RefEntry>,
    /// Full name of the checked-out branch; None when detached.
    pub head_ref: Option<String>,
    pub head_id: Option<String>,
    pub stashes: Vec<Stash>,
    /// (remote name, url)
    pub remote_urls: Vec<(String, String)>,
    /// The raw output this was parsed from, for change detection.
    pub raw: Vec<u8>,
}

/// Number of leading parts of a `snap`/`poll` reply that make the snapshot.
pub const SNAP_PARTS: usize = 5;

fn lossy(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

pub fn is_hex_id(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Parses the first [`SNAP_PARTS`] records of a `snap`/`poll` reply.
pub fn parse_snapshot(parts: &[Part]) -> Snapshot {
    let empty = Part::default();
    let part = |i: usize| parts.get(i).unwrap_or(&empty);
    let mut raw = Vec::new();
    for i in 0..SNAP_PARTS {
        raw.extend_from_slice(format!("{} {}\n", part(i).rc, part(i).data.len()).as_bytes());
        raw.extend_from_slice(&part(i).data);
    }
    let mut refs = Vec::new();
    for line in part(0).data.split(|&b| b == b'\n') {
        // "<fully peeled id> <its type> <ref id> <refname> <upstream>" (from
        // cat-file --batch-check over "<id>^{}"); ref names cannot contain
        // spaces, so a plain split is exact. Missing objects are skipped.
        let line = lossy(line);
        let f: Vec<&str> = line.split(' ').collect();
        if f.len() < 4 || !is_hex_id(f[0]) || !f[3].starts_with("refs/") {
            continue;
        }
        refs.push(RefEntry {
            full: f[3].to_string(),
            id: f[0].to_ascii_lowercase(),
            commit: f[1] == "commit",
            upstream: f
                .get(4)
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty()),
        });
    }
    refs.sort_by(|a, b| a.full.cmp(&b.full));
    let head_ref = Some(part(1).text()).filter(|s| part(1).ok() && !s.is_empty());
    let head_id = Some(part(2).text()).filter(|s| part(2).ok() && is_hex_id(s));
    let mut stashes: Vec<Stash> = Vec::new();
    if part(3).ok() {
        for rec in part(3).data.split(|&b| b == 0) {
            let rec = lossy(rec);
            let rec = rec.trim_start_matches('\n');
            let (sha, msg) = rec.split_once(' ').unwrap_or((rec, ""));
            if !is_hex_id(sha) {
                continue;
            }
            stashes.push(Stash {
                index: stashes.len() as u32,
                message: msg.to_string(),
                sha: sha.to_string(),
            });
        }
    }
    let mut remote_urls = Vec::new();
    for rec in part(4).data.split(|&b| b == 0) {
        let rec = lossy(rec);
        let Some((key, url)) = rec.split_once('\n') else {
            continue;
        };
        if let Some(name) = key
            .strip_prefix("remote.")
            .and_then(|k| k.strip_suffix(".url"))
        {
            remote_urls.push((name.to_string(), url.to_string()));
        }
    }
    Snapshot {
        refs,
        head_ref,
        head_id,
        stashes,
        remote_urls,
        raw,
    }
}

fn short_name(full: &str) -> &str {
    full.strip_prefix("refs/heads/")
        .or_else(|| full.strip_prefix("refs/remotes/"))
        .or_else(|| full.strip_prefix("refs/tags/"))
        .unwrap_or(full)
}

/// Which branch tips the graph is built from, and in what row order (for
/// the session only).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GraphFilter {
    pub hidden: Vec<String>,
    pub solo: Vec<String>,
    pub order: GraphOrder,
}

impl GraphFilter {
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

/// Commit ids the graph starts from: allowed refs that point at commits, and HEAD.
pub fn tips(snap: &Snapshot, filter: &GraphFilter) -> Vec<String> {
    let mut out: Vec<String> = snap
        .refs
        .iter()
        .filter(|r| r.commit && filter.allows(&r.full))
        .map(|r| r.id.clone())
        .collect();
    if let Some(h) = &snap.head_id {
        out.push(h.clone());
    }
    out.sort();
    out.dedup();
    out
}

/// Author line and summary of one commit, loaded page by page.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Meta {
    pub author: String,
    pub email: String,
    pub time: i64,
    pub summary: String,
}

/// `show`/`meta` output: `\x1e` + NUL-separated fields per commit; `with_time`
/// says whether the author time is among them.
pub fn parse_metas(data: &[u8], with_time: bool) -> Vec<(String, Meta)> {
    let mut out = Vec::new();
    for rec in data.split(|&b| b == 0x1e).filter(|r| !r.is_empty()) {
        let rec = rec.strip_suffix(b"\n").unwrap_or(rec);
        let f: Vec<&[u8]> = rec.split(|&b| b == 0).collect();
        let need = if with_time { 5 } else { 4 };
        if f.len() < need {
            continue;
        }
        let sha = lossy(f[0]).trim().to_ascii_lowercase();
        if !is_hex_id(&sha) {
            continue;
        }
        let (time, summary) = if with_time {
            (lossy(f[3]).trim().parse().unwrap_or(0), f[4])
        } else {
            (0, f[3])
        };
        let mut summary = lossy(summary);
        if summary.len() > MAX_SUMMARY {
            let mut cut = MAX_SUMMARY;
            while !summary.is_char_boundary(cut) {
                cut -= 1;
            }
            summary.truncate(cut);
            summary.push('…');
        }
        out.push((
            sha,
            Meta {
                author: lossy(f[1]).trim().to_string(),
                email: lossy(f[2]).trim().to_string(),
                time,
                summary,
            },
        ));
    }
    out
}

pub struct Graph {
    pub shas: Vec<String>,
    row_of: HashMap<String, u32>,
    parent_ids: Vec<Vec<String>>,
    commit_time: Vec<i64>,
    parent_start: Vec<u32>,
    parent_rows: Vec<u32>,
    seeds: Vec<u64>,
    pub layout: graph::Layout,
    labels: HashMap<u32, Vec<RefLabel>>,
    pub refs: Refs,
    pub snap: Snapshot,
    pub filter: GraphFilter,
}

/// One commit of `rev-list`: (commit time, id, parent ids, author time).
type RevCommit = (i64, String, Vec<String>, i64);

/// `rev-list --parents --timestamp` lines (`<commit time> <id> <parents>`;
/// author time unknown, so the commit time stands in), or with
/// `--format=%at %ct` record pairs (`commit <id> <parents>`, `<author time>
/// <commit time>`).
fn parse_revlist(data: &[u8]) -> Vec<RevCommit> {
    let ids = |f: std::str::SplitWhitespace| -> Vec<String> {
        f.filter(|p| is_hex_id(p))
            .map(|p| p.to_ascii_lowercase())
            .collect()
    };
    let mut out = Vec::new();
    let mut header: Option<(String, Vec<String>)> = None;
    for line in data.split(|&b| b == b'\n') {
        let line = lossy(line);
        let mut f = line.split_whitespace();
        let (Some(a), Some(b)) = (f.next(), f.next()) else {
            continue;
        };
        if a == "commit" {
            header = is_hex_id(b).then(|| (b.to_ascii_lowercase(), ids(f)));
            continue;
        }
        let Ok(t) = a.parse::<i64>() else { continue };
        if let Some((sha, parents)) = header.take() {
            let ct = b.parse::<i64>().unwrap_or(t);
            out.push((ct, sha, parents, t));
        } else if is_hex_id(b) {
            out.push((t, b.to_ascii_lowercase(), ids(f), t));
        }
    }
    out
}

/// Every commit fetched with `rev-list` this session, so a rebuild after a
/// ref moved fetches only the new ones (`rev-list <new tips> --not <known
/// tips>`). Closed under parents: a commit is only ever added together with
/// the ancestors not known yet, so everything below a known commit is known.
#[derive(Default)]
pub struct Known {
    commits: Vec<RevCommit>,
    /// Parent slots of each commit (parents never fetched are left out:
    /// shallow boundaries, missing objects).
    parents: Vec<Vec<u32>>,
    index: HashMap<String, u32>,
    /// Fetched with author times (`--format=%at %ct`), for author-date order.
    with_author: bool,
}

impl Known {
    pub fn with_author(&self) -> bool {
        self.with_author
    }

    /// Records how the commits are being fetched (only before the first).
    pub fn set_with_author(&mut self, on: bool) {
        if self.commits.is_empty() {
            self.with_author = on;
        }
    }

    pub fn len(&self) -> usize {
        self.commits.len()
    }

    pub fn contains(&self, sha: &str) -> bool {
        self.index.contains_key(sha)
    }

    /// Adds the commits of a `rev-list` output not known yet; returns how many.
    pub fn add_revlist(&mut self, data: &[u8]) -> usize {
        self.add(parse_revlist(data))
    }

    fn add(&mut self, commits: Vec<RevCommit>) -> usize {
        let first = self.commits.len();
        for c in commits {
            if !self.index.contains_key(&c.1) {
                self.index.insert(c.1.clone(), self.commits.len() as u32);
                self.commits.push(c);
            }
        }
        // parents come after their children in the output: link once all are in
        for i in first..self.commits.len() {
            let ps = self.commits[i]
                .2
                .iter()
                .filter_map(|p| self.index.get(p.as_str()).copied())
                .collect();
            self.parents.push(ps);
        }
        self.commits.len() - first
    }

    /// Slots reachable from `tips` (ids not known are skipped).
    fn reachable(&self, tips: &[String]) -> Vec<u32> {
        let mut seen = vec![false; self.commits.len()];
        let mut stack: Vec<u32> = tips
            .iter()
            .filter_map(|t| self.index.get(t.as_str()).copied())
            .collect();
        let mut out = Vec::new();
        while let Some(i) = stack.pop() {
            if std::mem::replace(&mut seen[i as usize], true) {
                continue;
            }
            out.push(i);
            stack.extend(
                self.parents[i as usize]
                    .iter()
                    .filter(|&&p| !seen[p as usize]),
            );
        }
        out
    }
}

impl Graph {
    /// Lays out the commits of `revlist` (the output of `rev-list --parents
    /// --timestamp` over [`tips`]) as `ratatosk serve` would.
    #[cfg(test)]
    pub fn build(snap: Snapshot, filter: GraphFilter, revlist: &[u8]) -> Graph {
        let mut known = Known::default();
        known.add_revlist(revlist);
        let nodes: Vec<u32> = (0..known.len() as u32).collect();
        // the time the output carries: author time when fetched with it
        let time: Vec<i64> = known.commits.iter().map(|c| c.3).collect();
        Self::assemble(snap, filter, &known, &nodes, &time)
    }

    /// Lays out what is reachable from the tips of `snap` among `known`
    /// (fetched with author and commit times, so every order works).
    pub fn build_known(snap: Snapshot, filter: GraphFilter, known: &Known) -> Graph {
        let nodes = known.reachable(&tips(&snap, &filter));
        let by_author = filter.order == GraphOrder::AuthorDate;
        let time: Vec<i64> = known
            .commits
            .iter()
            .map(|c| if by_author { c.3 } else { c.0 })
            .collect();
        Self::assemble(snap, filter, known, &nodes, &time)
    }

    fn assemble(
        snap: Snapshot,
        filter: GraphFilter,
        known: &Known,
        nodes: &[u32],
        time: &[i64],
    ) -> Graph {
        let commits = &known.commits;
        let parents = &known.parents;
        let head_slot = snap
            .head_id
            .as_deref()
            .and_then(|h| known.index.get(h).copied());
        let order = graph::order_commits(filter.order, nodes, parents, time, head_slot);

        let mut row_of_slot = vec![u32::MAX; commits.len()];
        for (r, &s) in order.iter().enumerate() {
            row_of_slot[s as usize] = r as u32;
        }
        let mut parent_start = Vec::with_capacity(order.len() + 1);
        let mut parent_rows = Vec::with_capacity(order.len() + order.len() / 8);
        parent_start.push(0);
        for &s in &order {
            for &p in &parents[s as usize] {
                let pr = row_of_slot[p as usize];
                if pr != u32::MAX {
                    parent_rows.push(pr);
                }
            }
            parent_start.push(parent_rows.len() as u32);
        }
        let shas: Vec<String> = order
            .iter()
            .map(|&s| commits[s as usize].1.clone())
            .collect();
        let parent_ids: Vec<Vec<String>> = order
            .iter()
            .map(|&s| commits[s as usize].2.clone())
            .collect();
        let commit_time: Vec<i64> = order.iter().map(|&s| commits[s as usize].0).collect();
        let row_of: HashMap<String, u32> = shas
            .iter()
            .enumerate()
            .map(|(r, s)| (s.clone(), r as u32))
            .collect();

        // line colors follow branch names (local names win over remote ones)
        let mut seed_name: HashMap<u32, String> = HashMap::new();
        for r in snap.refs.iter().rev() {
            let Some(&row) = row_of.get(&r.id) else {
                continue;
            };
            let name = if let Some(n) = r.full.strip_prefix("refs/heads/") {
                n.to_string()
            } else if let Some(n) = r.full.strip_prefix("refs/remotes/") {
                match n.split_once('/') {
                    Some((_, b)) if b != "HEAD" => b.to_string(),
                    _ => continue,
                }
            } else {
                continue;
            };
            seed_name.insert(row, name);
        }
        let seeds: Vec<u64> = (0..shas.len())
            .map(|r| match seed_name.get(&(r as u32)) {
                Some(n) => graph::stable_hash(n.as_bytes()),
                None => graph::stable_hash(&hex_bytes(&shas[r])),
            })
            .collect();
        let layout = {
            let ps =
                |r: usize| &parent_rows[parent_start[r] as usize..parent_start[r + 1] as usize];
            graph::layout(shas.len(), ps, |r| seeds[r])
        };
        let mut g = Graph {
            shas,
            row_of,
            parent_ids,
            commit_time,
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
            snap,
            filter,
        };
        g.labels = g.make_labels();
        g.refs = g.make_refs();
        g
    }

    pub fn total(&self) -> u32 {
        self.shas.len() as u32
    }

    pub fn row_of(&self, sha: &str) -> Option<u32> {
        self.row_of.get(sha).copied()
    }

    fn row_parents(&self, row: usize) -> &[u32] {
        &self.parent_rows[self.parent_start[row] as usize..self.parent_start[row + 1] as usize]
    }

    fn make_labels(&self) -> HashMap<u32, Vec<RefLabel>> {
        let snap = &self.snap;
        let mut labels: HashMap<u32, Vec<RefLabel>> = HashMap::new();
        let mut push = |id: &str, name: String, kind: RefKind| {
            if let Some(row) = self.row_of(id) {
                labels.entry(row).or_default().push(RefLabel {
                    name,
                    kind,
                    color: self.layout.color[row as usize],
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

    fn make_refs(&self) -> Refs {
        let snap = &self.snap;
        let by_name: HashMap<&str, &RefEntry> =
            snap.refs.iter().map(|r| (r.full.as_str(), r)).collect();
        let color_of = |id: &str| {
            self.row_of(id)
                .map(|r| self.layout.color[r as usize])
                .unwrap_or(0)
        };
        let branch = |r: &RefEntry| Branch {
            name: short_name(&r.full).to_string(),
            sha: r.id.clone(),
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
            if let Some(up) = &r.upstream {
                if let Some(u) = by_name.get(up.as_str()) {
                    b.upstream = Some(short_name(up).to_string());
                    if let (Some(a), Some(z)) = (self.row_of(&r.id), self.row_of(&u.id)) {
                        (b.ahead, b.behind) =
                            graph::ahead_behind(a, z, |row| self.row_parents(row));
                    }
                }
            }
            local.push(b);
        }
        let mut names: Vec<String> = snap.remote_urls.iter().map(|(n, _)| n.clone()).collect();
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
        let mut remotes: Vec<Remote> = names
            .iter()
            .map(|n| Remote {
                name: n.clone(),
                url: snap
                    .remote_urls
                    .iter()
                    .find(|(rn, _)| rn == n)
                    .map(|(_, u)| u.clone()),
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
                let t = self
                    .row_of(&r.id)
                    .map(|row| self.commit_time[row as usize])
                    .unwrap_or(i64::MIN);
                (
                    t,
                    Tag {
                        name: short_name(&r.full).to_string(),
                        sha: r.id.clone(),
                    },
                )
            })
            .collect();
        tags.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
        let head = match (&snap.head_ref, &snap.head_id) {
            (Some(r), _) => Some(short_name(r).to_string()),
            (None, Some(id)) => Some(id.clone()),
            _ => None,
        };
        Refs {
            head,
            local,
            remotes,
            tags: tags.into_iter().map(|(_, t)| t).collect(),
            stashes: snap.stashes.clone(),
            submodules: vec![],
        }
    }

    /// Row range of a page (clamped).
    pub fn page_range(&self, offset: u32, limit: u32) -> (usize, usize) {
        let start = (offset as usize).min(self.shas.len());
        let end = start.saturating_add(limit as usize).min(self.shas.len());
        (start, end)
    }

    /// Rows `offset..offset + limit`, as `ratatosk serve` pages them. `metas`
    /// must hold the commits of that range (see [`Graph::page_range`]).
    pub fn page(
        &self,
        offset: u32,
        limit: u32,
        compact: bool,
        metas: &HashMap<String, Meta>,
    ) -> (Vec<GraphRow>, Option<Vec<Option<u16>>>) {
        let (start, end) = self.page_range(offset, limit);
        let parents = |r| self.row_parents(r);
        let seeds = |r| self.seeds[r];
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
        let empty = Meta::default();
        let mut size = 0usize;
        let mut rows = Vec::with_capacity(end - start);
        for r in start..end {
            let sha = &self.shas[r];
            let m = metas.get(sha).unwrap_or(&empty);
            let CompactDown { down, bends } = downs.next().unwrap_or_default();
            let row = GraphRow {
                short: sha[..7.min(sha.len())].to_string(),
                sha: sha.clone(),
                parents: self.parent_ids[r].clone(),
                summary: m.summary.clone(),
                author: m.author.clone(),
                email: m.email.clone(),
                time: m.time,
                lane: self.layout.lane[r],
                color: self.layout.color[r],
                down,
                refs: self.labels.get(&(r as u32)).cloned().unwrap_or_default(),
                bends,
            };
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

    /// Full id, or a hex prefix (first match, newest first).
    pub fn find(&self, sha: &str) -> Option<u32> {
        let sha = sha.trim().to_ascii_lowercase();
        if sha.len() < 4 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        if let Some(r) = self.row_of(&sha) {
            return Some(r);
        }
        self.shas
            .iter()
            .position(|s| s.starts_with(&sha))
            .map(|r| r as u32)
    }

    /// Rows whose summary, author name/email or id match, newest first.
    pub fn search(&self, query: &str, limit: u32, metas: &HashMap<String, Meta>) -> Vec<u32> {
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return Vec::new();
        }
        let hex = q.len() >= 4 && q.bytes().all(|b| b.is_ascii_hexdigit());
        let mut hits = Vec::new();
        let contains = |hay: &str| hay.to_lowercase().contains(&q);
        for (r, sha) in self.shas.iter().enumerate() {
            let m = metas.get(sha);
            let hit = (hex && sha.starts_with(&q))
                || m.is_some_and(|m| {
                    contains(&m.summary) || contains(&m.author) || contains(&m.email)
                });
            if hit {
                hits.push(r as u32);
                if hits.len() >= limit as usize {
                    break;
                }
            }
        }
        hits
    }
}

/// The raw bytes of a hex id (what the server hashes for a color seed).
fn hex_bytes(hex: &str) -> Vec<u8> {
    hex.as_bytes()
        .chunks(2)
        .filter_map(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(rc: i32, data: &[u8]) -> Part {
        Part {
            rc,
            data: data.to_vec(),
        }
    }

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const C: &str = "cccccccccccccccccccccccccccccccccccccccc";
    const T: &str = "dddddddddddddddddddddddddddddddddddddddd";

    fn snapshot() -> Snapshot {
        let refs = format!(
            "{A} commit {A} refs/heads/main refs/remotes/origin/main\n\
             {B} commit {B} refs/heads/topic \n\
             {C} commit {C} refs/remotes/origin/main\n\
             {B} commit {T} refs/tags/v1 \n\
             {T} tree {T} refs/tags/tree \n\
             {T}^{{}} missing\n"
        );
        let stash = format!("{C} On main: wip\0{B} WIP on topic: x\0");
        let urls = b"remote.origin.url\nssh://example.invalid/r.git\0";
        parse_snapshot(&[
            part(0, refs.as_bytes()),
            part(0, b"refs/heads/main\n"),
            part(0, format!("{A}\n").as_bytes()),
            part(0, stash.as_bytes()),
            part(0, urls),
        ])
    }

    #[test]
    fn snapshot_parses_refs_head_stashes_and_remotes() {
        let s = snapshot();
        assert_eq!(s.head_ref.as_deref(), Some("refs/heads/main"));
        assert_eq!(s.head_id.as_deref(), Some(A));
        let v1 = s.refs.iter().find(|r| r.full == "refs/tags/v1").unwrap();
        assert_eq!(v1.id, B, "annotated tags peel to their commit");
        assert!(v1.commit);
        let tree = s.refs.iter().find(|r| r.full == "refs/tags/tree").unwrap();
        assert!(!tree.commit, "a tag of a tree is not a tip");
        let main = s.refs.iter().find(|r| r.full == "refs/heads/main").unwrap();
        assert_eq!(main.upstream.as_deref(), Some("refs/remotes/origin/main"));
        assert_eq!(s.stashes.len(), 2);
        assert_eq!(s.stashes[1].message, "WIP on topic: x");
        assert_eq!(s.stashes[1].index, 1);
        assert_eq!(
            s.remote_urls,
            vec![("origin".into(), "ssh://example.invalid/r.git".into())]
        );
        // detached / unborn
        let d = parse_snapshot(&[part(0, b""), part(1, b""), part(1, b"")]);
        assert_eq!(d.head_ref, None);
        assert_eq!(d.head_id, None);
        assert_eq!(tips(&s, &GraphFilter::default()), vec![A, B, C]);
        let solo = GraphFilter {
            hidden: vec![],
            solo: vec!["topic".into()],
            ..Default::default()
        };
        assert_eq!(tips(&s, &solo), vec![A, B]);
    }

    #[test]
    fn revlist_with_author_dates_orders_by_them() {
        // A merges B and C (both children of nothing here); by commit time B
        // comes first, by author time C
        let plain = format!("30 {A} {B} {C}\n20 {B}\n10 {C}\n");
        let commits = parse_revlist(plain.as_bytes());
        assert_eq!(
            commits[0],
            (30, A.to_string(), vec![B.into(), C.into()], 30)
        );
        let with_author = format!("commit {A} {B} {C}\n7 30\ncommit {B}\n1 20\ncommit {C}\n5 10\n");
        let commits = parse_revlist(with_author.as_bytes());
        assert_eq!(commits.len(), 3);
        assert_eq!(commits[1], (20, B.to_string(), vec![], 1));
        let by = |order, data: &str| {
            let filter = GraphFilter {
                order,
                ..Default::default()
            };
            Graph::build(snapshot(), filter, data.as_bytes()).shas
        };
        assert_eq!(by(GraphOrder::CommitDate, &plain), vec![A, B, C]);
        assert_eq!(by(GraphOrder::AuthorDate, &with_author), vec![A, C, B]);
        let g = Graph::build(
            snapshot(),
            GraphFilter {
                order: GraphOrder::AuthorDate,
                ..Default::default()
            },
            with_author.as_bytes(),
        );
        assert_eq!(g.commit_time, vec![30, 10, 20], "commit times kept");
    }

    #[test]
    fn graph_matches_the_shared_layout() {
        // C <- B <- A (main), origin/main at C, topic at B
        let revlist = format!("30 {A} {B}\n20 {B} {C}\n10 {C}\n");
        let g = Graph::build(snapshot(), GraphFilter::default(), revlist.as_bytes());
        assert_eq!(g.shas, vec![A, B, C]);
        assert_eq!(g.total(), 3);
        let main = &g.refs.local.iter().find(|b| b.name == "main").unwrap();
        assert!(main.is_head);
        assert_eq!(main.upstream.as_deref(), Some("origin/main"));
        assert_eq!((main.ahead, main.behind), (2, 0));
        assert_eq!(g.refs.remotes[0].branches[0].name, "origin/main");
        assert_eq!(
            g.refs.tags[0].name, "v1",
            "tags with a commit sort before others"
        );
        let metas: HashMap<String, Meta> = parse_metas(
            format!("\x1e{A}\0Ann\0ann@example.com\05\0top\n\x1e{B}\0Bo\0b@example.com\04\0mid\n")
                .as_bytes(),
            true,
        )
        .into_iter()
        .collect();
        let (rows, colors) = g.page(0, 10, true, &metas);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].summary, "top");
        assert_eq!(rows[0].time, 5);
        assert_eq!(rows[0].parents, vec![B.to_string()]);
        assert_eq!(rows[2].author, "", "missing metas leave the row blank");
        assert!(colors.is_some());
        assert!(rows[0].refs.iter().any(|l| l.kind == RefKind::Head));
        assert_eq!(g.find("bbbb"), Some(1));
        assert_eq!(g.search("ann", 10, &metas), vec![0]);
        assert_eq!(g.search("MID", 10, &metas), vec![1]);
    }
}
