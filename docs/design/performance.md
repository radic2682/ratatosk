# Performance

What was measured, what changed, and how to measure it again. Numbers are from a 16-thread
Windows PC with WSL Ubuntu 24.04 (the test server of `docs/spec.md`), static musl release
builds. The PC was shared with other work, so single runs vary by up to 2x; the tables give
medians of runs made back to back, before and after, in quiet periods.

## Test data

- **git.git**: `/home/dev/repos/git` (83k commits, 1019 tags, one pack, no commit-graph file).
  Benchmarks that commit use a copy.
- **synth**: 300k commits, a main line with overlapping topic branches (up to ~6 lanes),
  16k branches, 650 tags. **wide**: 100k tracked files in 1000 directories plus a 400k-line
  file with every 10th line changed. Both from `scripts/bench/make-repos.sh [dir]` (3 min).

## Tools

- `crates/server/examples/bench.rs` starts a server (`--exec "<command>"`, also over ssh),
  runs steps and prints wall time, answer size and, on Linux, the server's RSS (heap and
  mapped files apart), peak RSS and CPU from `/proc`. Steps: `open:`, `clog:`/`log:` pages,
  `refs`, `status`, `diff:`, `blame:`, `search:`, `find:`, `mem`, `codec` (frame encode and
  decode cost of the last answer), `commit:<repo>` (time until `RefsChanged`), `idle:<s>`,
  `storm:<dir>:<n>` (n file writes, then removal), `live:<repo>:<s>` (edits every 200 ms, a
  commit every 5 s, answering events like the app; RSS every 10 s). `xN` repeats a request.

  ```sh
  cargo build --release --example bench -p ratatosk-server --target x86_64-unknown-linux-musl
  bench --exec "ratatosk serve" open:/path/to/git mem clog:0x5 clog:40000x5 log:40000x3 codec \
        refsx5 search:zzqqx5 statusx3 commit:/path/to/copy idle:10 \
        storm:/path/to/wide/node_modules:50000 storm:/path/to/wide/stormdir:50000
  ```
  `RATATOSK_LOG=1` adds the server's own timings (`open:`, `prefetch:`, `graph:` lines).
- `app/src-tauri/examples/smoke.rs --scenario perf [--mode agent|agentless]` times the app's
  own session code: OpenRepo, pages, Refs, Status, Search, disconnect and reconnect.
- Network: a second sshd on 127.0.0.1:2223 (own host key, `AuthorizedKeysFile` in a temp dir)
  and `tc` netem limited to that port (`prio` qdisc, `u32` filters on sport/dport 2223,
  `delay 10ms rate 10mbit`), so nothing else on loopback is slowed down.

## Server

### Open, memory, pages

| git.git (83k)                     | before         | after          |
|-----------------------------------|----------------|----------------|
| OpenRepo                          | 630-700 ms     | 170-220 ms     |
| steady RSS                        | 48.5 MB        | 19.5 MB        |
| peak RSS (heap / mapped pack)     | 124 MB (77/50) | 74 MB (29/48)  |
| compact page, rows 0 / 40k / 80k  | 3-6 ms         | 2.6-3.9 ms     |
| full page row 40k (652 KB)        | 26 ms          | 25 ms          |
| Search, no hit / FindCommit prefix| 9-20 / 2.1 ms  | 5-6 / 0.4 ms   |

| synth (300k, 16k branches)        | before         | after          |
|-----------------------------------|----------------|----------------|
| OpenRepo                          | 1.9 s          | 0.43-0.55 s    |
| steady RSS                        | 122 MB         | 58 MB          |
| peak RSS                          | 348 MB         | 153-169 MB     |
| Search, no hit                    | 31 ms          | 9-18 ms        |
| catch-up refresh after open       | 116 ms         | 11 ms          |

Targets: open git.git < 0.5 s, steady RSS < 60 MB: met.

What made the difference:

1. **The musl allocator.** A glibc build of the same code opened git.git in 220 ms where
   musl took 650: musl's malloc is slow and takes a global lock. The commit store no longer
   allocates per commit (`crates/server/src/store.rs`): ids, parent ranges, times and summary
   ranges live in flat vectors by slot, summaries in one string buffer, (name, email) pairs
   interned. gix's commit parser allocated too (extra headers, merge parents, discarded parse
   errors) and serialized threads on that lock; the header is now read by hand (tree, parent,
   author, committer; gix still parses signatures and the summary). In a thread that cut the
   parse share from 170-275 ms to 27 ms.
