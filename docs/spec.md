# Ratatosk — spec v0.1 (working name)

A desktop Git GUI for repositories that live on SSH servers (and on this computer). Windows first; macOS and Linux
builds too (see docs/BUILD_MACOS.md, Test environment).
Wins on three things: fast on huge repos, live updates, a graph as nice as GitKraken's.
Selling point for locked-down company networks: one small binary on the server,
no ports, no forwarding, no node, no outbound traffic.

## Layout of this repo

```
crates/protocol   wire contract (Rust). THE source of truth for messages.
crates/graph-core commit ordering and lane layout, shared by the server and agentless mode
crates/server     library (`run_cli`) + `ratatosk` binary; `ratatosk serve` runs on the remote host,
                  and inside the app exe for repositories on this computer
app/src-tauri     Tauri 2 backend: ssh.exe sessions, bootstrap, askpass, bridge, local server
app/src           React + TypeScript UI
design/           logo, README screenshots, sample avatars for the mock
scripts/          build helpers (server musl build runs inside WSL)
```

## Server (`ratatosk serve`)

- Rust, static musl builds for x86_64 and aarch64 (`x86_64-unknown-linux-musl`,
  `aarch64-unknown-linux-musl`; aarch64 links with Rust's bundled musl CRT and rust-lld, no C cross
  toolchain). The app bundles both as `resources/server/<arch>/ratatosk` and picks one from
  `uname -m`. Talks only over stdin/stdout with length-prefixed JSON frames (`crates/protocol`). Exits on stdin EOF, and
  when no client frame arrived for 60 s (the app pings every 10 s; a dropped network would
  otherwise keep it, and any git it runs, alive until TCP keepalive; `RATATOSK_IDLE_TIMEOUT`
  seconds overrides, `0` = never). A server that was itself stopped (SIGSTOP, a paused VM) reads
  the frames that queued up meanwhile before it judges. Either way running git children get SIGTERM first, so they
  drop their lock files.
- Process shows as `ratatosk serve`. Installed at `~/.ratatosk/bin/<version>/ratatosk`.
- Reads (graph/log, refs, commit detail, search) with `gix`, kept in memory: commits in
  columns (no allocation per commit; the musl allocator is slow and serializes threads), read
  ahead from the packs on up to 8 threads at open. Numbers and how to reproduce them:
  `docs/design/performance.md`.
  Graph lane layout is computed on the server; the app only draws.
- Writes (stage, commit, checkout, branch, merge, fetch/pull/push, stash) call the
  server's own `git` so hooks, config and credentials behave as in a terminal.
  `Fetch.background` (the automatic fetch) never asks for anything: no askpass, no credential
  manager window, ssh in `BatchMode`. It fails instead, and the app shows no error for that.
- Status and diffs: `git status --porcelain=v2 -z` and `git diff` (fast, correct);
  re-run only when the watcher says something changed.
- Watcher: inotify (`notify` crate) on the work tree + `.git`, debounced ~150 ms,
  ignoring `.git/objects` churn and gitignored dirs where cheap. Falls back to
  polling `.git/index`/`HEAD`/refs mtimes when inotify watches run out.
  On Windows one recursive watch covers the whole tree instead of one watch per directory.

### Log pages and the compact graph encoding (protocol)

- `Log { offset, limit, compact? }` → `Log { total, offset, rows: [GraphRow], laneColors? }`.
  Without `compact` (old clients) the answer is unchanged: every row's `down` lists every segment
  between its centre and the next row's, lanes passing straight through included. On git.git that
  is 300–880 KB per 200-row page past the first few thousand rows (up to ~25k segments).
- With `compact: true` the answer adds `laneColors` (colors of the lines arriving at the first
  row, by column, `null` = none) and rows leave out what a reader can rebuild: straight
  pass-throughs, and lines that bend while keeping the color they arrived with, which go into
  `bends: [from, to, count, …]` runs instead (each run = `count` segments `from+i → to+i`). What
  stays in `down` is the dot's own edges (and anything the rules would not rebuild exactly). The
  exact decoding rule is the `GraphRow` doc comment in `crates/protocol`; `expand_compact_downs`
  is the reference decoder, and tests expand every page of a random-graph corpus and of a
  1200-row checkpointed graph back to the full form. No `laneColors` in the answer means full rows.
- Measured on git.git (86k commits, 200-row pages, `drive` example in WSL): row 0 131 → 68 KB,
  row 10k 318 → 69 KB, row 40k 674 → 75 KB, row 70k 314 → 68 KB; worst of 87 pages sampled every
  1000 rows 77 KB (full: 883 KB). Server time per page 4–10 ms → 1–2 ms. What is left is mostly
  commit fields (ids, parents, summary, author), not the graph.

### Graph row order (protocol)

- `SetGraphOrder { order }` with `order` = `"topo"` (default), `"commitDate"` or `"authorDate"`
  → `Done`; the server rebuilds the graph and sends `RefsChanged`. Like `SetGraphFilter` it holds
  for the open repository until it is closed or another one is opened (a new `OpenRepo` starts in
  topo order); the filter and the order are independent, and both survive ref changes.
  `RepoInfo.order` reports the active one (older servers omit it: topo).
