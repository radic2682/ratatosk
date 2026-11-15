//! Commit ordering and lane layout. Pure functions over row/commit indices so
//! they can be tested without a repository.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use strata_protocol::Segment;

/// Number of palette entries the app knows about (`color` is always `< PALETTE`).
pub const PALETTE: u16 = 8;

/// Orders `nodes` so every commit comes before all of its parents, preferring
/// the newest commit time whenever several commits are ready (like
/// `git log --date-order`).
///
/// `parents[i]` holds the parent indices of node `i`; parents outside `nodes`
/// are ignored. `nodes` must not contain duplicates. Indices refer to a shared
/// space of size `parents.len()`.
pub fn topo_order(nodes: &[u32], parents: &[impl AsRef<[u32]>], time: &[i64]) -> Vec<u32> {
    const ABSENT: u32 = u32::MAX;
    let n = parents.len();
    // children count per node; ABSENT marks nodes that are not part of the set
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
    let mut heap: BinaryHeap<(i64, Reverse<u32>)> = BinaryHeap::new();
    for &c in nodes {
        if pending[c as usize] == 0 {
            heap.push((time[c as usize], Reverse(c)));
        }
    }
    let mut out = Vec::with_capacity(nodes.len());
    while let Some((_, Reverse(c))) = heap.pop() {
        out.push(c);
        for &p in parents[c as usize].as_ref() {
            let slot = &mut pending[p as usize];
            if *slot == ABSENT {
                continue;
            }
            *slot -= 1;
            if *slot == 0 {
                heap.push((time[p as usize], Reverse(p)));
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

fn free_slot(lanes: &mut Lanes) -> usize {
    match lanes.iter().position(Option::is_none) {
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

/// Moves the lane state past `row` and returns its (lane, color).
///
/// Rules: the first parent continues the commit's lane; further parents join
/// a lane already heading for them, or open a new one; every lane heading for
/// this commit ends here; freed lanes are reused from the left.
fn step(
    lanes: &mut Lanes,
    row: usize,
    parents: &[u32],
    seed: &impl Fn(usize) -> u64,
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
    for l in lanes.iter_mut() {
        if matches!(l, Some(x) if x.target == r) {
            *l = None;
        }
    }
    for (i, &p) in parents.iter().enumerate() {
        if parents[..i].contains(&p) {
            continue;
        }
        if i == 0 {
            lanes[cl] = Some(Lane {
                target: p,
                born: r,
                color,
                first_parent: true,
            });
        } else if !lanes.iter().any(|l| matches!(l, Some(x) if x.target == p)) {
            let k = free_slot(lanes);
            let c = pick_color(seed(p as usize), lanes, k, Some(color));
            lanes[k] = Some(Lane {
                target: p,
                born: r,
                color: c,
                first_parent: false,
            });
        }
    }
    while matches!(lanes.last(), Some(None)) {
        lanes.pop();
    }
    (cl as u16, color)
}

/// Segments between row `r` and the next, from the lane state right after `r`.
fn down_of(lanes: &Lanes, r: u32, cl: u16, parents: &[u32], next_dot: Option<u16>) -> Vec<Segment> {
    let mut segs: Vec<(u16, u16, u16)> = Vec::with_capacity(lanes.len() + parents.len());
    for (k, l) in lanes.iter().enumerate() {
        let Some(l) = l else { continue };
        if l.born < r {
            segs.push((k as u16, k as u16, l.color));
        } else {
            // the first-parent lane, or one this commit's merge edge opened
            segs.push((cl, k as u16, l.color));
        }
    }
    // merge edges that join a lane already heading for that parent
    for (i, &p) in parents.iter().enumerate().skip(1) {
        if parents[..i].contains(&p) {
            continue;
        }
        let joined = lanes
            .iter()
            .enumerate()
            .find_map(|(k, l)| l.filter(|l| l.target == p).map(|l| (k, l)));
        if let Some((k, l)) = joined {
            if l.born < r {
                segs.push((cl, k as u16, l.color));
            }
        }
    }
    let mut out: Vec<Segment> = segs
        .into_iter()
        .map(|(from, slot, color)| {
            let to = match next_dot {
                Some(d) if matches!(lanes[slot as usize], Some(l) if l.target == r + 1) => d,
                _ => slot,
            };
            Segment { from, to, color }
        })
        .collect();
    out.sort_unstable_by_key(|s| (s.to, s.from));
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
    for row in 0..rows {
        if row % CHECKPOINT == 0 {
            out.checkpoints.push(lanes.clone());
        }
        let (cl, color) = step(&mut lanes, row, parents(row), &seed);
        out.width = out.width.max(lanes.len() as u16).max(cl + 1);
        out.lane.push(cl);
        out.color.push(color);
    }
    out
}

impl Layout {
    pub fn len(&self) -> usize {
        self.lane.len()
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
        let end = end.min(self.len());
        if start >= end {
            return Vec::new();
        }
        let cp = start / CHECKPOINT;
        let mut lanes = self.checkpoints[cp].clone();
        for row in cp * CHECKPOINT..start {
            step(&mut lanes, row, parents(row), &seed);
        }
        let mut out = Vec::with_capacity(end - start);
        for row in start..end {
            let (cl, _) = step(&mut lanes, row, parents(row), &seed);
            debug_assert_eq!(cl, self.lane[row], "replay diverged at row {row}");
            let next = (row + 1 < self.len()).then(|| dot_lane(&lanes, row as u32 + 1).0 as u16);
            out.push(down_of(&lanes, row as u32, cl, parents(row), next));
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
        let downs = layout.downs(0, parents.len(), |r| &parents[r], seed);
        Laid { layout, downs }
    }

    /// Random DAG with `n` nodes, returned as row parents in topological order.
    fn random_rows(n: usize, rnd: &mut impl FnMut(u64) -> u64) -> Vec<Vec<u32>> {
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
        let nodes: Vec<u32> = (0..n as u32).collect();
        let order = topo_order(&nodes, &parents, &time);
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
        assert!(l.width <= 3);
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
    fn merge_parent_already_expected_joins_lane() {
        // m2 merges x which f already heads for: no new lane
        let (l, _) = lay(&[
            ("f", &["x"]),
            ("m2", &["a", "x"]),
            ("x", &["a"]),
            ("a", &[]),
        ]);
        assert_eq!(l.lane[0], 0);
        assert_eq!(l.lane[1], 1);
        let d1: Vec<(u16, u16)> = l.down(1).iter().map(|s| (s.from, s.to)).collect();
        // passing line 0->0 (f's line to x) and m2's edges: 1->1 (first parent), 1->0 (into x)
        assert_eq!(d1, vec![(0, 0), (1, 0), (1, 1)]);
        assert_eq!(l.width, 2);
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
    fn topo_prefers_newer_and_keeps_children_first() {
        // 0 has parent 2 (old), 1 is unrelated and newer than 2
        let parents = vec![vec![2u32], vec![], vec![]];
        let time = vec![30, 20, 10];
        assert_eq!(topo_order(&[0, 1, 2], &parents, &time), vec![0, 1, 2]);
        // a child with an older timestamp (clock skew) still precedes its parent
        let time = vec![5, 20, 10];
        assert_eq!(topo_order(&[0, 1, 2], &parents, &time), vec![1, 0, 2]);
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
