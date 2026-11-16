//! Every commit decoded so far, packed into columns.
//!
//! A repository has up to millions of commits, and the musl allocator the
//! static server links against is slow (and serializes threads), so nothing
//! here allocates per commit: fields live in flat vectors indexed by slot,
//! strings in one shared buffer, author name/email pairs interned.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use gix::bstr::ByteSlice;
use gix::objs::Find as _;
use gix::ObjectId;

use crate::log;

/// Summaries are one line in the UI; a message without a blank line can make
/// the "summary" arbitrarily long.
pub const MAX_SUMMARY: usize = 1000;

/// Commit fields as decoded from objects, for many commits, before they get
/// a slot in the [`Store`].
#[derive(Default)]
struct Parsed {
    ids: Vec<ObjectId>,
    parents: Vec<ObjectId>,
    /// End of each commit's run in `parents`.
    parents_end: Vec<u32>,
    author_time: Vec<i64>,
    commit_time: Vec<i64>,
    /// name, email and summary of every commit, back to back
    text: String,
    /// Ends of a commit's name, email and summary in `text`.
    text_end: Vec<[u32; 3]>,
}

fn sig(v: Option<&[u8]>) -> Option<gix::actor::SignatureRef<'_>> {
    v.and_then(|v| gix::actor::SignatureRef::from_bytes(v).ok())
}

impl Parsed {
    fn len(&self) -> usize {
        self.ids.len()
    }

    fn clear(&mut self) {
        self.ids.clear();
        self.parents.clear();
        self.parents_end.clear();
        self.author_time.clear();
        self.commit_time.clear();
        self.text.clear();
        self.text_end.clear();
    }

    fn parents(&self, i: usize) -> &[ObjectId] {
        let start = if i == 0 { 0 } else { self.parents_end[i - 1] };
        &self.parents[start as usize..self.parents_end[i] as usize]
    }

    /// (name, email, summary)
    fn strs(&self, i: usize) -> (&str, &str, &str) {
        let start = if i == 0 { 0 } else { self.text_end[i - 1][2] };
        let [n, e, s] = self.text_end[i];
        (
            &self.text[start as usize..n as usize],
            &self.text[n as usize..e as usize],
            &self.text[e as usize..s as usize],
        )
    }