2. **Parallel read-ahead.** git writes commits first in a pack. At open the pack index is
   sorted by offset and walked in 512-entry blocks by up to 8 threads, which inflate every
   commit (and offset-delta commits whose chain ends in a commit) and stop a few blocks past
   the last commit; the walk then takes commits from there and reads anything missed
   (loose objects, odd packs, alternates) one by one. git.git: 86k commits in 90-130 ms, one
   read one by one. The 32 MB gix object cache is no longer filled with commits, which is most
   of the peak heap drop.
3. **One copy of commit data.** The graph shares the store (`Arc`) instead of cloning
   `Arc<CommitInfo>` rows; it keeps only row order, parent rows, seeds and the layout. A
   rebuild without new commits (filter, order) reuses the store; one with new commits clones
   it (8 MB on git.git, ~5 ms).
4. **Refs peeling.** Peeling 16k refs read 16k objects (106 ms per snapshot, twice per open).
   A ref whose target is a known commit (read ahead at open, in the store afterwards) is taken
   as is; only new refs and annotated tags are peeled.

### Rebuild after a commit, Refs, Status, Diff, Blame

| git.git copy                       | before          | after          |
|------------------------------------|-----------------|----------------|
| commit → `RefsChanged`             | 195-200 ms      | 91-137 ms      |
| of which debounce                  | 150 ms          | 40 ms          |
| Refs (1019 tags)                   | 17 ms           | 11-14 ms       |
| Status (clean)                     | 28-30 ms        | 14-19 ms       |

| wide (100k files)                  | before          | after          |
|------------------------------------|-----------------|----------------|
| OpenRepo (watches 1000 dirs)       | 420-620 ms      | 230-300 ms     |
| Status (one 400k-line file changed)| 403-474 ms      | 320-390 ms     |
| Diff of that file (612 KB answer)  | 372-378 ms      | 360-370 ms     |

- Watcher batches with only git's own files (a commit, a checkout in a terminal) flush after
  40 ms of quiet instead of 150; work-tree batches keep 150 ms.
- Status runs `status --porcelain=v2` and both `diff --numstat` side by side (they were status
  first, then the two counts). On wide the unstaged line count (257 ms, the big file) is now
  the whole wait.
- The watcher ran `git ls-files --others --ignored --directory` twice at open; once now.
- Diff and Blame are git's own time (`git blame` of a 7k-line file: 0.85-1.3 s, git.git has no
  commit-graph). Rebuild layout is 30-50 ms on git.git and is recomputed in full; an
  incremental layout would need proof that rows below new commits keep their lanes.

### Watcher

| wide, 50k files in 500 new directories | before                 | after                 |
|----------------------------------------|------------------------|-----------------------|
| idle, 10 s                             | 0 ms CPU               | 0-10 ms CPU           |
| in an ignored dir (`node_modules/`)    | 0 ms + 30 ms git       | 0 ms + 20 ms git      |
| in a tracked dir: server CPU / git CPU | 680 ms / 10.4 s        | 100 ms / 1.3 s        |
| events settle after                    | 11.9 s                 | 1.8 s                 |
| removing them                          | 860 ms / 2.0 s         | 770 ms / 1.8 s        |

Every new directory started a `git check-ignore` (each loads the 8.8 MB index: ~20 ms). New
directories now wait 30 ms for their watches and share one `check-ignore --stdin` per burst
(at most 512 at once). Past the 2000-path sample a work-tree event no longer builds its
relative path.

### Memory over 30 minutes

`live:1800` on a git.git copy (7.3-7.8k edits, 359 commits, Status after every event, first page
and Refs after every commit):

|                 | before            | after             |
|-----------------|-------------------|-------------------|
| RSS start → end | 49.3 → 49.7 MB    | 19.9 → 21.0 MB    |
| server CPU      | 220 s (12%)       | 163 s (9%)        |

No growth in either. The store keeps commits orphaned by rewrites until they outnumber the
graph (2x + 50k), then starts over.

## Transport

### Frames

| answer                        | encode  | decode typed | old app reader | Tauri re-encode |
|-------------------------------|---------|--------------|----------------|-----------------|
| compact page, 68 KB           | 0.4 ms  | 1.2 ms       | 2.9 ms         | 0.4 ms          |
| full page, 674 KB             | 1.8 ms  | 16 ms        | 72 ms          | 2.1 ms          |
| Refs, 71 KB                   | 0.3 ms  | 1.1 ms       | 3.1 ms         | 0.2 ms          |

