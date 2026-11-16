//! Commit ordering and lane layout shared by `ratatosk serve` and the app's
//! agentless mode. Pure functions over row/commit indices so they can be
//! tested without a repository.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use ratatosk_protocol::{GraphOrder, Segment};

/// Number of palette entries the app knows about (`color` is always `< PALETTE`).
pub const PALETTE: u16 = 8;

/// Orders `nodes` so every commit comes before all of its parents and branch
/// lines stay together (like `git log --graph --topo-order`): each branch's
/// first-parent chain is emitted in one run instead of interleaving with
/// other branches by date, and a merged-in branch comes right under its merge
/// commit, so its lane closes quickly. Tips start newest commit time first.
/// Emitting the main line first instead leaves every merged topic's lane open
/// until the main line reaches its fork point: on git.git (before lines were
/// joined) that measured 382 lanes wide against 280 this way.
///
/// `parents[i]` holds the parent indices of node `i`; parents outside `nodes`
/// are ignored. `nodes` must not contain duplicates. Indices refer to a shared
/// space of size `parents.len()`.
pub fn topo_order(
    nodes: &[u32],
    parents: &[impl AsRef<[u32]>],
    time: &[i64],
    prefer: Option<u32>,
) -> Vec<u32> {
    const ABSENT: u32 = u32::MAX;
    let n = parents.len();
    // children not yet emitted, per node; ABSENT marks nodes outside the set
    let mut pending = vec![ABSENT; n];
    for &c in nodes {
        pending[c as usize] = 0;
    }
    for &c in nodes {
        for &p in parents[c as usize].as_ref() {
            if pending[p as usize] != ABSENT {
                pending[p as usize] += 1;
            }
        }
    }
    let mut tips: Vec<u32> = nodes
        .iter()
        .copied()
        .filter(|&c| pending[c as usize] == 0)
        .collect();
    // oldest first, so the newest tip is on top of the stack; among tips of
    // the same second, `prefer` (HEAD) goes first
    tips.sort_by_key(|&c| (time[c as usize], Some(c) == prefer, Reverse(c)));
    let mut stack = tips;
    let mut out = Vec::with_capacity(nodes.len());
    while let Some(c) = stack.pop() {
        out.push(c);
        // the last parent ends up on top: a merged branch is emitted right
        // under its merge, before the main line resumes (as `git log --graph`)
        for &p in parents[c as usize].as_ref().iter() {
            let slot = &mut pending[p as usize];
            if *slot == ABSENT {
                continue;
            }
            *slot -= 1;
            if *slot == 0 {
                stack.push(p);
            }
        }
    }
    debug_assert_eq!(out.len(), nodes.len(), "commit graph has a cycle");
    out
}

/// Orders `nodes` for `order`: [`topo_order`] for [`GraphOrder::Topo`],
/// [`date_order`] for the date orders. `time` is the key the order sorts by:
/// author time for [`GraphOrder::AuthorDate`], commit time otherwise (topo
/// order uses it for its tips only). Same index rules as [`topo_order`].
pub fn order_commits(
    order: GraphOrder,
    nodes: &[u32],
    parents: &[impl AsRef<[u32]>],
    time: &[i64],
    prefer: Option<u32>,
) -> Vec<u32> {
    match order {
        GraphOrder::Topo => topo_order(nodes, parents, time, prefer),
        GraphOrder::CommitDate | GraphOrder::AuthorDate => date_order(nodes, parents, time, prefer),
    }
}

/// Orders `nodes` newest `time` first while still emitting every commit
/// before all of its parents (like `git log --date-order`, or
/// `--author-date-order` when `time` holds author times): of the commits whose
/// children are all out, the newest comes next. Branches interleave by date,
/// so lines stay open longer and the graph gets wider than [`topo_order`].
/// Ties go to `prefer` (HEAD), then to the commit that became ready first, as
/// git's priority queue does. Same index rules as [`topo_order`].
pub fn date_order(
    nodes: &[u32],
    parents: &[impl AsRef<[u32]>],
    time: &[i64],
    prefer: Option<u32>,
) -> Vec<u32> {
    const ABSENT: u32 = u32::MAX;
    let n = parents.len();
    let mut pending = vec![ABSENT; n];
    for &c in nodes {
        pending[c as usize] = 0;
    }
    for &c in nodes {
        for &p in parents[c as usize].as_ref() {
            if pending[p as usize] != ABSENT {
                pending[p as usize] += 1;
            }
        }
    }
    let mut tips: Vec<u32> = nodes
        .iter()
        .copied()
        .filter(|&c| pending[c as usize] == 0)
        .collect();
    // newest first (HEAD first within a second); ties among tips keep this
    // order through the queue's insertion sequence
    tips.sort_by_key(|&c| (Reverse(time[c as usize]), Some(c) != prefer, c));
    // max-heap on (time, preferred, earliest insertion)
    let mut ready: BinaryHeap<(i64, bool, Reverse<u64>, u32)> = BinaryHeap::new();
    let mut seq: u64 = 0;
    let mut push = |ready: &mut BinaryHeap<_>, c: u32| {
        ready.push((time[c as usize], Some(c) == prefer, Reverse(seq), c));
        seq += 1;
    };
    for c in tips {
        push(&mut ready, c);
    }
    let mut out = Vec::with_capacity(nodes.len());
    while let Some((_, _, _, c)) = ready.pop() {
        out.push(c);
        for &p in parents[c as usize].as_ref() {
            let slot = &mut pending[p as usize];
            if *slot == ABSENT {
                continue;
            }
            *slot -= 1;
            if *slot == 0 {
                push(&mut ready, p);
            }
        }
    }
    debug_assert_eq!(out.len(), nodes.len(), "commit graph has a cycle");
    out
}