    /// Decodes the fields the graph needs from a raw commit object.
    ///
    /// Reads the header by hand: gix's full commit parser allocates (extra
    /// headers, merge parents, discarded parse errors), which on musl costs
    /// more than the rest of the read and serializes the read-ahead threads.
    fn push(
        &mut self,
        id: ObjectId,
        data: &[u8],
        hash_kind: gix::hash::Kind,
    ) -> Result<(), String> {
        let parents_before = self.parents.len();
        let (mut author, mut committer, mut tree) = (None, None, false);
        let mut rest = data;
        let message: &[u8] = loop {
            let (line, next) = match rest.find_byte(b'\n') {
                Some(nl) => (&rest[..nl], &rest[nl + 1..]),
                None => (rest, &rest[rest.len()..]),
            };
            if line.is_empty() {
                break next;
            }
            rest = next;
            // continuation lines of multi-line headers (gpgsig, mergetag) start with a space
            let (key, value) = line.split_at(line.find_byte(b' ').unwrap_or(line.len()));
            let value = value.get(1..).unwrap_or_default();
            match key {
                b"tree" => tree = true,
                b"parent" => match ObjectId::from_hex(value) {
                    Ok(p) if p.kind() == hash_kind => self.parents.push(p),
                    _ => {
                        self.parents.truncate(parents_before);
                        return Err(format!("bad parent line in commit {id}"));
                    }
                },
                b"author" if author.is_none() => author = Some(value),
                b"committer" if committer.is_none() => committer = Some(value),
                _ => {}
            }
            if next.is_empty() {
                break next;
            }
        };
        if !tree {
            self.parents.truncate(parents_before);
            return Err(format!("not a commit: {id}"));
        }
        if self.text.len() > (u32::MAX as usize) - 3 * MAX_SUMMARY - data.len() {
            self.parents.truncate(parents_before);
            return Err("commit text buffer full".into());
        }
        self.ids.push(id);
        self.parents_end.push(self.parents.len() as u32);
        let (author_time, mut ends) = match sig(author) {
            Some(s) => {
                self.text.push_str(&s.name.trim().to_str_lossy());
                let n = self.text.len() as u32;
                self.text.push_str(&s.email.trim().to_str_lossy());
                (s.seconds(), [n, self.text.len() as u32, 0])
            }
            None => {
                let n = self.text.len() as u32;
                (0, [n, n, 0])
            }
        };
        self.author_time.push(author_time);
        self.commit_time
            .push(sig(committer).map(|s| s.seconds()).unwrap_or(author_time));
        let summary = gix::objs::commit::MessageRef::from_bytes(message).summary();
        let summary = summary.to_str_lossy();
        if summary.len() > MAX_SUMMARY {
            let mut end = MAX_SUMMARY;
            while !summary.is_char_boundary(end) {
                end -= 1;
            }
            self.text.push_str(&summary[..end]);
            self.text.push('…');
        } else {
            self.text.push_str(&summary);
        }
        ends[2] = self.text.len() as u32;
        self.text_end.push(ends);
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Unloaded,
    Loaded,
    /// Not in the object database (shallow clone, broken repo) or not a commit.
    Missing,
}

/// Interned (name, email) pairs.
#[derive(Default, Clone)]
struct People {
    list: Vec<(Arc<str>, Arc<str>)>,
    index: HashMap<Box<str>, u32>,
    key: String,
}

impl People {
    fn intern(&mut self, name: &str, email: &str) -> u32 {
        self.key.clear();
        self.key.push_str(name);
        self.key.push('\0');
        self.key.push_str(email);
        if let Some(&i) = self.index.get(self.key.as_str()) {
            return i;
        }
        let i = self.list.len() as u32;
        self.list.push((Arc::from(name), Arc::from(email)));
        self.index.insert(self.key.as_str().into(), i);
        i
    }
}

/// Commits read ahead from pack files (see [`prefetch`]): batches, and where
/// each commit sits in them. [`Store::ensure`] takes commits from here before
/// asking the object database.
#[derive(Default)]
pub struct ReadAhead {
    batches: Vec<Parsed>,
    index: gix::hashtable::HashMap<ObjectId, (u32, u32)>,
}

impl ReadAhead {
    /// Reads the commits in the repository's pack files, on several threads.
    pub fn load(repo: &gix::Repository) -> ReadAhead {
        let batches = prefetch(repo);
        let mut index: gix::hashtable::HashMap<ObjectId, (u32, u32)> = Default::default();
        index.reserve(batches.iter().map(Parsed::len).sum());
        for (b, p) in batches.iter().enumerate() {
            for (i, id) in p.ids.iter().enumerate() {
                index.insert(*id, (b as u32, i as u32));
            }
        }
        ReadAhead { batches, index }
    }

    pub fn len(&self) -> usize {
        self.index.len()
    }

    /// Bytes of commit text read ahead.
    fn text_len(&self) -> usize {
        self.batches.iter().map(|b| b.text.len()).sum()
    }

    /// Whether `id` was read ahead (and so is a commit).
    pub fn contains(&self, id: &ObjectId) -> bool {
        self.index.contains_key(id)
    }
}

/// Every commit decoded so far, by slot. It only grows, so a rebuild after
/// a new commit decodes just that commit. A built graph shares it (it is
/// cloned only when new commits must be added while the old graph lives).
#[derive(Default, Clone)]
pub struct Store {
    ids: Vec<ObjectId>,
    state: Vec<State>,
    index: gix::hashtable::HashMap<ObjectId, u32>,
    /// Range of each slot's parent slots in `parents`.
    parent_range: Vec<(u32, u32)>,
    parents: Vec<u32>,
    author_time: Vec<i64>,
    commit_time: Vec<i64>,
    person: Vec<u32>,
    people: People,
    /// Range of each slot's summary in `text`.
    summary: Vec<(u32, u32)>,
    text: String,
}

impl Store {
    pub fn len(&self) -> usize {
        self.ids.len()
    }