(musl build of `bench`; `codec` step.) The app's reader parsed every frame into a
`serde_json::Value`, cloned it and decoded the clone. It now decodes `ServerMsg` from the bytes
and parses a generic value only for a frame that fails (`read_frame_raw` in the protocol crate,
additive).

### ssh compression, throttled link

Server in WSL, ssh client in WSL, 127.0.0.1:2223, git.git:

| step                   | loopback, C=yes | loopback, C=no | 20 ms RTT 10 Mbit, C=yes | C=no    |
|------------------------|-----------------|----------------|--------------------------|---------|
| ssh connect + Hello    | 270-360 ms      | 270 ms         | 480-560 ms               | 480 ms  |
| compact page row 0     | 3.6 ms          | 3.1 ms         | 60 ms                    | 80 ms   |
| compact page row 40k   | 5.3 ms          | 5.1 ms         | 65 ms                    | 87 ms   |
| full page row 40k      | 34 ms           | 35 ms          | 343-397 ms               | 640-665 ms |
| Refs                   | 16 ms           | 15 ms          | 71 ms                    | 94 ms   |

Compression stays on: free on loopback, 25-45% on a slow link.

### Connect, reconnect (app session code, release)

| to the WSL test server                 | agent          | agentless      |
|----------------------------------------|----------------|----------------|
| connect (installed binary, checksum ok)| 245-290 ms     | 235-330 ms     |
| connect with upload                    | 890-1090 ms    | –              |
| reconnect                              | 220-300 ms     | 225-300 ms     |
| disconnect                             | 25-75 ms       | 25 ms          |

Through `localhost:2222` some answers just over 69 KB (a compact page deep in git.git, Refs,
the first Status) took 40-50 ms extra; through the WSL VM's own address the same requests take
3-15 ms. That is WSL's localhost relay, not Ratatosk: measure through the VM address.

## Agentless

| git.git, release client          | before            | after             |
|----------------------------------|-------------------|-------------------|
| open + first page                | 1.15-1.26 s       | 0.85-0.97 s       |
| round trips to open              | 3 (open, poll, revlist) | 2 (open, pollg) |
| rebuild after a commit (server)  | 650 ms, 8.9 MB    | 60 ms, 93 B       |
| refs part of an unchanged poll   | 23 ms, 110 KB     | 5 ms, 0 B         |
| same on synth (16k refs)         | 220 ms, 1.9 MB    | 95 ms, 0 B        |

- `pollg` runs `rev-list` in the background beside the status baseline, in one op.
- `Known` (agentless/repo.rs) keeps every commit fetched; rebuilds ask only for
  `rev-list <unknown tips> --not <known tips>` (old positions of moved refs first, at most
  1000). Order and filter changes need no round trip. Author times are fetched only for
  author-date order.
- The poll lists refs unpeeled and compares with the last full listing kept in the loop's temp
  dir (`cmp`); unchanged refs answer with exit code 75 and no data, and the app stands in its
  copy.
- What is left is git's `rev-list` without a commit-graph (0.7-1.1 s on git.git) and the
  transfer of its output (8.9 MB, compressed by ssh).

## Binary size

| x86_64 musl                       | size     | open git.git (3 runs) | open synth |
|-----------------------------------|----------|-----------------------|------------|
| opt-level 3 (kept)                | 3.94 MB  | 203-253 ms            | 522-568 ms |
| opt-level "s"                     | 3.13 MB  | 217-318 ms            | 489-638 ms |
| opt-level "z"                     | 2.93 MB  | 292-394 ms            | 692-748 ms |
| "s" with opt 3 for hot crates     | 4.41 MB  | 178-272 ms            | 443-654 ms |

`z` costs 40-60% on open; `s` saves 0.8 MB for maybe 10-20% (inside the noise of this machine);
mixing levels defeats LTO and grows the binary. Kept at 3. `panic = "abort"` was not tried for
the server: request threads and the watcher setup rely on unwinding (a panic answers or logs
instead of ending the session). aarch64: 3.38 MB.

## Not done, with reasons

- **Commit-graph files**: used when present (git and gix both), never written: that would
  change the user's repository.
- **fsmonitor / untracked cache for Status**: both need git to write the index, which Ratatosk's
  reads avoid (`GIT_OPTIONAL_LOCKS=0`) so that its own reads never look like index changes.
- **Incremental lane layout** (see above). **Lazy author/summary**: the columnar store made
  them cheap enough (summaries are 4 MB of git.git's 20 MB).