/// Rows between stored lane states. A page's `down` segments are replayed
/// from the nearest stored state instead of being kept for every row, which
/// would cost tens of MB on wide histories.
const CHECKPOINT: usize = 128;

/// Lane layout of a whole graph, indexed by row.
#[derive(Debug, Default, Clone)]
pub struct Layout {
    pub lane: Vec<u16>,
    pub color: Vec<u16>,
    /// Lane state before row `i * CHECKPOINT`.
    checkpoints: Vec<Lanes>,
    /// Widest row, in lanes.
    pub width: u16,
}

#[derive(Debug, Clone, Copy)]
struct Lane {
    /// Row of the commit this lane is heading for.
    target: u32,
    /// Row whose edge opened the lane; it passes through the rows after that.
    born: u32,
    color: u16,
    /// Opened by a child that has `target` as its first parent.
    first_parent: bool,
}

type Lanes = Vec<Option<Lane>>;

/// Picks a palette index for a new line: the seed decides, but the colors of the
/// neighbouring lanes are skipped so adjacent lines stay distinguishable.
fn pick_color(seed: u64, lanes: &[Option<Lane>], slot: usize, also_avoid: Option<u16>) -> u16 {
    let base = (seed % PALETTE as u64) as u16;
    let color_at = |i: usize| lanes.get(i).copied().flatten().map(|l| l.color);
    let near = |c: u16| {
        Some(c) == also_avoid
            || (slot > 0 && color_at(slot - 1) == Some(c))
            || color_at(slot + 1) == Some(c)
    };
    (0..PALETTE)
        .map(|i| (base + i) % PALETTE)
        .find(|&c| !near(c))
        .unwrap_or(base)
}

/// Leftmost column that is empty below this row and not in use at it
/// (`busy_here`), so a new line never starts in a column another line is
/// leaving.
fn free_slot(lanes: &mut Lanes, busy_here: &[bool]) -> usize {
    match (0..lanes.len())
        .find(|&c| lanes[c].is_none() && !busy_here.get(c).copied().unwrap_or(false))
    {
        Some(i) => i,
        None => {
            lanes.push(None);
            lanes.len() - 1
        }
    }
}

/// Where row `r`'s dot goes: the lane its first-parent child opened, else any
/// lane heading for it, else the leftmost free column. The flag says whether
/// a lane was heading for it.
fn dot_lane(lanes: &Lanes, r: u32) -> (usize, bool) {
    let mut any = None;
    for (k, l) in lanes.iter().enumerate() {
        if let Some(l) = l {
            if l.target == r {
                if l.first_parent {
                    return (k, true);
                }
                any.get_or_insert(k);
            }
        }
    }
    match any {
        Some(k) => (k, true),
        None => (
            lanes
                .iter()
                .position(Option::is_none)
                .unwrap_or(lanes.len()),
            false,
        ),
    }
}

/// A passing lane that shifts left during one row (compaction): (from, to).
type Move = (u16, u16);
/// A lane that ends by bending into the commit's first-parent lane, because
/// both head for the same commit: (from, to, color).
type Redirect = (u16, u16, u16);

/// What one row did to the lanes besides placing its dot.
#[derive(Default)]
struct RowChanges {
    moves: Vec<Move>,
    redirects: Vec<Redirect>,
}

impl RowChanges {
    fn clear(&mut self) {
        self.moves.clear();
        self.redirects.clear();
    }
}

/// Moves the lane state past `row` and returns its (lane, color).
///
/// Rules:
/// - one lane per target commit: lines heading for the same commit join as
///   early as possible and are one line from then on (as `git log --graph`
///   draws them); this is what keeps wide histories narrow;
/// - the first parent continues the commit's lane; when another lane already
///   heads for it, the leftmost survives (a lane to the right bends into the
///   commit's lane, or the commit's edge joins a lane to the left);
/// - further parents join a lane already heading for them, or open one;
/// - otherwise a lane changes column only by shifting left into columns that
///   are free in this row and the next, never into a column a line with a
///   different target is using;
/// - freed columns are reused from the left.
fn step(
    lanes: &mut Lanes,
    row: usize,
    parents: &[u32],
    seed: &impl Fn(usize) -> u64,
    ch: &mut RowChanges,
) -> (u16, u16) {
    let r = row as u32;
    let (cl, existing) = dot_lane(lanes, r);
    if cl == lanes.len() {
        lanes.push(None);
    }
    let color = match (existing, lanes[cl]) {
        (true, Some(l)) => l.color,
        _ => pick_color(seed(row), lanes, cl, None),
    };
    // columns in use at this row's centre: the dot, and lanes passing through
    let mut busy_here: Vec<bool> = lanes
        .iter()
        .map(|l| matches!(l, Some(x) if x.target != r))
        .collect();
    busy_here[cl] = true;
    for l in lanes.iter_mut() {
        if matches!(l, Some(x) if x.target == r) {
            *l = None;
        }
    }
    let heading = |lanes: &Lanes, p: u32| {
        lanes
            .iter()
            .position(|l| matches!(l, Some(x) if x.target == p))
    };
    for (i, &p) in parents.iter().enumerate() {
        if parents[..i].contains(&p) {
            continue;
        }
        let fresh = Lane {
            target: p,
            born: r,
            color,
            first_parent: true,
        };
        match (i, heading(lanes, p)) {
            (0, None) => lanes[cl] = Some(fresh),
            (0, Some(k)) if k > cl => {
                let old = lanes[k].take().expect("lane heading for p");
                ch.redirects.push((k as u16, cl as u16, old.color));
                lanes[cl] = Some(fresh);
            }
            // joins the lane already heading there (drawn by `down_of`)
            (_, Some(_)) => {}
            (_, None) => {
                let k = free_slot(lanes, &busy_here);
                let c = pick_color(seed(p as usize), lanes, k, Some(color));
                lanes[k] = Some(Lane {
                    target: p,
                    born: r,
                    color: c,
                    first_parent: false,
                });
            }
        }
    }
    if COMPACT {
        for k in 1..lanes.len() {
            let Some(l) = lanes[k] else { continue };
            if l.born >= r {
                continue; // starts at the dot this row
            }
            // leftmost j such that every column j..k is free here and below
            let mut j = k;
            while j > 0 && !busy_here.get(j - 1).copied().unwrap_or(false) && lanes[j - 1].is_none()
            {
                j -= 1;
            }
            if j < k {
                lanes[j] = lanes[k].take();
                ch.moves.push((k as u16, j as u16));
            }
        }
    }
    while matches!(lanes.last(), Some(None)) {
        lanes.pop();
    }
    (cl as u16, color)
}