    fn slot(&mut self, id: ObjectId) -> u32 {
        if let Some(&i) = self.index.get(&id) {
            return i;
        }
        let i = self.ids.len() as u32;
        self.ids.push(id);
        self.state.push(State::Unloaded);
        self.parent_range.push((0, 0));
        self.author_time.push(0);
        self.commit_time.push(0);
        self.person.push(0);
        self.summary.push((0, 0));
        self.index.insert(id, i);
        i
    }

    pub fn is_loaded(&self, slot: u32) -> bool {
        self.state[slot as usize] == State::Loaded
    }

    pub fn id(&self, slot: u32) -> ObjectId {
        self.ids[slot as usize]
    }

    /// Parent slots (empty unless loaded).
    pub fn parents(&self, slot: u32) -> &[u32] {
        let (a, b) = self.parent_range[slot as usize];
        &self.parents[a as usize..b as usize]
    }

    pub fn author_time(&self, slot: u32) -> i64 {
        self.author_time[slot as usize]
    }

    pub fn commit_time(&self, slot: u32) -> i64 {
        self.commit_time[slot as usize]
    }

    pub fn person(&self, slot: u32) -> u32 {
        self.person[slot as usize]
    }

    pub fn summary(&self, slot: u32) -> &str {
        let (a, b) = self.summary[slot as usize];
        &self.text[a as usize..b as usize]
    }

    /// Author name and email.
    pub fn person_name(&self, slot: u32) -> (&str, &str) {
        let (n, e) = &self.people.list[self.person[slot as usize] as usize];
        (n, e)
    }

    /// Interned (name, email) pairs, indexed by [`Store::person`].
    pub fn people(&self) -> &[(Arc<str>, Arc<str>)] {
        &self.people.list
    }

    /// Makes room for what `ahead` holds, so loading it does not keep
    /// growing (and copying) the columns.
    pub fn reserve_for(&mut self, ahead: &ReadAhead) {
        let n = ahead.len();
        self.ids.reserve(n);
        self.state.reserve(n);
        self.index.reserve(n);
        self.parent_range.reserve(n);
        self.parents.reserve(n + n / 4);
        self.author_time.reserve(n);
        self.commit_time.reserve(n);
        self.person.reserve(n);
        self.summary.reserve(n);
        self.text.reserve(ahead.text_len());
    }

    /// Whether `id` is a decoded commit.
    pub fn is_commit(&self, id: &ObjectId) -> bool {
        self.slot_of(id).is_some_and(|s| self.is_loaded(s))
    }

    /// The slot of a commit seen before (loaded or not).
    pub fn slot_of(&self, id: &ObjectId) -> Option<u32> {
        self.index.get(id).copied()
    }

    /// Decodes `tip` and everything reachable from it that is not decoded yet,
    /// from `ahead` when it has them. Returns the tip's slot, or `None` when
    /// it is not a commit; counts objects read one by one in `direct_reads`.
    pub fn ensure(
        &mut self,
        repo: &gix::Repository,
        ahead: &mut ReadAhead,
        tip: ObjectId,
        direct_reads: &mut usize,
    ) -> Option<u32> {
        let first = self.slot(tip);
        let mut stack = vec![first];
        let mut buf = Vec::new();
        let mut one = Parsed::default();
        let hash_kind = repo.object_hash();
        while let Some(i) = stack.pop() {
            if self.state[i as usize] != State::Unloaded {
                continue;
            }
            let id = self.ids[i as usize];
            if let Some((b, k)) = ahead.index.remove(&id) {
                self.place(i, &ahead.batches[b as usize], k as usize, &mut stack);
                continue;
            }
            one.clear();
            *direct_reads += 1;
            let ok = match repo.objects.try_find(&id, &mut buf) {
                Ok(Some(data)) if data.kind == gix::object::Kind::Commit => {
                    match one.push(id, data.data, hash_kind) {
                        Ok(()) => true,
                        Err(e) => {
                            log!("cannot decode commit {id}: {e}");
                            false
                        }
                    }
                }
                Ok(_) => false,
                Err(e) => {
                    log!("cannot read object {id}: {e}");
                    false
                }
            };
            if ok {
                self.place(i, &one, 0, &mut stack);
            } else {
                self.state[i as usize] = State::Missing;
            }
        }
        self.is_loaded(first).then_some(first)
    }