- Every order lists a commit above all of its parents. `topo` keeps branches together (a
  branch's first-parent run is unbroken, a merged branch sits right under its merge; tips newest
  commit date first). `commitDate`/`authorDate` take, of the commits whose children are all
  listed, the newest by committer/author date next, as `git log --date-order` /
  `--author-date-order` (ties: HEAD among tips, then the commit that became ready first, as
  git's queue does). On git.git the first 5000 rows match `git log` exactly in both date orders.
  Lane layout rules, invariants and the compact encoding are the same for all three
  (`order_commits` in `crates/graph-core`; the tests fuzz invariants and compact round trips in
  every order). Agentless runs `rev-list --date-order`, or `--author-date-order` with
  `--format=%at %ct` for author times, and lays out with the same call.
- Measured on git.git (86k commits, 200-row compact pages every 1000 rows, release build in
  WSL): widest row topo 157 lanes, commit date 189, author date 192; compact pages average
  69.5 / 72.6 / 71.9 KB, worst 77 / 86 / 81 KB. Full (non-compact) pages grow more near the
  top, where date order keeps many branches open: row 0 131 → 460 / 492 KB, row 40k 674 → 782 /
  829 KB. Rebuild on switching about 50 ms (commits already decoded).

### Code search (protocol)

- `SearchCode { query, regex?, ignoreCase?, path?, limit, allRefs? }` → `SearchCodeHits { hits: [{ sha,
  summary, author, time }], truncated, timedOut, allRefs? }`. Commits whose diff adds or removes `query`
  (`git log -S<query>`), or with `regex` whose added or removed lines match it (`-G`, extended
  regular expression). `ignoreCase` is `--regexp-ignore-case` and folds ASCII only (git runs in
  the C locale). `path` is one file or directory, taken literally. Merge commits have no diff and
  are never listed; textconv and external diff programs are not run.
- Scope: the tips of the current graph filter and HEAD (hidden and non-solo branches are left
  out), given to git on stdin. With `allRefs` ("모든 브랜치") git gets `--branches --remotes
  --tags` and HEAD instead, so hidden and non-solo branches are searched too; stashes and other
  refs are not. Hits come in git's order, newest commit date first, whatever the graph order.
- A server that does not know `allRefs` ignores the field, searches the graph's tips and answers
  without it; the app asked for it and did not get it back, so it says only the graph's branches
  were searched.
- Bounds: `limit` is at most 500 (the app asks for 100) and git gets 30 s; then it is stopped and
  the answer holds what it printed, with `truncated` and `timedOut`. `Cancel` stops it
  (`cancelled`). Bad regular expressions are `gitFailed`.
- A server from before this request answers `badRequest` "cannot decode request"; the app says
  the server needs updating. Agentless runs the same command as the cancellable `pickaxe` op;
  it answers one request at a time, so others wait while a search runs (a Ping is answered
  locally). Its budget is therefore 10 s, not 30 s, and the op sets `GIT_FLUSH=1`: stdout goes to
  a file there, and without it the hits found before the timeout stay in git's buffer and are lost.

### Interactive rebase (protocol)

- `RebasePlan { onto }` → `RebasePlan { ontoSha, headSha, branch, commits: [PlanCommit { sha, short,
  summary, author, time }] }`: the commits of `onto..HEAD`, oldest first, as `git rebase -i` lists
  them (merges and commits already in `onto` by patch left out). BadRequest when HEAD is detached
  or the range has merge commits without `keepMerges` (flattening merges silently is worse than
  refusing).
- `RebaseInteractive { onto, steps: [RebaseStep { sha, action: pick|reword|squash|fixup|drop,
  message? }] }` → `Done`, streaming `Progress`. Steps name every planned commit once, in the new
  order (else Conflict: reload the plan). The first non-drop step cannot be squash/fixup; reword
  needs a message; squash takes an optional one (the last given in a squash run wins; none = git's
  combined text with its comment lines stripped); other actions refuse a message.
- How: git runs with `GIT_SEQUENCE_EDITOR` / `GIT_EDITOR` set to this binary
  (`ratatosk __rebase-todo|__rebase-editor <state dir> <file>`, both paths sh-quoted) and
  `commit.cleanup=whitespace`, so supplied messages are kept verbatim (lines starting with `#`
  included). The todo and messages live in `<git dir>/ratatosk-rebase/`; the editor picks the message
  by the step git is committing (last line of `rebase-merge/done`). Commits that become empty
  are dropped (`--empty=drop`, git ≥ 2.26).
- Conflicts: Conflict, the rebase stays in progress. `Operation` continue/skip keep supplying the
  remaining messages (only when the state's recorded HEAD matches `rebase-merge/orig-head`); the
  state directory is removed once no rebase is in progress.
- Keeping merges: `RebasePlan { onto, keepMerges: true }` answers git's own `--rebase-merges`
  todo: `lines: [PlanLine { kind: pick|label|reset|merge|updateRef|other, line, sha?, segment }]`
  plus `commits` in todo order, merge commits included (`merge: true`). The todo is captured by
  running `git rebase -i --rebase-merges --no-autostash` with `core.hooksPath` pointing at nothing
  and `GIT_SEQUENCE_EDITOR=ratatosk __rebase-capture <file>`, which copies the todo out and empties
  it, so git stops ("nothing to do") before touching HEAD, index or work tree; it runs under the
  write lock and, like any rebase, needs a clean work tree (else BadRequest).
  `RebaseInteractive { …, keepMerges: true }` takes steps for every non-merge commit only (a
  merge in `steps` is BadRequest); a commit may only move within its `segment` (consecutive picks;
  every other todo line starts a new one), and each segment follows the usual rules. Non-pick
  lines are written back verbatim; git runs with `--rebase-merges`. Undo as any interactive
  rebase.

### More git features (protocol)

- Submodules: `RepoInfo.submodules` and `Refs.submodules` = `[Submodule { path, name, url?,
  recordedSha?, headSha?, status: uninitialized|clean|modified|outOfDate }]` (top level only;
  open a submodule with `OpenRepo` on its path to see its own). Built from `.gitmodules`, the local
  config, the index's gitlinks, each submodule's HEAD and the porcelain `S<c><m><u>` field (no
  `git submodule status`, which fails on a stray gitlink). `Status` marks submodule entries with
  `FileChange.submodule` (the same states; left out for files). `SubmoduleUpdate { paths, init,
  recursive }` (streams, may fetch) and `SubmoduleSync { paths, recursive }` → `Done`; empty
  `paths` = all.
- Worktrees: `Worktrees` → `Worktrees { worktrees: [Worktree { path, branch?, head?, detached,
  bare, locked, lockReason?, prunable, isMain, isCurrent }] }`. `WorktreeAdd { path, branch?,
  newBranch, start? }` (relative paths against the work tree root; streams), `WorktreeRemove {
  path, force }` (not the open one), `WorktreePrune` → `Done`. These also work in a bare repo.
- Git LFS (never fails without git-lfs): `RepoInfo.lfs = { installed, trackedPatterns }` or null
  when the repo does not use LFS. `FileChange.lfs` (Status, CommitDetail, Compare) from `git
  check-attr filter`; `FileDiff.lfs` when the hunks are pointer texts. `Blob` (unless `raw`)
  replaces a pointer by the real content, from the local object store (`lfs.storage` or
  `<common dir>/lfs/objects`) or `git lfs smudge` when installed, capped by `maxBytes`, and adds
  `lfs: { oid, size, smudged }`. `LfsLocks` → `LfsLocks { locks: [LfsLockInfo { id, path, owner?,
  lockedAt?, ours? }] }`, `LfsLock { path }`, `LfsUnlock { path, force }`: NotFound without
  git-lfs or when the LFS endpoint (lfs.url, `.lfsconfig`, the remote's lfsurl/url) is not an
  http(s)/ssh server.
- Signing: `Commit.sign` null = repo config, true = `-S`, false = `--no-gpg-sign`. Git runs in its
  own session without a controlling terminal, so a key needing a passphrase fails instead of
  hanging; the error's first line starts with "signing failed". `CommitDetail.signature = {
  status: good|untrusted|bad|unknownKey|expired|revoked|none, signer?, key? }` from `%G?/%GS/%GK`
  (no git run for unsigned commits).
- Merge editor: `Blob` revs `:1`/`:2`/`:3` = base/ours/theirs of a conflicted path (NotFound when
  that stage is absent). `WriteFile { path, contentBase64, stage }` → `Done`: inside the work tree
  only (no `..`, no `.git`, no symlink on the way or at the file), temp file + rename, the old
  mode kept, `git add` when `stage`.
- Gitflow with plain git: `FlowConfig` → `FlowConfig { config: { main, develop, prefixes: {
  feature, release, hotfix, versionTag }, source: ratatosk|gitflow }? }` (`ratatosk.flow.*`, else
  git-flow's `gitflow.*`). `FlowInit { main, develop, prefixes }` stores `ratatosk.flow.*` and
  creates develop from main. `FlowStart { kind: feature|release|hotfix, name, base? }` checks out
  `<prefix><name>` from develop (hotfix: main). `FlowFinish { kind, name, tagMessage?,
  deleteBranch }`: feature → `merge --no-ff` into develop; release/hotfix → into main, annotated
  tag `<versionTag><name>`, then into develop; ends on develop. Clean work tree needed; steps
  already done are skipped, so after a Conflict: resolve, commit, finish again. Start and a
  completed finish are journaled (`flowStart`, `flowFinish`): undo restores the deleted branch,
  switches back to it, moves main/develop back and deletes the tag.

### Merge options and patches (protocol)

- `Hello.features` lists what was added within protocol 1: `mergeModes`, `patches`. An older server
  program sends none. It also ignores fields it does not know, so a `squash` sent to it would run
  as a plain merge: the app offers the other merge modes and the patch actions only when listed
  (agentless mode sends both).
- `Merge { branch, mode? }`, `mode`: `default` (git's own: fast-forward when possible), `noFf`,
  `ffOnly` (refuses with git's "Not possible to fast-forward"), `squash` (`merge --ff --squash`:
  stages the result, HEAD stays). There is no message field: git writes `MERGE_MSG` / `SQUASH_MSG`.
- A squash is not one of git's operations. `Status.squash` is true while `SQUASH_MSG` exists with no
  operation in progress; committing clears it. `Operation { abort }` then runs `git reset --merge`,
  which also drops what was staged after the squash (the app's confirmation says so). No undo entry:
  HEAD did not move. The commit made from it is an ordinary `commit` entry.
- `FormatPatch { shas, base? }` → `Patch { name, data, commits }` (`data` = base64 of one mbox from
  `git format-patch --stdout`). Without `base`, the listed commits (a merge or an empty commit is
  BadRequest). With `base`, `base..shas[0]` with merges skipped. At most 500 commits. Works in bare
  and read-only repositories.
- `ApplyPatch { data, mode? }` → `Done`, at most 20 MB, through git's stdin. `am` (default): mail
  format only, refused with staged changes or an operation in progress; `git am --3way`. When it
  stops, the answer is Conflict "git am stopped …" and `Status.operation` is `am`
  (continue/skip/abort). `apply`: `git apply`, work tree only, all or nothing.
- A finished `am` is journaled (`applyPatch`, undone like a merge); `apply` is not. A server older
  than this kind reads a journal that holds one as empty.

### Reflog (protocol)

Lost commits (a `reset --hard`, a deleted branch, a rebase made in a terminal) are found again
through git's reflog; undo (below) only covers what Ratatosk did itself.

- `Reflog { reference?, limit }` → `Reflog { entries: [ReflogEntry { sha, selector, action, message,
  date, reachable }] }`, newest first, at most 2000. `reference` null = HEAD, else a branch (or
  `refs/…`) name; anything git could read as an option or a revision expression is BadRequest.
  A ref without a reflog (bare repository, `core.logAllRefUpdates` off, unknown name, unborn
  HEAD) answers no entries.
- `action` is the first word of git's reflog subject, lower case (`commit (amend)` → `amend`,
  `commit (merge)` → `merge`); `message` is the rest. `date` is when the ref moved. `selector`
  numbers the entries (`HEAD@{3}`).
- `reachable`: false when no branch, remote branch, tag or HEAD reaches the commit. One
  `git rev-list --stdin --not HEAD --branches --remotes --tags` covers all entries: it walks
  until the two sides meet and lists only commits no ref holds. 4 MB of its output is read (about
  100k commits); entries past that count as reachable.
- Git: `git log -g -z --date=unix --format=%H%x1f%gd%x1f%gs`. Agentless mode runs the same two
  commands (ops `reflog` and `lost`); the parser is shared (`crates/protocol/src/reflog.rs`).
- UI: a view over the graph pane (`repo/ReflogView.tsx`), opened from the command palette, the
  repository menu, a local branch's menu (that branch's reflog) and the HEAD row's menu in the
  graph. Read-only views offer none of these: their bare clone keeps no reflog. Picking an entry (click, ↑↓) shows the commit on the right and brings the graph to it
  when it is there; Enter or a double click also closes the view; Esc closes it. Entries no ref
  holds are marked "그래프에 없음". Row actions (bar and context menu): new branch there, Reset the
  current branch to it (the usual confirmation and undo journal), Cherry-pick, copy SHA.
  The sidebar's "분리된 HEAD" row (shown while HEAD is detached) offers it too. Mock: `#demo=reflog`.

### Bisect (protocol)

- `BisectStart { bad?, good: [] }` (sha or ref), `BisectMark { mark: good|bad|skip, sha? }` (default
  HEAD, the commit being tested), `BisectReset`, `BisectNext` → `Done`. One side may be left out at the start;
  git then waits for it. `Operation { abort }` on a bisect is the same as `BisectReset`.
- `Status.bisect` (absent when not bisecting) = `{ bad?, good: [], skipped: [], current?, remaining?,
  steps?, firstBad?, suspects: [], original?, candidates? }`. Read from `BISECT_START`, `BISECT_TERMS`,
  `BISECT_LOG` and `refs/bisect/*`, so a bisect started in a terminal (also with its own terms)
  shows up too. `remaining`/`steps` come from `git rev-list --bisect-vars`, `firstBad` from the log's
  "# first bad commit" line, `suspects` from its "possible first bad commit" lines (only skipped
  commits were left; that mark is not an error). The parsing is `crates/server/src/bisect.rs`,
  used by agentless mode as well.
- `candidates`: the ids of `git rev-list bad --not good…` (skipped commits and `bad` included),
  sent when `bisect_all` is at most 2000, else absent (also absent once there is an answer, and
  from an older server). The graph fades the text and node of every other commit.
- A mark can be recorded while its checkout fails (a file in the way): git exits non-zero, naming
  the files, and HEAD stays. The app shows them in the banner with 다시 시도 (`BisectNext`:
  `git bisect next`) and Stash. A banner that was not there for the failure notices the same state
  from HEAD still carrying a verdict.
- Refused: starting while any operation is in progress (Conflict); a good commit that is not older
  than the bad one (BadRequest "… older than the bad commit", before git records it); tracked
  uncommitted changes at the start and on a mark while one side is still missing (BadRequest
  "uncommitted changes …", since those move HEAD away from the user's own checkout). Later marks
  are left to git, which refuses only when the checkout would overwrite something; the same mark
  can be repeated after a stash. A start that fails part way is reset.
- Not journaled for undo: `BisectReset` is the way back to `original`.

### Undo / redo (protocol)

- `UndoInfo` → `Undo { undo: UndoEntry?, redo: UndoEntry? }`, where `UndoEntry { id, label, kind,
  time, detail?, blocked? }`. `kind`: commit, amend, checkout, createBranch, deleteBranch,
  renameBranch, reset, merge, cherryPick, revert, rebase, interactiveRebase, stashDrop, createTag,
  deleteTag, flowStart, flowFinish, applyPatch. `blocked` is a cheap refs/HEAD check (dirty tree is checked only by the request).
  The UI re-asks after each mutation and on `RefsChanged`.
- `Undo { id }` / `Redo { id }` → `Done`. `id` must be the top entry (else Conflict).
- Journal: per repository, in memory and in `<git dir>/ratatosk-undo.json` (survives reconnects),
  50 entries per stack; a new journaled operation clears redo. Each entry stores before/after
  states and every step re-checks them first (HEAD branch and commit, ref values via
  `update-ref <new> <old>`), so changes made in a terminal never get clobbered: the entry is
  refused until the state matches again. Refused while a merge/rebase/… is in progress.
- What undo does: commit/amend → move the branch back (`reset --soft`, changes stay staged; a root
  commit goes back to an unborn branch); reset → back with the same mode (hard → `--keep`);
  merge/cherry-pick/revert/rebase/interactive rebase → `reset --keep` to the old commit, only on a
  clean work tree (untracked files allowed); checkout → switch back (and delete a tracking branch
  it created); create/delete/rename branch (upstream config restored); tag create/delete
  (annotated tag objects restored); stash drop → `stash store` again (as stash@{0}).
  Merge-likes stopped on conflicts become entries when `Operation` (or a commit) finishes them.
- Not journaled: discard, push, fetch, pull, staging, stash save/apply/pop/clear, remotes.

## Connection (app backend)

- Uses the system ssh, so `~/.ssh/config`, ProxyJump, agents, keys all work exactly as in
  a terminal. Windows: `%SystemRoot%\System32\OpenSSH\ssh.exe`; macOS/Linux: `/usr/bin/ssh`;
  then `ssh` on PATH, then `/usr/local/bin`, `/opt/homebrew/bin`, `/bin` (a macOS GUI app
  gets a minimal PATH).
- Child processes (Windows stays the primary platform):
  - Windows: no console window; ssh and everything it starts (askpass, ProxyCommand) sit in a
    job object with kill-on-close, terminated once ssh exits and when the app dies.
  - macOS/Linux: ssh runs `setsid` (its own session and process group, no controlling tty, so
    it always asks through askpass); killing the group replaces the job. Linux also sets
    `PR_SET_PDEATHSIG` = SIGKILL, with all helpers forked by one long-lived thread (the signal
    follows the forking thread). macOS has no equivalent: the exit hook and the job's drop kill
    the group, and on a crash ssh still gets stdin EOF.
- One ssh process per connected host does everything: version check, upload when
  missing, then `exec ratatosk serve`. Bootstrap script (sent as the remote command):

  ```sh
  V=<version>; D="$HOME/.ratatosk/bin/$V"; B="$D/ratatosk"
  h() { first of sha256sum | shasum -a 256 | openssl dgst -sha256 -r | busybox sha256sum
        on "$1"; H=<hex digest>, or empty when no tool exists; }
  case $(uname -m) in x86_64|amd64|x64) E=<sha256 of the bundled x86_64 binary> ;;
    aarch64|arm64) E=<sha256 of the bundled aarch64 binary> ;; *) E= ;; esac
  if [ -x "$B" ]; then h "$B"
    if [ -z "$E" ] || [ -z "$H" ] || [ "$H" = "$E" ]; then echo RATATOSK_READY; exec "$B" serve; fi
  fi
  echo "RATATOSK_NEED $(uname -s) $(uname -m)"
  IFS= read -r SIZE; IFS= read -r SUM
  T="$B.tmp.$$"; M=$(umask); umask 077
  mkdir -p "$D" || exit 90
  find "$D" -maxdepth 1 -name "ratatosk.tmp.*" -mmin +10 -exec rm -f {} +
  head -c "$SIZE" > "$T" || { rm -f "$T"; exit 90; }
  h "$T"; if [ -z "$H" ]; then rm -f "$T"; exit 92; fi
  if [ "$H" != "$SUM" ]; then rm -f "$T"; exit 91; fi
  umask "$M"
  chmod 755 "$T" && mv -f "$T" "$B" && echo RATATOSK_READY && exec "$B" serve
  ```
  (Sent as one line: `sh -c '...'`, statements joined with `; `, no single quotes and no `!` inside: csh and tcsh expand `!` even within single quotes and stop with "Event not found"; a test checks every remote command line.)
  Exit codes: 90 write failed, 91 checksum mismatch, 92 no checksum tool. The binary is
  never installed unverified.
  An installed binary is reused only when its SHA-256 matches the bundled binary for the
  server's arch; a stale binary of the same version (dev or patch rebuild) is replaced.
  An admin pre-install of the release asset has the same checksum and is kept. Without a
  checksum tool or a bundled binary for the arch, the installed binary is used as is.
  Hashing the ~3 MB binary costs about 10 ms per connect.
  The app reads stdout lines until `RATATOSK_READY`; on `RATATOSK_NEED <os> <arch>` it
  writes `<size>\n<sha256hex>\n<bytes>` from its bundled binaries
  (`resources/server/<arch>/ratatosk`). After READY, stdout carries frames.
- Prompts (host key, password, OTP, passphrase) go through `SSH_ASKPASS` with
  `SSH_ASKPASS_REQUIRE=force`: the askpass program is the app's own exe in askpass
  mode; it relays the prompt to the running app over a loopback socket guarded by a
  random token, the UI shows a dialog, the answer is printed to stdout. `DISPLAY` is set
  (to a dummy) only on Windows; on macOS/Linux `force` doesn't need it (OpenSSH ≥ 8.4).
- Hosts list: parse `~/.ssh/config` `Host` entries without wildcards. Also allow a
  free-form target `user@host[:port]`.

### Agentless mode (app backend)

For servers where uploading a program is forbidden or cannot work. The server needs only
`sh` and `git`; Ratatosk is slower there but the UI is the same. Code: `app/src-tauri/src/agentless/`.

- Per-host setting, sent as `connect { mode }`: `agent` (upload `ratatosk serve`, failures are
  errors), `agentless` (never upload) or `auto` (default: try the agent, fall back in the same
  ssh session, so there is one login and one OTP). In auto the bootstrap above falls back,
  printing `RATATOSK_AGENTLESS <reason>`, when the version directory cannot be created (`mkdir`),
  the upload cannot be written (`write`; the rest of the upload is drained first), there is no
  checksum tool (`nosum`), the app has no binary for the server's OS/CPU (it answers
  `RATATOSK_NEED` with `agentless` instead of a size: `noarch`), installing fails (`install`), or
  the binary does not run (`ratatosk --version` fails: noexec home, exec policy; `noexec`). A
  checksum mismatch stays an error. Agentless mode runs `echo RATATOSK_AGENTLESS chosen`.
- After `RATATOSK_AGENTLESS` the app writes `<length>\n<script>`: one line of POSIX sh, a
  request loop (`agentless/script.rs`) that prints `RATATOSK_SH 1 <os> <arch> <git --version>`
  when ready (`RATATOSK_SH_FAIL git|tmp` when it cannot run). Sending it on stdin keeps the
  command line short; it is the app's own code, like the agent binary.
- Loop protocol, one request at a time: `Q <op> <nargs> <payload bytes>\n`, then one line per
  argument (`=text` for printable ASCII without `\`, else `%` + `printf %b` escapes: `\\`,
  `\0ooo`), then the payload as the op's stdin (patches, commit and tag messages). Answer:
  `R <rc> <stdout bytes> <stderr bytes>\n` + both outputs. Streaming ops (commit, merge,
  cherry-pick/revert, rebase, continue/abort, fetch, pull, push, clone) send `P <n>\n<bytes>`
  chunks of stderr every 0.2 s and `D\n`; the app answers `C\n` (cancel: the git process is
  sent SIGTERM) or `J\n`, then gets an `E` line shaped like `R`. A commit is cancelled after
  10 minutes (a hook waiting for input).
- Safety: opcodes map, through a `case` over literal names, to fixed command lines. Request
  data only ever reaches them as positional parameters expanded inside double quotes; the
  loop never uses `eval`, globbing is off, and paths are passed after `--` (as
  `:(literal)` pathspecs). Revisions and names git could read as options are refused by the
  app first (same checks as `ratatosk serve`). Tests fuzz the argument encoding and run hostile
  file names, messages and ignore patterns through a live loop.
- The app side (`agentless/engine.rs`) speaks the normal protocol to the session: `Hello`
  has `serverVersion: "agentless"`, `pid: 0`, `arch` from `uname -m`; `RepoInfo.watchMode` is
  `poll (agentless)`. The graph is laid out on the client from `git rev-list --parents
  --timestamp` with the server's own code (`crates/graph-core`), so pages are identical to
  agent mode (a live test compares git.git pages); author lines are fetched per page, all
  messages once on the first Search. Requests run one at a time; a Ping during a long one is
  answered locally.
- On the server the loop keeps one private temporary directory (`mktemp -d`, mode 700) for
  op outputs and patches, removed when the session ends. Ratatosk itself writes nothing else there.
- Live updates: while idle, every 3 s (at most 10% of the time: slow repos back off up to
  60 s, and after every mutation) one `poll` op returns the refs snapshot, `git status
  --porcelain=v2`, `git diff --numstat` and the index checksum: changed refs rebuild the graph
  (`RefsChanged`), a changed index sends `IndexChanged`, changed status or line counts send
  `WorkTreeChanged` with up to 20 paths. An edit that keeps a file's line counts is not seen.
- Merge modes and patches work the same: each mode is its own op (`mergenf`, `mergeff`, `mergesq`),
  patch text is the payload of `am` / `wapply`, and export is `fpatch` / `fpatchr`.
- Not available (BadRequest "not available in agentless mode"): interactive rebase plans,
  undo/redo (`UndoInfo` answers no entries), worktrees, submodule and LFS commands, gitflow,
  `WriteFile`. Untracked files show no line counts; `Blob` does not smudge LFS pointers.
- The open runs one `pollg` op: refs, status baseline and `rev-list` of every tip (on the
  server beside the status). Commits fetched stay known for the session, so a rebuild after a
  ref moved fetches only `rev-list <new tips> --not <known tips>` (git.git after a commit:
  60 ms and 93 bytes instead of 650 ms and 8.9 MB). A poll lists refs without peeling first
  and, when that listing matches the last one sent, answers the refs part with exit code 75
  and no data (the loop keeps the listing in its temp dir); 16k refs cost 95 ms a tick
  instead of 220 ms and 1.9 MB.
- The loop ends itself after about two minutes without a request and no op running (a
  watchdog subshell; four 30 s ticks, `RATATOSK_SH_IDLE_TICK` for tests); the app sends a `ping`
  op after 30 s of silence.
- Measured on git.git (83k commits, WSL test server via its VM address, release build): agent
  open + first page 0.18 s, agentless 0.85-0.97 s, almost all of it the server's `rev-list`
  (git.git has no commit-graph file).

## This computer (local repositories)

Repositories on the machine the app runs on, with no ssh. The connect screen has a fixed first
row, "이 컴퓨터" / "This computer" (not editable, no ssh fields), and recent and pinned repos
carry that name where a host name would be.

- Target: the reserved string `:local` (`LOCAL_TARGET` in `crates/protocol`, mirrored in
  `app/src/protocol.ts`). It can never be an ssh alias or `user@host`, so it cannot collide with
  a host. Saved sessions, workspaces and recent lists store it like any target.
- Server: the app's own exe. `ratatosk-app serve` (and the rebase editors `__rebase-todo`,
  `__rebase-editor`, `__rebase-capture`) are answered at the top of `main` by
  `ratatosk_server::run_cli`, before Tauri, the single-instance plugin or any window exist. The
  server crate is a library plus the thin `ratatosk` binary the Linux build uploads. A session
  spawns `current_exe() serve` with piped stdio (in the same kind of job object / process
  group as ssh), reads the same framed protocol, pings, and checks `Hello` as for ssh; nothing
  else of the ssh path runs (no resolve, bootstrap, upload, askpass listener or agentless).
  Interactive rebase re-invokes the app exe as git's editor (`current_exe()`, forward-slash path
  on Windows).
- Git: the server runs the user's own `git` with their credential helper and ssh-agent, and
  `GIT_TERMINAL_PROMPT=0` as everywhere. The connect checks `git --version` first (also in
  `Program Files/Git/cmd` and the like, which then go on the server's PATH); without git it
  fails with "이 컴퓨터에 Git이 없습니다. Git for Windows를 설치한 뒤 다시 여세요.". Every child the
  server starts on Windows (git, git-lfs, taskkill) uses `CREATE_NO_WINDOW`.
- Errors never mention ssh: a server that cannot start or stops later says so ("이 컴퓨터의 서버
  프로그램이…"). Diagnostics list git, and leave out the ssh check when every session is local.
- Paths: native (`C:\Users\dev\repo`). `home` answers the user profile (plus `source\repos`
  and `Documents\GitHub` when present). `ListDir` on Windows accepts `C:` (taken as `C:\`) and
  a single backslash, which lists the drives; the picker goes from a drive root up to that
  list. Repo roots come back as plain native paths (no `\\?\`, no forward slashes), also for
  worktrees. The UI's helpers (`app/src/core/paths.ts`) handle both styles: basename, join,
  parent, breadcrumbs, relative paths; paths inside a repository stay `/`-separated.
- Terminal: a local pty in the repo folder: `pwsh.exe` if on PATH, else Windows PowerShell
  (`$SHELL` on macOS/Linux). VS Code: `code <folder>`, no Remote - SSH. "Copy ssh command" becomes
  "Copy folder path". Clone, new repository and the forge features work unchanged.

## Bridge: Tauri commands and events (app/src-tauri ⇄ app/src)

All payloads are JSON; protocol types appear exactly as serialized by `crates/protocol`.

Commands (`invoke`):

| command | args | returns |
|---|---|---|
| `list_hosts` | – | `HostEntry[]` = `{ alias, hostname?, user?, port?, proxyJump? }` |
| `connect` | `{ target: string, mode?: "agent" \| "agentless" \| "auto", viewAccount?: string }` (alias or user@host:port; mode defaults to `auto`, see Agentless mode; `viewAccount` only with `:local`, see Read-only view) | `{ sessionId: string, hello: ServerMsg(hello) }` (`hello.serverVersion` is `"agentless"` when the session runs without the server binary) |
| `disconnect` | `{ sessionId }` | – |
| `rpc` | `{ sessionId, req: Request, clientId?: string }` | `Response` (rejects with `RpcError` JSON; code `disconnected` when the session is gone) |
| `cancel` | `{ sessionId, clientId }` (or `requestId`) | – |
| `set_language` | `{ lang: "ko" | "en" | null }` | – |
| `diagnostics` | – | `string`: versions, ssh, sessions, scrubbed log tail |
| `check_update` | – | `{ available, version?, notes? }` |
| `install_update` | – | – (relaunches) |
| `answer_prompt` | `{ promptId, answer: string \| null }` (null = cancel) | – |
| `window_control` | `{ action: "minimize" \| "toggleMaximize" \| "close" }` | – |
| `platform` | – | `{ os: "windows" \| "macos" \| "linux", arch, titleBar: "custom" \| "overlay", trafficLightInset: number }` |
| `terminal_open` | `{ target, cwd, cols, rows }` | `{ terminalId }` (see Terminal) |
| `terminal_write` | `{ terminalId, data }` (base64) | – |
| `terminal_resize` | `{ terminalId, cols, rows }` | – |
| `terminal_close` | `{ terminalId }` | – (idempotent) |
| `patch_save_file` | `{ name, data }` (base64) | `string \| null` (where it was saved; native save dialog) |
| `patch_open_file` | – | `{ name, data, tooLarge } \| null` (native open dialog, 20 MB cap) |
| `forge_*` | see Forge integration | rejects with `ForgeError` `{ code, message, detail?, retryAfter? }` |

`rpc` with a streaming request (fetch/pull/push/merge) resolves when git finishes;
progress lines arrive as events meanwhile.

Events (`listen`):

| event | payload |
|---|---|
| `ratatosk://repo-event` | `{ sessionId, event: Event }` |
| `ratatosk://progress` | `{ sessionId, requestId, clientId?, line }` |
| `ratatosk://prompt` | `{ promptId, sessionId, sessionTarget, kind: "password" \| "otp" \| "hostKey" \| "passphrase" \| "other", text: string, secret: boolean }` |
| `ratatosk://prompt-closed` | `{ promptId }` |
| `ratatosk://update-progress` | `{ downloaded, total?, done }` |
| `ratatosk://connection` | `{ sessionId, state: "connecting" \| "uploading" \| "ready" \| "closed", detail?: string, latencyMs?: number }` | The UI also pings every 15 s on its own; a ping unanswered for 12 s shows "server not responding" (status bar, sidebar footer, tab tooltip) until a reply arrives. No event carries this. 
| `ratatosk://ai` | `{ requestId, delta }` (a piece of an AI answer; see AI commit messages) |
| `ratatosk://terminal` | `{ terminalId, data: string }` (base64 output) or `{ terminalId, exit: { code: number \| null } }` |

Connect rejections and `closed` details are strings shaped `headline\n\ndetails`: the UI shows the headline and puts the rest under 자세히.

### Window chrome per platform

`platform` tells the UI what to draw. Windows and Linux: no OS decorations, the UI draws its
title bar, a drag region and minimize/maximize/close (`window_control`) — `titleBar: "custom"`.
macOS (`tauri.macos.conf.json`): `titleBarStyle: Overlay` with a hidden title, so the OS draws
the traffic lights over the page's top-left corner — `titleBar: "overlay"`; the UI draws no window
buttons, keeps `trafficLightInset` px free at the left of its top bar and keeps that bar a drag
region (`data-tauri-drag-region`). Linux bundles come from `tauri.linux.conf.json` (deb, AppImage).
Browser shortcuts: WebView2 binds Ctrl+P/F5/Ctrl+F…, so Windows release builds turn them off;
WebKitGTK and WKWebView bind none of these without an app menu.

### Terminal

An interactive login shell on the repo's host, in the repo folder: a second ssh process per
terminal inside a pseudo terminal (ConPTY on Windows, a pty on macOS/Linux, via `portable-pty`).

- Command: `ssh -tt -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=15
  -o RemoteCommand=none -o ClearAllForwardings=yes -o ForwardX11=no [-p port] -- <dest>
  "sh -c 'cd -- <dir>; exec \"${SHELL:-/bin/sh}\" -l'"`, `TERM=xterm-256color`. The rest of
  the user's ssh config applies as in their own terminal (agent forwarding included).
- `<dir>`: a double-quoted word; plain paths as they are (`~`/`~/x` start at `$HOME`),
  anything else as `"$(printf "\ooo…")"` octal escapes, so the script never holds a single
  quote or a backslash-escape that the login shell (bash, zsh, fish, csh) would read inside
  the outer quotes. Newline, CR and NUL are refused. A folder that can't be entered leaves the
  shell in the login directory (sh prints why); an empty `cwd` opens the login directory.
- Prompts go through the askpass relay like connections (`ratatosk://prompt`,
  `sessionTarget` = the target); cancelling one closes the terminal.
- `terminal_open` resolves once ssh is started, not logged in: login errors appear as output,
  followed by `exit`. `terminal_write` is a non-async command (runs in call order) that only
  queues bytes for a writer thread; at most 1 MB per call. `cols`/`rows` are clamped to 1–1000.
- Output: raw bytes, batched (whatever arrives within 8 ms of the first chunk, at most 256 KB)
  and base64-encoded, so UTF-8 split across reads arrives intact: feed the decoded bytes to
  xterm.js (`term.write(Uint8Array)`). Escape sequences are passed through as is; xterm.js
  answers terminal queries itself via `onData` → `terminal_write`. Exception: ConPTY's first
  cursor-position query (`ESC[6n`) is answered by the backend and not forwarded.
- `exit` is the last event for a terminal: `code` is the shell's exit status, or null when the
  terminal was closed (`terminal_close`) or killed by a signal. The id is gone afterwards
  (`terminal_write`/`terminal_resize` then reject).
- Lifetime: Windows: job object (kill-on-close). macOS/Linux: ssh leads its pty session;
  closing kills the process group, and if the app dies the pty master closes and the kernel
  hangs up the session. All terminals are closed on page reload and app exit.
- Commands from the palette (Ctrl+P): input starting with `git ` (or any command after `>` / `$ `) offers
  "실행: …". The line (one line, control characters removed, otherwise verbatim) plus Enter goes
  through `terminal_write` to the same repo tab's current terminal, opening the panel first. A new
  terminal is used when there is none, or the current one has exited or does not look like it is at a
  prompt (alternate screen, or the text before the cursor does not end like one). A new shell gets
  the line after its first output and 400 ms of quiet (10 s at most). No flags or environment are
  added, and no RPC: the file watcher or poll refreshes the views. The last 20 commands are kept in
  `localStorage` (`ratatosk.cmdHistory`; URLs with a password are not stored). Disabled in a
  read-only view and while offline.
- UI side (to do, xterm.js): listen to `ratatosk://terminal` before `terminal_open` (or buffer
  by id) so no output is lost; send `onData` as base64 UTF-8 and `onBinary` as base64 bytes;
  call `terminal_resize` from the fit addon; on tab close call `terminal_close`.

## Forge integration (pull/merge requests, issues)

Opt-in: no request until the user connects an account (설정 → 계정). Backend module
`app/src-tauri/src/forge` (reqwest + rustls, OS trust store, system proxy); UI `app/src/forge`.
Kinds: `github` (github.com → api.github.com; Enterprise → `<base>/api/v3`), `gitlab`
(`<base>/api/v4`, relative URL roots work), `gitea` (Gitea and Forgejo, `<base>/api/v1`).

- Accounts: `{ id, kind, baseUrl, login, hosts[] }` in `<app config>/forge-accounts.json`; the
  token only in the OS credential store (`keyring`, service `ratatosk-forge`, user = account id).
  `hosts` are extra remote host names (ssh aliases) that mean the account's server.
- Base URLs: https only (http just for loopback); no user info, query or fragment.
- Remote matching (no network): scp-like, `ssh://`, `https://` and `git://` URLs; host =
  the account's host, its public aliases (ssh.github.com, altssh.gitlab.com) or a mapped host;
  path `owner/repo` (GitLab: any depth), a GitLab relative URL root is dropped from https URLs.
- HTTP: 10 s connect / 30 s total timeouts, 8 MB body cap, redirects and `Link: rel="next"`
  pages followed only on the same origin, up to 4 pages of 50. Rate limits (429, or 403 with
  remaining 0): a reset within 2 s is waited out once, otherwise `rateLimited` with
  `retryAfter` seconds. GET retried once on 502–504. Server error text goes to `detail` with
  the token scrubbed.
- Lists fetch CI state only for the first 10 open items (GitHub: check runs + statuses;
  GitLab: the MR's head pipeline; Gitea: combined commit status).

| command | args | returns |
|---|---|---|
| `forge_accounts` | – | `Account[]` |
| `forge_add_account` | `{ kind, baseUrl, token, hosts? }` | `Account` (token checked with `GET /user`; same kind + server replaces the token) |
| `forge_remove_account` | `{ id }` | – (deletes the stored token) |
| `forge_set_account_hosts` | `{ id, hosts }` | `Account` |
| `forge_detect` | `{ remotes: [{ name, url }] }` | `[{ name, url, host, kind?, accountId?, repo?, webUrl? }]` (no network) |
| `forge_list_prs` | `{ remoteUrl, prState?: "open" \| "closed" \| "all" }` | `{ items: PrSummary[], truncated }` |
| `forge_pr_detail` | `{ remoteUrl, number }` | `PrDetail`: summary + `body` (markdown source), `review`, `checkList`, `commentCount`, sizes, `mergeable`, `headRepo` |
| `forge_create_pr` | `{ remoteUrl, headRemoteUrl?, head, base, title, body, draft }` | `PrSummary` (GitLab drafts: `Draft:` title; Gitea: `WIP:`; forks: `owner:branch` / `target_project_id`) |
| `forge_pr_comments` | `{ remoteUrl, number }` | `{ threads: PrThread[], truncated }`, oldest first. `PrThread` = `{ id, path?, oldPath?, line?, side: "old"\|"new", outdated, resolved, canReply, comments: [{ id, author, body, createdAt, verdict? }] }` (see PR review) |
| `forge_pr_files` | `{ remoteUrl, number }` | `{ files: [{ path, oldPath?, status, additions, deletions, patch?, binary }], truncated }`; `patch` starts at the first `@@`, left out for binary files and past 400 KB |
| `forge_add_pr_comment` | `{ input: { remoteUrl, number, body, headSha?, at?: LineRef, threadId? } }` | –; neither `at` nor `threadId`: a general comment. `LineRef` = `{ path, oldPath?, oldLine?, newLine? }` (removed line: old only; added: new only; context: both) |
| `forge_submit_review` | `{ input: { remoteUrl, number, event: "approve"\|"requestChanges"\|"comment", body, headSha, comments: [LineRef & { body }] } }` | `{ posted, bodyPosted, failed?: ForgeError }` |
| `forge_list_issues` | `{ remoteUrl, issueState? }` | `{ items: Issue[], truncated }` (GitHub's PRs filtered out) |
| `forge_list_repos` | `{ accountId, refresh? }` | `ForgeRepo[]` = `{ fullName, description?, private, fork, archived, sshUrl, httpsUrl, updatedAt, webUrl? }`, newest first (see Repository lists) |
| `forge_avatar` | `{ email, sha?, remoteUrls, size }` | `string \| null`: a `data:` URL, null for no photo or any failure (see Profile photos) |
| `forge_open_view` | `{ accountId, fullName }` | `{ path }`: the bare copy of the repository in the app's view cache, cloned or fetched first (see Read-only view); rejects with `ForgeError`, code `cancelled` after `forge_cancel_view` |
| `forge_cancel_view` | `{ accountId, fullName }` | – |
| `forge_checkout_pr` | `{ remoteUrl, number, remotes }` | `{ number, refspec, remote, addRemote?, fetchRefspecs, remoteBranch, branch, fallback?: { remote, addRemote?, remoteBranch } }` |

Checkout: `Fetch { remote: <base remote>, refspecs: ["+refs/pull/N/head:refs/remotes/<base>/pr/N"] }`
(GitLab `refs/merge-requests/N/head`), then `CreateBranch { name, start: "<base>/pr/N", checkout:
true }`. This needs no new remote and works when the fork was deleted. If that fetch fails, the UI
runs `fallback` (absent when the source repo is gone): `AddRemote` (when the PR comes from a fork
with no remote yet; same scheme as the base remote), `Fetch { remote }`, then `CreateBranch { start:
remoteBranch }`. `Fetch.refspecs` accepts only `[+]<src>:<dst>` with full ref names, `src` under
`refs/{pull,merge-requests,heads,remotes,tags}/`, `dst` under `refs/{remotes,heads,ratatosk}/`, no
globs (`check_fetch_refspec` in the protocol crate; both the server and the agentless engine apply
it).

UI: sidebar section "Pull Request" ("Merge Request" on GitLab) after Stash, with CI dots and a
read-only issues group; a detail view over the graph pane (markdown rendered as React text with
basic formatting, never HTML; links open after a confirm); "PR 만들기" from the section, a local
branch's menu and the toast after Push (title and body from the branch's last commit). The
example repo never uses it. The browser/test mock is `app/src/bridge/mock/forge.ts`
(`#demo=forge`, `#demo=forge-detail`, `#demo=prreview`, `#demo=accounts`; `&reviewerr` refuses approvals).

### PR review

The PR view has two tabs, 대화 (description, comments, review summaries, line threads with a link to
their file) and 바뀐 파일 (file list and one file's diff with the threads under their lines). A line is
commented from the `+` in its gutter or its right-click menu "이 줄에 댓글"; "리뷰에 추가" keeps the
comment in the app (대기 중, in memory per PR until the app quits), and "리뷰 제출" sends the pending
ones with an optional summary and 댓글만 / 승인하기 / 변경 요청하기 (a summary is required for the last).
Ctrl+Enter sends a comment box, Esc cancels it. Nothing can be written in a read-only view.

**Diff source:** the forge's patches, not a local compare. Comment positions then match the forge's own
diff, it works for forks and read-only views without a fetch, and no commit has to be present.

| | GitHub | GitLab | Gitea / Forgejo |
|---|---|---|---|
| comments | `issues/{n}/comments`, `pulls/{n}/reviews`, `pulls/{n}/comments` (threads by `in_reply_to_id`) | `merge_requests/{n}/discussions` (system notes dropped) | `issues/{n}/comments`, `pulls/{n}/reviews` + `reviews/{id}/comments` (first 40 reviews; comments on one line are one thread; pending reviews skipped) |
| files | `pulls/{n}/files` | `merge_requests/{n}/diffs`, `/changes` before 15.7 | `pulls/{n}.diff`, split by file |
| general comment | `issues/{n}/comments` | `notes` | `issues/{n}/comments` |
| line comment | `pulls/{n}/comments` `{ commit_id, path, line, side }` | `discussions` with a `text` position from the MR's `diff_refs` (refused when the head moved) | a `COMMENT` review with one comment (`new_position` / `old_position`) |
| reply | `pulls/{n}/comments/{id}/replies` | `discussions/{id}/notes` | a comment on the same line (no reply call) |
| review | one `pulls/{n}/reviews`: `APPROVE` / `REQUEST_CHANGES` / `COMMENT` + `comments` | discussions, then a note, then `approve` | one `pulls/{n}/reviews`: `APPROVED` / `REQUEST_CHANGES` / `COMMENT` + `comments` |

GitLab's REST API has no "request changes": the comments are posted and the user's approval is
withdrawn (`unapprove`), and the UI says so. GitLab posts piece by piece, so a later failure returns
`posted`/`bodyPosted` with `failed`, and only what did not go out stays pending. A refusal (own pull
request, missing scope) shows the forge's own text under 자세히.

### Repository lists (Clone dialog)

`forge_list_repos` reads one account's repositories (`app/src-tauri/src/forge/repos.rs`). It makes no
request for an unknown account id (`noAccount`) and uses the account's own token, so it goes only
to the account's origin (`Link` pages on another origin are not followed).

- GitHub: `GET /user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100`,
  up to 10 pages. GitLab: `GET /projects?membership=true&order_by=last_activity_at&per_page=100`, up
  to 10 pages (without `simple=true`: that answer has no visibility, archived or fork fields, which
  the list shows as chips). Gitea/Forgejo: `GET /user/repos?limit=50`, up to 20 pages.
- `fullName` is `owner/name` (GitLab: the full path). `private` is the server's flag (GitLab:
  visibility `private`; internal projects are not private); `fork` and `archived` likewise.
  `updatedAt` is GitHub `updated_at`, GitLab `last_activity_at`, Gitea `updated_at`. Entries whose
  path is invalid or that lack a usable ssh or https address are dropped; addresses with
  whitespace, control characters or a leading `-` are never offered.
- Sorted by update time (compared as instants, so `+09:00` and `Z` mix correctly), newest first.
  Kept in memory per account for 2 minutes; `refresh: true` reads again. Failures are not cached;
  disconnecting an account or replacing its token drops its list. A 401 is the usual `auth` error.

UI: the Clone dialog (`app/src/app/CloneDialog.tsx`, `CloneRepoList.tsx`) shows "내 저장소" above the
address field when an account is connected: an account switcher (more than one account), search over
name and description, refresh, and a list (max 260 px) with 비공개 / 포크 / 보관됨 chips and the
relative update time, archived last. Up/Down and Enter work from the search box. A row fills the
address with its ssh address, or https when the ssh/https switch beside the address label says so
(`ratatosk.cloneProto` in local storage); the folder name follows the address as before. Without an
account the dialog shows one hint line with a button to 설정 → 계정. The list works for clones onto
a server and onto this computer. Mock: `#demo=picker&repos` (two accounts), `&repoerr` (list reads fail until 다시 시도).
Pure filter/sort helpers: `app/src/core/cloneRepos.ts`.

Clone errors: `app/src/core/cloneError.ts` sorts git's output. "Clone succeeded, but checkout failed"
(or `error: invalid path`, e.g. a file named `nul` on Windows) says the repository arrived but its
files could not be written; "Permission denied", "Authentication failed" and "could not read
Username" keep the credentials hint; anything else shows only "Clone하지 못했습니다." and 자세히.

### Connect screen: 내 저장소, server filter, dismissal

- With at least one account connected, the new-connection tab shows the same list (`CloneRepoList`
  with `compact`: account switcher, search, refresh, about five rows, scrolls inside) below
  "ssh 설정의 서버" and above the example row. Without an account nothing is added. Clicking a row
  (or Enter) opens the repository read-only in this tab (see Read-only view below). Each row also
  has a Clone button, shown on the active or hovered row (Shift+Enter from the search box): it
  opens "어디에 Clone할까요?": 이 컴퓨터, each ssh config server, then servers used before that the
  config does not list. Choosing one connects like the host rows do and hands the repository over
  as `Tab.pendingClone`; the repo picker opens at that place's default folder with the Clone dialog
  filled in (`CloneDialog initialRepo`, address by the saved ssh/https switch) and clears the value,
  so the next Clone starts empty. 취소 connects nothing; cancelling the connection drops it.
- The address box filters "ssh 설정의 서버" while typing (alias, host name, user; every word,
  case-insensitive; `app/src/core/hostFilter.ts`); the count shows `matches / total`, and no match
  says "일치하는 서버가 없습니다". Up/Down move a highlight over the listed rows; Enter connects the
  highlighted row, else the typed address, else the only matching host when the text is not a valid
  address. Not filtering, at most six hosts show with a "모두 보기 (N)" / "접기" row; the choice is
  kept in local storage (`ratatosk.hostsExpanded`). Mock: `&manyhosts` adds 15 made-up hosts.
- `Modal` takes `persistent`: a click on the scrim does not close it. Only the settings dialog uses
  it; Esc and the X button still close it, and every other dialog closes on a scrim click as before.

### Read-only view (그래프로 열기)

A repository of a connected account opens in the normal repo screen without a folder and without
a work tree: graph, commit list, commit details and diffs, branches, tags, history and blame, and
the forge's PR and issue panels. Nothing writes. Backend: `app/src-tauri/src/forge/view.rs`. UI:
`Tab.view = { accountId, repo }`, `app/src/core/viewMode.ts`, `app/src/repo/ViewBar.tsx`.

- Cache: `<app local data>/view-cache/<account id>/<name>-<hash>.git`, a bare partial clone. `<name>` is
  the repository path with every segment cut to `[A-Za-z0-9._-]` and joined by `_`; `<hash>` (8 hex of
  SHA-256 of the exact `fullName`) keeps `a/b_c` and `a_b/c` apart. No separator, leading dot or
  reserved Windows name can come out, and the account id must be a plain folder name or the call fails.
- `forge_open_view` takes the repository from the account's own list (never an address from the UI) and
  checks that its https address is on the account's origin. First time: `git clone --bare
  --filter=blob:none -- <httpsUrl> <name>.git.part`, moved into place when it finishes (a cancelled or
  failed clone leaves no half folder). Afterwards: `git -C <dir> fetch --prune --no-tags origin
  +refs/heads/*:refs/heads/* +refs/tags/*:refs/tags/*`, so every branch and tag is a plain ref of the bare
  repository (no `remote.origin.fetch` is written; the refspecs are on the command line). Two tabs on the
  same repository take turns. `forge_cancel_view` kills the running git; the call then ends `cancelled`.
- Credentials: environment only. `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.<origin>/.extraheader`,
  `GIT_CONFIG_VALUE_0=Authorization: Basic <base64(user:token)>`, `GIT_TERMINAL_PROMPT=0`, plus
  `-c credential.helper=` on the command line. The header is limited to the account's origin. User name:
  GitHub `x-access-token`, GitLab `oauth2`, Gitea/Forgejo the account login (any name works there). Basic
  rather than Bearer because git over https takes a token as the password on all three, with these
  user names. The token never reaches an argument, a file, a remote address or a log; git's own output
  is scrubbed of it before it is shown. Git runs without a console window and without `GIT_DIR` and
  `GIT_WORK_TREE` from the app's environment.
- Opening: `bridge.connect(":local", mode, accountId)` starts the local server with the same `GIT_CONFIG_*`
  environment (`ConnectOptions.local_env`), because the clone leaves file contents out and git must fetch
  the blobs a diff needs (`diff-tree --numstat`, `diff`, `blob`) from the account's server. Then `openRepo`
  on the cache path. The server already reads bare repositories for every read request (graph, log, refs,
  commit detail, diff and blob of a commit, history, blame at a commit, worktrees, flow config); only the
  work tree requests (`Status`, `UndoInfo`, diffs against the work tree, `Compare` with the work tree,
  blame without a revision) answer BadRequest. The UI never sends them in a view, and `useRepo` skips them
  for any bare repository (before, a bare repository showed an error toast about the change list on open).
- Left out in a view, not just disabled: the work tree panel and commit box, staging, commit, checkout and
  branch switching (picking or double-clicking a branch goes to its newest commit instead), creating,
  deleting and renaming branches and tags, merge, rebase, cherry-pick, revert, reset, stash, push and pull
  (Fetch stays and runs the cache fetch again, also on the auto-fetch timer), undo and redo, drag and drop
  in the graph, the terminal, remotes, worktrees and Gitflow, the early conflict warning, the VS Code and
  ssh-command items, PR creation and PR checkout. Context menus keep only items marked `read`
  (`readOnlyItems`); the command palette keeps the entries `isReadOnlyAction` names.
- Marker: a bar under the toolbar with the chip "읽기 전용", the repository name, 웹에서 열기 (asks first, like
  the forge's other links) and Clone, which opens the place chooser on a new tab so the view stays. The tab
  strip shows the repository name and the badge "읽기 전용"; the sidebar footer names the repository.
- Tabs: a view is left out of session restore, recent repositories and the Launchpad (its folder is the
  app's own cache, and reopening needs the account and a fetch). Reconnecting a view tab (the offline
  banner) fetches again. Opening a repository that already has a view tab goes to that tab. 취소 while it
  is being fetched stops git; a failure shows on the connect screen with 자세히 and 다시 시도.
- Mock: the connect screen with `#repos` lists the repositories; a click opens the demo repository from
  a made-up `view-cache` folder. `&viewerr` fails the first fetch with a login error, `&viewslow` keeps it
  running for about 20 seconds. E2E: `app/e2e/view-repo.spec.ts`.

### Profile photos (설정 → 그래프 → 프로필 사진)

`끄기` (default, no requests) / `Gravatar` / `연결한 계정` / `연결한 계정, 없으면 Gravatar`
(`ratatosk.avatars` in local storage: `off`, `gravatar`, `forge`, `forgeGravatar`). UI:
`app/src/ui/avatars.ts`; backend: `app/src-tauri/src/forge/avatar.rs` (`forge_avatar`).

- Context: `useRepo` notes each graph page's authors per tab (email → one commit SHA, the oldest
  loaded); `useForge` sets the tab's remotes that `forge_detect` mapped to an account. An address
  is sent only with the remotes of the tabs it appears in; the backend checks each remote again
  with `find_account`, so an address never reaches a server the repository doesn't use.
- Lookups: GitLab `GET /avatar?email&size`; GitHub `GET /repos/{repo}/commits?sha=<sha>&per_page=1`
  (author email must match), then `?author=<email>&per_page=1`; Gitea/Forgejo
  `GET /repos/{repo}/git/commits/<sha>` (email must match), then `GET /users/search?q=<email>` <!-- release-scan-allow -->
  kept only on an exact (public) email match. Gitea has no other email lookup.
- The photo is downloaded only from the account's origin (with the token), an https subdomain of
  its host, or `avatars.githubusercontent.com` for github.com (both without the token); other
  hosts (GitLab's Gravatar fallback) count as no photo. PNG/JPEG/GIF/WebP by magic bytes, ≤ 1 MB,
  ≤ 2048 px a side; returned as a `data:` URL (CSP unchanged).
- Cache per account + email + size: memory, and `<app data>/avatar-cache/<sha256>.json` (hits
  7 days, misses 1 day, ≤ 2000 files); network errors, bad tokens and rate limits only in memory
  for 10 minutes. A rate-limited account gets no lookups until its reset (at least 60 s). At most
  4 lookups at a time in the backend; the UI starts at most 6 loads and drops queued ones for rows
  that scrolled away. Disconnecting an account deletes its cached photos.

### Launchpad (forge aggregate)

A home view over all tabs (title bar button, palette "Launchpad 열기"; a modal from App,
`app/src/launchpad`). Right: three lists across every connected account; left: the open
repositories' local state, recent repositories and workspaces.

| command | args | returns |
|---|---|---|
| `forge_launchpad` | – | `{ accounts: [{ accountId, kind, baseUrl, login, reviewRequested, mine, issues: LpItem[], truncated, error?: ForgeError }] }` |

`LpItem = { repo, number, title, author, updatedAt, webUrl?, draft, isPr, checks?, review?, labels,
remoteUrl }`; `remoteUrl` (`<baseUrl>/<repo>.git`) lets `forge_pr_detail` open an item without a
local clone. No accounts: no request at all (the UI checks `forge_accounts`, a local file, first).

- GitHub: `GET /search/issues` with `is:open is:pr archived:false review-requested:@me`, `… author:@me`
  and `is:open is:issue archived:false assignee:@me` (one page of 50; `truncated` from
  `total_count`/`incomplete_results`). GitLab: `GET /merge_requests?scope=all&reviewer_username=<login>`,
  `?scope=created_by_me`, `GET /issues?scope=assigned_to_me` (state opened; repo from
  `references.full`). Gitea/Forgejo: `GET /repos/issues/search?type=pulls&review_requested=true`,
  `&created=true`, `type=issues&assigned=true`. Lists follow `Link` pages like the other lists.
- Own PRs: the first 8 get CI and review state from the usual PR detail read.
- Errors stay per account (`error`, with whatever was read before it): one rate-limited or expired
  account never hides the others. Rate limits use the forge HTTP rules above.
- Local state comes from the open sessions (`Status` and `Refs` per repo tab, then `forge_detect`
  to match items to tabs: "탭으로"). Recent repositories open in a new tab.
- Filters 전체 / 검토 요청 / 내 PR / 이슈; refresh is manual (no polling). A PR opens in the detail
  view inside the Launchpad; issues open in the browser after a confirm.

### Workspaces

Named sets of repositories (`{ target, path }`, up to 40) in localStorage (`ratatosk.workspaces`).
"모두 열기" works like session restore: repos already open stay, the rest become tabs that reconnect
when clicked, and only the first connects now (no stack of password/OTP prompts).

Shared file (UTF-8 JSON, at most 1 MB): `{ "ratatoskWorkspace": 1, "name": "…", "repos": [{ "target":
"dev-server", "path": "~/src/app" }] }`. Nothing else is written: no secrets, hosts' keys or server
output. Import treats the file as untrusted: unknown fields are dropped; a repo is kept only when
`target` is an ssh alias or `user@host[:port]` (not starting with `-`) and `path` is absolute or
`~`-relative without `..`; a newer `ratatoskWorkspace` version is refused. The native save/open
dialogs run in Rust (`workspace_save_file { name, content } → path | null`,
`workspace_open_file → text | null`, tauri-plugin-dialog called from Rust), so the webview gets no
dialog or file-system permission.

### Early conflict warning

For the current branch, files changed since the merge base with each teammate's branch (plus
uncommitted changes) that the teammate's branch also changed. Server requests only
(`app/src/repo/useOverlap.ts`): for each candidate remote branch `R`, `Compare { from: "HEAD...R",
to: null }` (what R changed since the merge base; empty = merged or nothing new, so stop) and then
`Compare { from: "R...HEAD" }` (what we changed since that base). Candidates: every
`refs/remotes/*` branch except `<remote>/HEAD`, the current upstream and branches at HEAD; the 30
most recently updated (order of the loaded graph rows), 3 requests in flight. Results are cached per
(HEAD, branch tip), so work-tree edits only redo the intersection. Runs once after the repo opens,
after each Fetch (manual and auto) and on demand (chip popover, palette). Authors come from the
loaded rows, else a `CommitDetail` of the tip (overlapping branches only, at most 10). UI: a warning
chip before the search box ("다른 브랜치와 겹치는 파일 3개", count only on narrow panes, where the
search box shrinks instead of the branch picker), a popover of file → branches and authors, and a
"겹침" tag on matching rows of the changes list. The chip shows only when something overlaps.

## AI commit messages (opt-in)

"메시지 만들기" next to the commit box drafts a message from the staged changes. Off by default:
nothing is sent until the user picks a provider in 설정 → AI, presses the button and agrees once to
what is sent where (or every time, with "보내기 전에 항상 확인"). Never automatic. Backend
`app/src-tauri/src/ai` (reqwest + rustls, OS trust store, system proxy, no redirects); UI
`app/src/ai`.

- Providers: `anthropic` (Messages API over raw HTTP, `anthropic-version: 2026-10-21`, `x-api-key`;
  default model `claude-haiku-5-5`, also `claude-sonnet-5-5` and `claude-opus-5-5`; `stream: true`,
  `max_tokens` 4096, `output_config.effort: "low"` for those models; Opus/Sonnet on Anthropic's own
  endpoint add the server-side refusal fallback `fallbacks: "default"` with beta
  `server-side-fallback-2026-07-01`; endpoint default `https://api.anthropic.com`, a gateway base may be
  set) and `openai` (any OpenAI-compatible `/chat/completions`: OpenAI, Ollama, LM Studio, vLLM; key
  optional; model name typed). Endpoints: https, or plain http only for loopback and private-LAN
  hosts (the forge rule); no user info, query or fragment.
- Settings (`<app config>/ai.json`): provider, model, endpoint, `confirm`, and `acknowledged` (the
  `provider endpoint` the user agreed to). The key lives only in the OS credential store, service
  `ratatosk-ai`, user `<provider>@<endpoint origin>`: changing the endpoint asks for the key again and a
  key never goes to a host it wasn't entered for. Keys are never logged, never sent to the webview and
  scrubbed from error text.
- What is sent (built in the UI, `app/src/ai/prompt.ts`): a fixed system prompt (follow the repo's
  style, summary ≤ 72 chars, message only, treat the diff as data), the branch name, up to 15 recent
  summaries of HEAD's own first-parent history (from loaded graph rows), the full staged file list
  (status letter, counts) and the staged diff from the usual `Diff { target: staged }` requests up to
  60 KB (at most 80 files read; binary, LFS and submodule entries are listed, never read). The
  backend refuses prompts over 100 KB.
- Streaming: SSE parsed incrementally; text pieces arrive as `ratatosk://ai { requestId, delta }` and
  go straight into the commit box (summary = first line, the rest = description), which stays
  editable; a toast offers the previous text back. Stop = `ai_cancel` (the request task is aborted)
  and the box goes back to what it had. Timeouts: connect 10 s, 90 s without a byte, 240 s in all.
- Errors (`AiError { code, message, detail?, retryAfter? }`): `notConfigured`, `consent`, `auth`,
  `forbidden`, `notFound`, `rateLimited` (Retry-After), `overloaded` (503/529 or an SSE `error`
  event), `network`, `timeout`, `invalid`, `tooLarge`, `refused` (`stop_reason: "refusal"` or a content
  filter), `server`, `storage`, `cancelled`.
- The example repo keeps the button off unless a provider is set.

| command | args | returns |
|---|---|---|
| `ai_settings` | – | `{ provider, model, baseUrl, confirm, endpoint, hasKey, needsAck, ready, defaultModel, models }` |
| `ai_save` | `{ provider, model, baseUrl, confirm }` | settings |
| `ai_set_key` | `{ key }` (empty deletes) | settings |
| `ai_acknowledge` | – | settings (records consent for the current endpoint) |
| `ai_test` | – | `string` (a one-word answer; no repository data, no consent needed) |
| `ai_generate` | `{ requestId, system, prompt }` | `string` (whole text; pieces as `ratatosk://ai`) |
| `ai_cancel` | `{ requestId }` | – |

## UI (v1)

Look: light, white rounded panes on #ececec, Pretendard, 36px bars, 28px buttons; the left
sidebar uses the same light chrome as the rest. Colors live in `app/src/ui/tokens.css`.
The graph has named lane colour themes and its own zoom (docs/design/density.md, "Graph zoom and
themes"); both are remembered per machine.

Screens/parts:
1. Connect: host list from ssh config + free-form field; connecting state; prompt dialog.
2. Repo picker: browse server dirs (`ListDir`), repos marked; recent repos per host.
3. Main: tabs (one per open repo, shows host), sidebar (local/remote branches with
   ahead/behind, tags, stashes), toolbar (branch picker, undo/redo placeholders,
   fetch/pull/push with counts, branch/stash/pop), graph (virtualized, canvas lines,
   ref chips, author, date, sha; WIP row on top), right panel (WIP: unstaged/staged
   lists, stage/unstage per file and per hunk, discard, diff, commit + amend;
   or commit detail + file diff when a commit is selected), status bar docked under it
   (server version, watch mode, commit count, memory, "no ports").
4. Live: repo events refresh status/graph; toast "서버에서 바뀜 · <file>".
5. Search (Ctrl+K): message/author/sha → jump.
6. Bisect: the commit menu's "Bisect 시작 ›" (여기가 나쁨 / 여기가 좋음) or the palette starts it. A
   banner over the graph (`BisectBanner.tsx`, in place of the merge/rebase one) asks for the missing
   side, then shows the steps left and the commit under test with 좋음 / 나쁨 / 건너뛰기 / 끝내기, and at
   the end 처음 나쁜 커밋 with 커밋 보기. When the checkout of the next commit is blocked it names
   the files and offers 다시 시도 and Stash… instead of the verdicts. Graph rows carry chips (나쁨, 좋음, 건너뜀, 테스트 중, 처음 나쁨)
   and the graph scrolls to the commit under test without changing the selection. 끝내기 asks first
   unless the answer is already shown. Commits outside the remaining range are dimmed (see
   `candidates`). Not in a
   read-only view. Mock: `#demo=bisect`, `#demo=bisect-done`, `&clean`, `&bisectblock`. A switch in the search menu picks the 코드 scope
   (palette: 코드로 커밋 찾기): `SearchCode` with 모든 브랜치, 정규식, 대소문자 무시 and 경로. It runs on Enter or
   찾기, never while typing, shows 찾는 중 with 취소, and is cancelled when the text or an option
   changes or the menu closes. A hit jumps with `FindCommit`; one with no row (a hidden branch) shows its
   detail only. The scope and the three switches are
   remembered per machine. Not offered in a read-only view (its bare copy has no file contents, so
   every commit searched would be downloaded).

Copy: Korean, short and plain. Git verbs stay English (Fetch, Pull, Push, Stash).

### Merge options and patches (UI)

- Every "Merge" entry (branch menus, dragging a branch onto a branch) opens one dialog: 기본, 항상
  Merge 커밋, Fast-forward만, Squash. The choice is remembered per computer. A refused fast-forward
  offers "Merge 커밋 만들기".
- After a squash the change list opens with the commit box filled from `SQUASH_MSG`, and the banner
  over the graph offers 중단.
- "패치로 저장…" and "패치 복사" on a commit; "{branch}에 없는 커밋을 패치로 저장…" on another branch.
- "패치 적용…" (palette, repository menu): a picked file or pasted text, then `git am` or
  `git apply`. A diff without mail headers can only be applied to the files.
- Mock: `#demo=merge-options`, `#demo=patch-apply`; `&oldserver` shows the disabled state.

## Rename from Strata

The app was called Strata up to v0.2.0 (identifier `dev.strata.app`, server binary `strata`).
What carries over to Ratatosk, and where:

- **Settings** (app/src-tauri/src/legacy.rs, app/src/core/legacy.ts): on the first start, when
  Ratatosk's folders hold no settings and `dev.strata.app` folders exist next to them, the config
  folder (AI settings, forge accounts, window state) and the webview's local storage are copied
  (never moved); a `.migrated-from-strata` marker makes it run once. The UI then renames
  `strata.*` localStorage keys to `ratatosk.*`. Workspace files with `strataWorkspace` still open.
- **Secrets**: forge tokens and AI keys are read from the old credential store services
  (`strata-forge`, `strata-ai`) when missing under the new ones and copied over; the old entries
  stay. Removing an account removes both.
- **Install** (installer/src/legacy.rs, installer-hooks.nsh): after Ratatosk is installed, an
  old Strata install is removed with its quiet uninstaller and `HKCU\Software\Strata` goes;
  %APPDATA% data stays. When Strata's updater starts the Ratatosk setup with `/UPDATE`, it runs
  as a first install (so the Start menu entry is created) and restarts the app.
- **Server**: the first upload removes `~/.strata/bin` when it holds only old `strata`
  binaries. `strata.flow.*` gitflow settings and `<git dir>/strata-undo.json` are read when the
  new names are missing.

## Out of scope for v1

File explorer, code editing, interactive rebase,
conflict editor, blame, submodules/LFS, agentless mode.
Local repositories were out of scope at first and were added later (see "This computer").
(Added since: built-in terminal (backend; xterm.js UI pending), macOS/Linux desktop builds,
opt-in PR/MR and issue integration, agentless mode (backend; per-host setting UI pending).)

## Test environment

WSL Ubuntu 24.04 on this PC runs sshd on port 2222 with user `dev` (key auth with the
Windows `~/.ssh/id_ed25519`). Target: `dev@localhost:2222`. WSL has Rust + musl for
building the server: `scripts/build-server.sh [--arch x86_64|aarch64|all]` runs
`cargo build -p ratatosk-server --release --target <arch>-unknown-linux-musl` in WSL with
`CARGO_TARGET_DIR=/root/ratatosk-target` (aarch64 with `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld`).
WSL also has `qemu-user-static` with binfmt, so the aarch64 binary runs directly; tests:
`CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUNNER=qemu-aarch64-static cargo test -p ratatosk-server --target aarch64-unknown-linux-musl`.

The Linux desktop app builds in the same WSL (WebKitGTK 4.1 dev packages, Node 22):
`CARGO_TARGET_DIR=/root/ratatosk-target-app cargo build -p ratatosk-app` (and `--example smoke`);
bundles from a copy of the repo with its own Linux `node_modules`:
`cd app && npx tauri build --bundles deb,appimage`. The WSL `root` user has no key for
`dev@localhost:2222`, so the Linux smoke runs against the real app code with `--ssh` pointing
at a stand-in that runs the remote command locally and asks one password through
`SSH_ASKPASS`; add a key for root to test against the real sshd. Terminal smoke (Windows):
`smoke --scenario terminal --repo <dir>` opens a shell there, echoes, resizes (`stty size`)
and exits with a code.