/// Whether passing lanes shift left into columns that are free in both rows.
const COMPACT: bool = true;

/// Segments between row `r` and the next, with the commit each one heads
/// for, from the lane state right after `r`.
fn down_of(
    lanes: &Lanes,
    r: u32,
    cl: u16,
    parents: &[u32],
    ch: &RowChanges,
    next_dot: Option<u16>,
) -> Vec<(Segment, u32)> {
    // (from, column after this row, color, target)
    let mut segs: Vec<(u16, u16, u16, u32)> =
        Vec::with_capacity(lanes.len() + parents.len() + ch.redirects.len());
    for &(from, to, color) in &ch.redirects {
        let target = lanes[to as usize].map(|l| l.target).unwrap_or(u32::MAX);
        segs.push((from, to, color, target));
    }
    for (k, l) in lanes.iter().enumerate() {
        let Some(l) = l else { continue };
        let from = if l.born < r {
            ch.moves
                .iter()
                .find(|m| m.1 as usize == k)
                .map(|m| m.0)
                .unwrap_or(k as u16)
        } else {
            // the first-parent lane, or one this commit's merge edge opened
            cl
        };
        segs.push((from, k as u16, l.color, l.target));
    }
    // edges that join a lane already heading for that parent
    for (i, &p) in parents.iter().enumerate() {
        if parents[..i].contains(&p) {
            continue;
        }
        let joined = lanes
            .iter()
            .enumerate()
            .find_map(|(k, l)| l.filter(|l| l.target == p).map(|l| (k, l)));
        if let Some((k, l)) = joined {
            if l.born < r {
                segs.push((cl, k as u16, l.color, p));
            }
        }
    }
    let mut out: Vec<(Segment, u32)> = segs
        .into_iter()
        .map(|(from, slot, color, target)| {
            let to = match next_dot {
                Some(d) if target == r + 1 => d,
                _ => slot,
            };
            (Segment { from, to, color }, target)
        })
        .collect();
    out.sort_unstable_by_key(|(s, _)| (s.to, s.from));
    out.dedup_by_key(|(s, _)| (s.from, s.to));
    out
}

/// Lays out rows that are already in topological order (children first).
///
/// `parents(row)` yields the parent rows of `row` (each greater than `row`,
/// first parent first). `seed(row)` gives a stable number for picking the
/// color of a line that starts at `row` (a branch tip or a merged-in parent);
/// hash a branch name or the commit id.
pub fn layout<'a, P, S>(rows: usize, parents: P, seed: S) -> Layout
where
    P: Fn(usize) -> &'a [u32],
    S: Fn(usize) -> u64,
{
    let mut out = Layout {
        lane: Vec::with_capacity(rows),
        color: Vec::with_capacity(rows),
        checkpoints: Vec::with_capacity(rows / CHECKPOINT + 1),
        width: 0,
    };
    let mut lanes: Lanes = Vec::new();
    let mut ch = RowChanges::default();
    for row in 0..rows {
        if row % CHECKPOINT == 0 {
            out.checkpoints.push(lanes.clone());
        }
        let before = lanes.len() as u16;
        let (cl, color) = step(&mut lanes, row, parents(row), &seed, &mut ch);
        ch.clear();
        out.width = out.width.max(before).max(lanes.len() as u16).max(cl + 1);
        out.lane.push(cl);
        out.color.push(color);
    }
    out
}

impl Layout {
    pub fn len(&self) -> usize {
        self.lane.len()
    }

    pub fn is_empty(&self) -> bool {
        self.lane.is_empty()
    }

    /// `down` of every row in `start..end`. `parents` and `seed` must be the
    /// ones the layout was made with.
    pub fn downs<'a, P, S>(
        &self,
        start: usize,
        end: usize,
        parents: P,
        seed: S,
    ) -> Vec<Vec<Segment>>
    where
        P: Fn(usize) -> &'a [u32],
        S: Fn(usize) -> u64,
    {
        self.downs_with_targets(start, end, parents, seed)
            .into_iter()
            .map(|row| row.into_iter().map(|(s, _)| s).collect())
            .collect()
    }

    /// Like [`Layout::downs`], with the row each segment's line heads for.
    fn downs_with_targets<'a, P, S>(
        &self,
        start: usize,
        end: usize,
        parents: P,
        seed: S,
    ) -> Vec<Vec<(Segment, u32)>>
    where
        P: Fn(usize) -> &'a [u32],
        S: Fn(usize) -> u64,
    {
        let end = end.min(self.len());
        if start >= end {
            return Vec::new();
        }
        let cp = start / CHECKPOINT;
        let mut lanes = self.checkpoints[cp].clone();
        let mut ch = RowChanges::default();
        for row in cp * CHECKPOINT..start {
            step(&mut lanes, row, parents(row), &seed, &mut ch);
            ch.clear();
        }
        let mut out = Vec::with_capacity(end - start);
        for row in start..end {
            let (cl, _) = step(&mut lanes, row, parents(row), &seed, &mut ch);
            debug_assert_eq!(cl, self.lane[row], "replay diverged at row {row}");
            let next = (row + 1 < self.len()).then(|| dot_lane(&lanes, row as u32 + 1).0 as u16);
            out.push(down_of(&lanes, row as u32, cl, parents(row), &ch, next));
            ch.clear();
        }
        out
    }
}