    /// Fills slot `i` from commit `k` of `p`; unloaded parents go on `stack`.
    fn place(&mut self, i: u32, p: &Parsed, k: usize, stack: &mut Vec<u32>) {
        let start = self.parents.len() as u32;
        for &pid in p.parents(k) {
            let s = self.slot(pid);
            if self.state[s as usize] == State::Unloaded {
                stack.push(s);
            }
            self.parents.push(s);
        }
        let i = i as usize;
        self.parent_range[i] = (start, self.parents.len() as u32);
        self.author_time[i] = p.author_time[k];
        self.commit_time[i] = p.commit_time[k];
        let (name, email, summary) = p.strs(k);
        self.person[i] = self.people.intern(name, email);
        if self.text.len() + summary.len() < u32::MAX as usize {
            let a = self.text.len() as u32;
            self.text.push_str(summary);
            self.summary[i] = (a, self.text.len() as u32);
        }
        self.state[i] = State::Loaded;
    }
}

// ───────────────────────── pack read-ahead ─────────────────────────

/// Entries per unit of work when scanning a pack.
const SCAN_BLOCK: usize = 512;
/// Blocks without a single commit after which a pack scan stops: git writes
/// commits first, so past them only trees and blobs follow.
const SCAN_SLACK: usize = 2;

/// Whether the base at the end of an offset-delta chain is a commit (looking
/// at entry headers only).
fn delta_of_commit(data: &gix::odb::pack::data::File, entry: &gix::odb::pack::data::Entry) -> bool {
    use gix::odb::pack::data::entry::Header;
    let mut e = entry.clone();
    for _ in 0..8 {
        let Header::OfsDelta { base_distance } = e.header else {
            return e.header == Header::Commit;
        };
        let Some(base) = e.checked_base_pack_offset(base_distance) else {
            return false;
        };
        match data.entry(base) {
            Ok(b) => e = b,
            Err(_) => return false,
        }
    }
    false
}

/// Decodes the commits stored whole (not as deltas) in the repository's pack
/// files, on several threads, so the first graph build does not decode them
/// one by one while walking. Only the leading part of each pack is read,
/// where git puts commits; whatever this misses (loose objects, deltified
/// commits, alternates, odd pack layouts) the walk still reads itself, so
/// this only ever saves time.
fn prefetch(repo: &gix::Repository) -> Vec<Parsed> {
    use gix::odb::pack;
    use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
    let t0 = Instant::now();
    let hash_kind = repo.object_hash();
    let dir = repo.common_dir().join("objects").join("pack");
    let mut packs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().is_some_and(|x| x == "idx") {
                if let (Ok(i), Ok(d)) = (
                    pack::index::File::at(&p, hash_kind),
                    pack::data::File::at(p.with_extension("pack"), hash_kind),
                ) {
                    packs.push((i, d));
                }
            }
        }
    }
    let mut out = Vec::new();
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, 8);
    let threads = std::env::var("RATATOSK_PREFETCH_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(threads);
    let mut looked_at = 0usize;
    for (index, data) in &packs {
        // entries in pack order (the index lists them by id)
        let mut order: Vec<(u64, u32)> = (0..index.num_objects())
            .map(|i| (index.pack_offset_at_index(i), i))
            .collect();
        order.sort_unstable();
        let blocks = order.len().div_ceil(SCAN_BLOCK);
        // workers run ahead of the last hit by up to one block each
        let slack = SCAN_SLACK + threads;
        let next = AtomicUsize::new(0);
        // one past the highest block that held a commit
        let last_hit = AtomicUsize::new(0);
        let scan = || {
            let mut got = Parsed::default();
            let mut inflate = gix::zlib::Inflate::default();
            let mut buf = Vec::new();
            loop {
                let b = next.fetch_add(1, Relaxed);
                if b >= blocks || b > last_hit.load(Relaxed) + slack {
                    return got;
                }
                let mut hit = false;
                let end = ((b + 1) * SCAN_BLOCK).min(order.len());
                for &(offset, i) in &order[b * SCAN_BLOCK..end] {
                    let Ok(entry) = data.entry(offset) else {
                        continue;
                    };
                    use pack::data::entry::Header;
                    match entry.header {
                        Header::Commit => {
                            hit = true;
                            let Ok(size) = usize::try_from(entry.decompressed_size) else {
                                continue;
                            };
                            buf.resize(size, 0);
                            if data
                                .decompress_entry(&entry, &mut inflate, &mut buf)
                                .is_ok()
                            {
                                let _ = got.push(index.oid_at_index(i).to_owned(), &buf, hash_kind);
                            }
                        }
                        // a commit stored as a delta against another commit
                        Header::OfsDelta { .. } if delta_of_commit(data, &entry) => {
                            hit = true;
                            let decoded = data.decode_entry(
                                entry,
                                &mut buf,
                                &mut inflate,
                                &|_, _| Ok(None),
                                &mut pack::cache::Never,
                            );
                            if decoded.is_ok_and(|o| o.kind == gix::object::Kind::Commit) {
                                let _ = got.push(index.oid_at_index(i).to_owned(), &buf, hash_kind);
                            }
                        }
                        _ => {}
                    }
                }
                if hit {
                    last_hit.fetch_max(b + 1, Relaxed);
                }
            }
        };
        std::thread::scope(|s| {
            let workers: Vec<_> = (0..threads.min(blocks)).map(|_| s.spawn(scan)).collect();
            for w in workers {
                if let Ok(p) = w.join() {
                    if p.len() > 0 {
                        out.push(p);
                    }
                }
            }
        });
        looked_at += (next.into_inner().min(blocks) * SCAN_BLOCK).min(order.len());
    }
    log!(
        "prefetch: {} commits from {} packs ({} entries looked at, {} threads) in {:?}",
        out.iter().map(Parsed::len).sum::<usize>(),
        packs.len(),
        looked_at,
        threads,
        t0.elapsed()
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parsed_keeps_fields_apart() {
        let mut p = Parsed::default();
        let a = ObjectId::from_hex(b"1111111111111111111111111111111111111111").unwrap();
        let b = ObjectId::from_hex(b"2222222222222222222222222222222222222222").unwrap();
        let tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        let one = format!(
            "tree {tree}\nauthor A U Thor <a@example.com> 1700000000 +0000\ncommitter C O Mitter <c@example.com> 1700000100 +0000\n\nFirst line\n\nbody\n"
        );
        let long = "x".repeat(MAX_SUMMARY + 10);
        let two = format!(
            "tree {tree}\nparent {a}\nparent {b}\nauthor \u{d55c} <h@example.com> 1700000200 +0900\ncommitter \u{d55c} <h@example.com> 1700000300 +0900\n\n{long}\n"
        );
        p.push(b, one.as_bytes(), gix::hash::Kind::Sha1).unwrap();
        p.push(a, two.as_bytes(), gix::hash::Kind::Sha1).unwrap();
        assert!(p.push(a, b"garbage", gix::hash::Kind::Sha1).is_err());
        assert_eq!(p.len(), 2);
        assert_eq!(p.strs(0), ("A U Thor", "a@example.com", "First line"));
        assert!(p.parents(0).is_empty());
        assert_eq!(
            (p.author_time[0], p.commit_time[0]),
            (1700000000, 1700000100)
        );
        let (n, e, s) = p.strs(1);
        assert_eq!((n, e), ("\u{d55c}", "h@example.com"));
        assert_eq!(s.chars().count(), MAX_SUMMARY + 1);
        assert!(s.ends_with('…'));
        assert_eq!(p.parents(1), &[a, b]);
    }

    #[test]
    fn people_are_interned_by_name_and_email() {
        let mut p = People::default();
        let x = p.intern("A", "a@example.com");
        assert_eq!(p.intern("A", "a@example.com"), x);
        assert_ne!(p.intern("A", "b@example.com"), x);
        // the separator keeps "A\0" + "b" apart from "A" + "\0b"-like splits
        assert_ne!(p.intern("Ab", "c"), p.intern("A", "bc"));
        assert_eq!(&*p.list[x as usize].0, "A");
    }
}