/// FNV-1a; stable across runs and platforms, unlike `DefaultHasher`.
pub fn stable_hash(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// Commits reachable from `a` but not `b`, and from `b` but not `a`, with
/// `a` and `b` given as rows of a topologically ordered graph.
///
/// Walks rows in order, so by the time a row is visited every child has been
/// seen and its reachability flags are final; stops once only commits
/// reachable from both sides remain.
pub fn ahead_behind<'a, P>(a: u32, b: u32, parents: P) -> (u32, u32)
where
    P: Fn(usize) -> &'a [u32],
{
    use std::collections::btree_map::{BTreeMap, Entry};
    const A: u8 = 1;
    const B: u8 = 2;
    let mut queue: BTreeMap<u32, u8> = BTreeMap::new();
    *queue.entry(a).or_default() |= A;
    *queue.entry(b).or_default() |= B;
    let mut only_mixed_left = 0usize; // queued rows that carry only one side
    only_mixed_left += queue.values().filter(|&&f| f != A | B).count();
    let (mut ahead, mut behind) = (0, 0);
    while only_mixed_left > 0 {
        let Some((row, flags)) = queue.pop_first() else {
            break;
        };
        if flags != A | B {
            only_mixed_left -= 1;
        }
        match flags {
            A => ahead += 1,
            B => behind += 1,
            _ => {}
        }
        for &p in parents(row as usize) {
            match queue.entry(p) {
                Entry::Vacant(v) => {
                    v.insert(flags);
                    if flags != A | B {
                        only_mixed_left += 1;
                    }
                }
                Entry::Occupied(mut o) => {
                    let old = *o.get();
                    let new = old | flags;
                    if old != A | B && new == A | B {
                        only_mixed_left -= 1;
                    }
                    *o.get_mut() = new;
                }
            }
        }
    }
    (ahead, behind)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A layout with every row's `down` computed up front.
    struct Laid {
        layout: Layout,
        downs: Vec<Vec<Segment>>,
        /// Row each segment's line heads for, aligned with `downs`.
        targets: Vec<Vec<u32>>,
    }

    impl std::ops::Deref for Laid {
        type Target = Layout;
        fn deref(&self) -> &Layout {
            &self.layout
        }
    }

    impl Laid {
        fn down(&self, r: usize) -> &[Segment] {
            &self.downs[r]
        }
    }

    fn laid(parents: &[Vec<u32>], seed: impl Fn(usize) -> u64 + Copy) -> Laid {
        let layout = layout(parents.len(), |r| &parents[r], seed);
        let with = layout.downs_with_targets(0, parents.len(), |r| &parents[r], seed);
        let downs = with
            .iter()
            .map(|row| row.iter().map(|(s, _)| *s).collect())
            .collect();
        let targets = with
            .iter()
            .map(|row| row.iter().map(|(_, t)| *t).collect())
            .collect();
        assert_eq!(
            layout.downs(0, parents.len(), |r| &parents[r], seed),
            downs,
            "downs and downs_with_targets agree"
        );
        Laid {
            layout,
            downs,
            targets,
        }
    }

    const ORDERS: [GraphOrder; 3] = [
        GraphOrder::Topo,
        GraphOrder::CommitDate,
        GraphOrder::AuthorDate,
    ];

    /// Random DAG with `n` nodes, returned as row parents in topological order.
    fn random_rows(n: usize, rnd: &mut impl FnMut(u64) -> u64) -> Vec<Vec<u32>> {
        random_rows_in(GraphOrder::Topo, n, rnd)
    }

    /// Random DAG with `n` nodes and random times, returned as row parents
    /// in `order`. Date orders get either times unrelated to the history or
    /// times that mostly fall from child to parent with some clock skew (as
    /// in real history, where author dates are older than commit dates).
    fn random_rows_in(
        order: GraphOrder,
        n: usize,
        rnd: &mut impl FnMut(u64) -> u64,
    ) -> Vec<Vec<u32>> {
        let (parents, order) = random_dag_order(order, n, rnd);
        let mut row_of = vec![0u32; n];
        for (r, &c) in order.iter().enumerate() {
            row_of[c as usize] = r as u32;
        }
        order
            .iter()
            .map(|&c| {
                parents[c as usize]
                    .iter()
                    .map(|&p| row_of[p as usize])
                    .collect()
            })
            .collect()
    }

    /// (parents by node, node order), with node `i`'s parents all `> i`.
    fn random_dag_order(
        order: GraphOrder,
        n: usize,
        rnd: &mut impl FnMut(u64) -> u64,
    ) -> (Vec<Vec<u32>>, Vec<u32>) {
        let (parents, time) = random_dag(order, n, rnd);
        let nodes: Vec<u32> = (0..n as u32).collect();
        let out = order_commits(order, &nodes, &parents, &time, None);
        (parents, out)
    }

    fn random_dag(
        order: GraphOrder,
        n: usize,
        rnd: &mut impl FnMut(u64) -> u64,
    ) -> (Vec<Vec<u32>>, Vec<i64>) {
        let mut parents: Vec<Vec<u32>> = vec![Vec::new(); n];
        for (i, ps) in parents.iter_mut().enumerate() {
            if i + 1 >= n || rnd(10) == 0 {
                continue;
            }
            let k = match rnd(10) {
                0 => 3,
                1 | 2 => 2,
                _ => 1,
            };
            for _ in 0..k {
                // mostly near parents, sometimes far ones, like real history
                let span = if rnd(4) == 0 {
                    n - i - 1
                } else {
                    (n - i - 1).min(8)
                };
                let p = i as u32 + 1 + rnd(span as u64) as u32;
                if !ps.contains(&p) {
                    ps.push(p);
                }
            }
        }
        let time: Vec<i64> = (0..n).map(|_| rnd(1000) as i64).collect();
        let time = match order {
            GraphOrder::Topo => time,
            _ if rnd(2) == 0 => time,
            _ => (0..n)
                .map(|i| (n - i) as i64 * 10 + rnd(60) as i64 - 30)
                .collect(),
        };
        (parents, time)
    }

    fn xorshift(mut state: u64) -> impl FnMut(u64) -> u64 {
        move |m: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % m.max(1)
        }
    }

    #[test]
    fn pages_replayed_from_checkpoints_match_full_layout() {
        let mut rnd = xorshift(0x1234_5678_9abc_def1);
        let rows = random_rows(1200, &mut rnd);
        let full = laid(&rows, |r| r as u64 * 31);
        check(&full, &rows);
        for start in [0usize, 1, 127, 128, 129, 600, 1100, 1199] {
            let page = full
                .layout
                .downs(start, start + 200, |r| &rows[r], |r| r as u64 * 31);
            let end = (start + 200).min(rows.len());
            assert_eq!(page.len(), end - start);
            assert_eq!(page, full.downs[start..end].to_vec(), "page at {start}");
        }
        assert!(full
            .layout
            .downs(1200, 1300, |r| &rows[r], |r| r as u64)
            .is_empty());
    }

    /// Pages of `l` in the compact encoding expand back to the full `down`
    /// exactly. Returns (full segments, compact segments + bend runs) over all
    /// pages.
    fn check_compact(
        l: &Laid,
        starts: impl IntoIterator<Item = usize>,
        len: usize,
    ) -> (usize, usize) {
        use ratatosk_protocol::{arriving_colors, compact_downs, expand_compact_downs};
        let (mut full_n, mut compact_n) = (0, 0);
        for start in starts {
            let end = (start + len).min(l.len());
            let colors = match start {
                0 => Vec::new(),
                s => arriving_colors(&l.downs[s - 1]),
            };
            let full = &l.downs[start..end];
            let compact = compact_downs(&colors, &l.lane[start..end], full)
                .unwrap_or_else(|| panic!("page at {start} cannot be encoded"));
            for (i, row) in compact.iter().enumerate() {
                // with this layout only the dot's own edges stay in `down`:
                // every other line keeps the color it arrived with
                for s in &row.down {
                    assert_eq!(s.from, l.lane[start + i], "row {}: {s:?} kept", start + i);
                }
                assert_eq!(row.bends.len() % 3, 0);
            }
            let rows: Vec<(u16, &[Segment], &[u16])> = l.lane[start..end]
                .iter()
                .zip(&compact)
                .map(|(&lane, c)| (lane, c.down.as_slice(), c.bends.as_slice()))
                .collect();
            assert_eq!(
                expand_compact_downs(&colors, &rows),
                full,
                "page at {start}"
            );
            full_n += full.iter().map(Vec::len).sum::<usize>();
            compact_n += compact
                .iter()
                .map(|c| c.down.len() + c.bends.len() / 3)
                .sum::<usize>();
        }
        (full_n, compact_n)
    }

    #[test]
    fn compact_pages_expand_to_full_downs() {
        let mut rnd = xorshift(0x1234_5678_9abc_def1);
        let rows = random_rows(1200, &mut rnd);
        let full = laid(&rows, |r| r as u64 * 31);
        // every start, short pages; and the checkpoint-crossing pages
        let (f, c) = check_compact(&full, 0..rows.len(), 7);
        assert!(c < f, "compact form is smaller ({c} of {f} segments)");
        check_compact(&full, [0, 1, 127, 128, 129, 600, 1100, 1199, 1200], 200);
        // the server's page path replays from checkpoints; same answer
        for start in [1usize, 300, 1000] {
            let replayed =
                full.layout
                    .downs(start - 1, start + 200, |r| &rows[r], |r| r as u64 * 31);
            assert_eq!(replayed, full.downs[start - 1..(start + 200).min(1200)]);
        }

        let mut rnd = xorshift(0x9e37_79b9_7f4a_7c15);
        for _ in 0..400 {
            let n = 2 + rnd(80) as usize;
            let rows = random_rows(n, &mut rnd);
            let l = laid(&rows, |r| r as u64);
            check_compact(&l, 0..n, 1 + rnd(n as u64) as usize);
        }
    }

    /// Builds rows from a list of (name, parent names) already in display
    /// order, lays them out, and checks the drawing invariants.
    fn lay(spec: &[(&str, &[&str])]) -> (Laid, Vec<Vec<u32>>) {
        let idx = |n: &str| spec.iter().position(|(m, _)| *m == n).unwrap() as u32;
        let parents: Vec<Vec<u32>> = spec
            .iter()
            .map(|(_, ps)| ps.iter().map(|p| idx(p)).collect())
            .collect();
        let l = laid(&parents, |r| stable_hash(spec[r].0.as_bytes()));
        check(&l, &parents);
        (l, parents)
    }

    /// The invariants a renderer relies on.
    fn check(l: &Laid, parents: &[Vec<u32>]) {
        let n = parents.len();
        assert_eq!(l.len(), n);
        for r in 0..n {
            let down = l.down(r);
            for s in down {
                assert!(s.color < PALETTE);
                // every line starting here is either the dot's own edge or the
                // continuation of a line that arrived from the row above
                if s.from != l.lane[r] {
                    assert!(r > 0, "row 0 segment not from its dot: {s:?}");
                    assert!(
                        l.down(r - 1).iter().any(|u| u.to == s.from),
                        "row {r}: segment {s:?} starts from nowhere"
                    );
                }
            }
            // no duplicate segments
            let mut seen = down.iter().map(|s| (s.from, s.to)).collect::<Vec<_>>();
            seen.sort();
            let before = seen.len();
            seen.dedup();
            assert_eq!(before, seen.len(), "row {r}: duplicate segments");
            // Two segments may share a column at the next row only as a join:
            // both lines head for the same commit, so from there on they are
            // one line. A shift into a column that a line with another target
            // is using (ending there, or leaving it) would draw two lines side
            // by side.
            let targets = &l.targets[r];
            for (i, a) in down.iter().enumerate() {
                for (j, b) in down.iter().enumerate() {
                    if i == j {
                        continue;
                    }
                    // lines leaving this row's dot together are a fork, not a meeting
                    let shared = a.to == b.to || (a.to == b.from && b.from != l.lane[r]);
                    assert!(
                        !shared || targets[i] == targets[j],
                        "row {r}: {a:?} (to row {}) meets {b:?} (to row {}) with another target",
                        targets[i],
                        targets[j]
                    );
                }
            }
            // every line arriving at the next row either ends at its dot or continues
            if r + 1 < n {
                for s in down {
                    let lands_on_dot = s.to == l.lane[r + 1];
                    let continues = l.down(r + 1).iter().any(|u| u.from == s.to);
                    assert!(lands_on_dot || continues, "row {r}: segment {s:?} dangles");
                }
            } else {
                assert!(down.is_empty(), "last row has lines below it");
            }
            // a dot's lane is never wider than needed
            assert!(l.lane[r] <= l.width);
        }
        // every parent edge is drawn, and never passes through another dot
        for (r, ps) in parents.iter().enumerate() {
            for &p in ps {
                assert!(edge_exists(l, r, p as usize), "edge {r} -> {p} missing");
            }
        }
        // lines that land on a dot belong to its children; lines leaving a dot
        // are its parent edges (edge_exists already proved nothing passes through)
        let mut child_count = vec![0usize; n];
        for ps in parents {
            let mut d = ps.clone();
            d.sort();
            d.dedup();
            for p in d {
                child_count[p as usize] += 1;
            }
        }
        for r in 0..n {
            let children = child_count[r];
            let landing = if r == 0 {
                0
            } else {
                l.down(r - 1).iter().filter(|s| s.to == l.lane[r]).count()
            };
            assert!(
                landing <= children,
                "row {r}: {landing} lines land on a dot with {children} children"
            );
            assert_eq!(
                children > 0,
                landing > 0,
                "row {r}: child edges vs landing lines"
            );
            let leaving = l.down(r).iter().filter(|s| s.from == l.lane[r]).count();
            let mut distinct = parents[r].clone();
            distinct.sort();
            distinct.dedup();
            assert_eq!(leaving, distinct.len(), "row {r}: one edge per parent");
        }
    }

    fn edge_exists(l: &Laid, from_row: usize, to_row: usize) -> bool {
        // follow columns row by row; branch on every matching segment
        let mut cols: Vec<u16> = vec![l.lane[from_row]];
        for r in from_row..to_row {
            let mut next = Vec::new();
            for &c in &cols {
                for s in l.down(r) {
                    if s.from == c {
                        next.push(s.to);
                    }
                }
            }
            // after the first row, lines may only travel through non-dot columns
            next.sort();
            next.dedup();
            if r + 1 == to_row {
                return next.contains(&l.lane[to_row]);
            }
            next.retain(|&c| c != l.lane[r + 1]);
            if next.is_empty() {
                return false;
            }
            cols = next;
        }
        false
    }

    fn lanes_of(l: &Laid) -> Vec<u16> {
        l.lane.clone()
    }

    #[test]
    fn linear() {
        let (l, _) = lay(&[("c", &["b"]), ("b", &["a"]), ("a", &[])]);
        assert_eq!(lanes_of(&l), vec![0, 0, 0]);
        assert_eq!(
            l.down(0),
            &[Segment {
                from: 0,
                to: 0,
                color: l.color[0]
            }]
        );
        assert!(l.down(2).is_empty());
        assert_eq!(l.color[0], l.color[2], "first-parent line keeps its color");
        assert_eq!(l.width, 1);
    }

    #[test]
    fn branch_and_merge() {
        // m merges f into main; f branched off a
        let (l, _) = lay(&[("m", &["b", "f"]), ("f", &["a"]), ("b", &["a"]), ("a", &[])]);
        assert_eq!(lanes_of(&l), vec![0, 1, 0, 0]);
        let d0: Vec<(u16, u16)> = l.down(0).iter().map(|s| (s.from, s.to)).collect();
        assert_eq!(d0, vec![(0, 0), (0, 1)]);
        // f's line ends in a's lane
        let d2: Vec<(u16, u16)> = l.down(2).iter().map(|s| (s.from, s.to)).collect();
        assert_eq!(d2, vec![(0, 0), (1, 0)]);
        assert_eq!(l.color[0], l.color[2]);
        assert_ne!(l.color[1], l.color[0]);
    }

    #[test]
    fn two_tips_fork() {
        let (l, _) = lay(&[("x", &["a"]), ("y", &["a"]), ("a", &[])]);
        assert_eq!(lanes_of(&l), vec![0, 1, 0]);
        let d1: Vec<(u16, u16)> = l.down(1).iter().map(|s| (s.from, s.to)).collect();
        assert_eq!(d1, vec![(0, 0), (1, 0)]);
    }

    #[test]
    fn octopus() {
        let (l, _) = lay(&[
            ("o", &["a", "b", "c", "d"]),
            ("d", &["r"]),
            ("c", &["r"]),
            ("b", &["r"]),
            ("a", &["r"]),
            ("r", &[]),
        ]);
        assert_eq!(l.lane[0], 0);
        assert_eq!(l.down(0).len(), 4);
        assert_eq!(l.width, 4);
        assert_eq!(l.lane[5], 0);
    }

    #[test]
    fn criss_cross() {
        // two merges that each merge the other's parent
        let (l, _) = lay(&[
            ("m1", &["a", "b"]),
            ("m2", &["b", "a"]),
            ("a", &["r"]),
            ("b", &["r"]),
            ("r", &[]),
        ]);
        assert!(l.width <= 4);
    }

    #[test]
    fn freed_lanes_are_reused() {
        // side branch s ends early (root), then another tip t later reuses lane 1
        let (l, _) = lay(&[
            ("a", &["b"]),
            ("s", &[]),
            ("b", &["c"]),
            ("t", &["c"]),
            ("c", &[]),
        ]);
        assert_eq!(lanes_of(&l), vec![0, 1, 0, 1, 0]);
    }

    #[test]
    fn merge_edge_meets_other_lines_only_at_the_dot() {
        // m2 merges x, which f already heads for: m2's edge keeps its own
        // line and meets f's line at x's dot, not before
        let (l, _) = lay(&[
            ("f", &["x"]),
            ("m2", &["a", "x"]),
            ("x", &["a"]),
            ("a", &[]),
        ]);
        assert_eq!(l.lane[0], 0);
        assert_eq!(l.lane[1], 1);
        let d1: Vec<(u16, u16)> = l.down(1).iter().map(|s| (s.from, s.to)).collect();
        // f's line 0->0 and m2's edges 1->1 (first parent) and 1->0, all
        // ending at x's dot in lane 0
        assert_eq!(d1, vec![(0, 0), (1, 0), (1, 1)]);
        assert_eq!(l.lane[2], 0);
    }

    #[test]
    fn lanes_compact_only_into_columns_free_in_both_rows() {
        // e ends t1's line in lane 1; one row later lane 1 is free at the row
        // and below, so t2's line (lane 2) shifts into it
        let (l, _) = lay(&[
            ("t0", &["z"]),
            ("t1", &["e"]),
            ("t2", &["y"]),
            ("e", &[]),
            ("z", &["w"]),
            ("w", &["y"]),
            ("y", &[]),
        ]);
        assert_eq!(l.lane[..4], [0, 1, 2, 1]);
        // at e's own row lane 1 holds the dot, so nothing moves yet
        assert!(l
            .down(3)
            .iter()
            .all(|s| s.from == s.to || s.from == l.lane[3]));
        let d4: Vec<(u16, u16)> = l.down(4).iter().map(|s| (s.from, s.to)).collect();
        assert_eq!(d4, vec![(0, 0), (2, 1)]);
        // y's lines meet at y's dot
        assert_eq!(l.lane[6], 0);
    }

    #[test]
    fn first_parent_lane_wins_when_two_lanes_meet() {
        // y's first parent is a; x reaches a as second parent of m
        let (l, _) = lay(&[("m", &["z", "a"]), ("y", &["a"]), ("z", &["a"]), ("a", &[])]);
        check(&l, &[vec![2, 3], vec![3], vec![3], vec![]]);
        // a lands in the leftmost first-parent lane (z's, lane 0)
        assert_eq!(l.lane[3], 0);
    }

    #[test]
    fn random_dags_hold_invariants() {
        // small deterministic PRNG so failures reproduce
        let mut rnd = xorshift(0x9e37_79b9_7f4a_7c15);
        for _ in 0..400 {
            let n = 2 + rnd(80) as usize;
            let rows = random_rows(n, &mut rnd);
            for (r, ps) in rows.iter().enumerate() {
                assert!(ps.iter().all(|&p| p as usize > r), "topo order broken");
            }
            let l = laid(&rows, |r| r as u64);
            check(&l, &rows);
        }
    }

    #[test]
    fn every_order_holds_invariants_and_encodes_compactly() {
        for (k, order) in ORDERS.into_iter().enumerate() {
            let mut rnd = xorshift(0x9e37_79b9_7f4a_7c15 ^ (k as u64 + 1) << 40);
            for _ in 0..400 {
                let n = 2 + rnd(80) as usize;
                let rows = random_rows_in(order, n, &mut rnd);
                for (r, ps) in rows.iter().enumerate() {
                    assert!(
                        ps.iter().all(|&p| p as usize > r),
                        "{order:?}: parent above"
                    );
                }
                let l = laid(&rows, |r| r as u64);
                check(&l, &rows);
                check_compact(&l, 0..n, 1 + rnd(n as u64) as usize);
            }
            // a long graph: pages replayed from checkpoints, compact pages
            let rows = random_rows_in(order, 1500, &mut rnd);
            let full = laid(&rows, |r| r as u64 * 31);
            check(&full, &rows);
            for start in [0usize, 1, 127, 128, 129, 700, 1400] {
                let page = full
                    .layout
                    .downs(start, start + 200, |r| &rows[r], |r| r as u64 * 31);
                let end = (start + 200).min(rows.len());
                assert_eq!(
                    page,
                    full.downs[start..end].to_vec(),
                    "{order:?} page {start}"
                );
            }
            let (f, c) = check_compact(&full, (0..rows.len()).step_by(50), 200);
            assert!(c < f, "{order:?}: compact form is smaller ({c} of {f})");
        }
    }

    #[test]
    fn date_order_is_newest_ready_commit_first() {
        // checked against the definition: every step takes the newest commit
        // whose children are all out (ties: the one that became ready first)
        let mut rnd = xorshift(0x2545_f491_4f6c_dd1d);
        for _ in 0..300 {
            let n = 1 + rnd(60) as usize;
            let (parents, time) = random_dag(GraphOrder::CommitDate, n, &mut rnd);
            let nodes: Vec<u32> = (0..n as u32).rev().collect();
            let out = date_order(&nodes, &parents, &time, None);
            assert_eq!(out.len(), n);
            let mut emitted = vec![false; n];
            let children_left = |emitted: &[bool], c: usize| {
                (0..n).any(|x| !emitted[x] && parents[x].contains(&(c as u32)))
            };
            let mut ready_since: Vec<Option<usize>> = (0..n)
                .map(|c| (!children_left(&emitted, c)).then_some(0))
                .collect();
            for (step, &c) in out.iter().enumerate() {
                let c = c as usize;
                assert!(!children_left(&emitted, c), "child after parent");
                for x in 0..n {
                    if emitted[x] || ready_since[x].is_none() {
                        continue;
                    }
                    assert!(time[x] <= time[c], "step {step}: {x} is newer than {c}");
                    if time[x] == time[c] {
                        assert!(
                            ready_since[x] >= ready_since[c],
                            "step {step}: {x} was ready before {c}"
                        );
                    }
                }
                emitted[c] = true;
                for x in 0..n {
                    if !emitted[x] && ready_since[x].is_none() && !children_left(&emitted, x) {
                        ready_since[x] = Some(step + 1);
                    }
                }
            }
        }
    }

    #[test]
    fn date_order_interleaves_branches_by_date() {
        // same history as the topo test: by date the topic interleaves with main
        let (m3, t2, m2, t1, m1) = (0u32, 1, 2, 3, 4);
        let parents = vec![vec![m2, t2], vec![t1], vec![m1], vec![m1], vec![]];
        let nodes = [0, 1, 2, 3, 4];
        let time = vec![10, 9, 8, 7, 1];
        assert_eq!(
            date_order(&nodes, &parents, &time, None),
            vec![m3, t2, m2, t1, m1]
        );
        assert_eq!(
            order_commits(GraphOrder::Topo, &nodes, &parents, &time, None),
            vec![m3, t2, t1, m2, m1]
        );
        // author dates can say otherwise; children still come first
        let author = vec![10, 2, 8, 3, 1];
        assert_eq!(
            order_commits(GraphOrder::AuthorDate, &nodes, &parents, &author, None),
            vec![m3, m2, t2, t1, m1]
        );
        // a parent newer than its child (clock skew) still waits for it
        let (child, parent) = (0u32, 1);
        let parents = vec![vec![parent], vec![]];
        assert_eq!(
            date_order(&[parent, child], &parents, &[5, 50], None),
            vec![child, parent]
        );
        // ties: HEAD first among tips, then whoever became ready first
        let (a, b, base) = (0u32, 1, 2);
        let parents = vec![vec![base], vec![base], vec![]];
        let time = vec![5, 5, 1];
        assert_eq!(
            date_order(&[0, 1, 2], &parents, &time, Some(b)),
            vec![b, a, base]
        );
        assert_eq!(
            date_order(&[0, 1, 2], &parents, &time, None),
            vec![a, b, base]
        );
        // parents outside the set are ignored
        let parents = vec![vec![1u32, 2], vec![], vec![]];
        assert_eq!(date_order(&[0, 2], &parents, &[3, 0, 1], None), vec![0, 2]);
    }

    #[test]
    fn topo_keeps_lines_together_and_children_first() {
        // 0 has parent 2 (old), 1 is an unrelated tip, newer than 2: 0's line
        // finishes before the next tip starts
        let parents = vec![vec![2u32], vec![], vec![]];
        let time = vec![30, 20, 10];
        assert_eq!(topo_order(&[0, 1, 2], &parents, &time, None), vec![0, 2, 1]);
        // tips go newest first
        let time = vec![5, 20, 10];
        assert_eq!(topo_order(&[0, 1, 2], &parents, &time, None), vec![1, 0, 2]);

        // m3 merges t2 into m2; by date the topic would interleave with main.
        // The merged branch comes right under its merge, then the main line.
        let (m3, t2, m2, t1, m1) = (0u32, 1, 2, 3, 4);
        let parents = vec![vec![m2, t2], vec![t1], vec![m1], vec![m1], vec![]];
        let time = vec![10, 9, 8, 7, 1];
        assert_eq!(
            topo_order(&[0, 1, 2, 3, 4], &parents, &time, None),
            vec![m3, t2, t1, m2, m1]
        );

        // a parent waits for all of its children even when its line is next
        let (a, b, base) = (0u32, 1, 2);
        let parents = vec![vec![base], vec![base], vec![]];
        let time = vec![10, 5, 1];
        assert_eq!(
            topo_order(&[0, 1, 2], &parents, &time, None),
            vec![a, b, base]
        );
        // tips of the same second: the preferred one (HEAD) first
        let time = vec![5, 5, 1];
        assert_eq!(
            topo_order(&[0, 1, 2], &parents, &time, Some(b)),
            vec![b, a, base]
        );
        assert_eq!(
            topo_order(&[0, 1, 2], &parents, &time, Some(a)),
            vec![a, b, base]
        );
    }

    #[test]
    fn ahead_behind_counts() {
        // rows: 0 a2 -> 1 a1 -> 3 base ; 2 b1 -> 3 ; 3 -> 4
        let parents = [vec![1u32], vec![3], vec![3], vec![4], vec![]];
        let p = |r: usize| parents[r].as_slice();
        assert_eq!(ahead_behind(0, 2, p), (2, 1));
        assert_eq!(ahead_behind(2, 0, p), (1, 2));
        assert_eq!(ahead_behind(0, 0, p), (0, 0));
        assert_eq!(ahead_behind(0, 3, p), (2, 0));
        assert_eq!(ahead_behind(4, 0, p), (0, 3));
    }
}
