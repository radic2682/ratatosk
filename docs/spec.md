# Strata — spec v0.1 (working name)

A desktop Git GUI for repositories that live on SSH servers. Windows first.
Wins on three things: fast on huge repos, live updates, a graph as nice as GitKraken's.
Selling point for locked-down company networks: one small binary on the server,
no ports, no forwarding, no node, no outbound traffic.

## Layout of this repo

```
crates/protocol   wire contract (Rust). THE source of truth for messages.
crates/server     `strata` binary; `strata serve` runs on the remote host
app/src-tauri     Tauri 2 backend: ssh.exe sessions, bootstrap, askpass, bridge
app/src           React + TypeScript UI
design/           mockups; mockup-iwae.html is the chosen look
scripts/          build helpers (server musl build runs inside WSL)
```

## Server (`strata serve`)

- Rust, static musl builds for x86_64 and aarch64 (`x86_64-unknown-linux-musl`,
  `aarch64-unknown-linux-musl`; aarch64 links with Rust's bundled musl CRT and rust-lld, no C cross
  toolchain). The app bundles both as `resources/server/<arch>/strata` and picks one from
  `uname -m`. Talks only over stdin/stdout with length-prefixed JSON frames (`crates/protocol`). Exits on stdin EOF.
- Process shows as `strata serve`. Installed at `~/.strata/bin/<version>/strata`.
- Reads (graph/log, refs, commit detail, search) with `gix`, kept in memory.
  Graph lane layout is computed on the server; the app only draws.
- Writes (stage, commit, checkout, branch, merge, fetch/pull/push, stash) call the
  server's own `git` so hooks, config and credentials behave as in a terminal.
- Status and diffs: `git status --porcelain=v2 -z` and `git diff` (fast, correct);
  re-run only when the watcher says something changed.
- Watcher: inotify (`notify` crate) on the work tree + `.git`, debounced ~150 ms,
  ignoring `.git/objects` churn and gitignored dirs where cheap. Falls back to
  polling `.git/index`/`HEAD`/refs mtimes when inotify watches run out.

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

### Interactive rebase (protocol)

- `RebasePlan { onto }` → `RebasePlan { ontoSha, headSha, branch, commits: [PlanCommit { sha, short,
  summary, author, time }] }`: the commits of `onto..HEAD`, oldest first, as `git rebase -i` lists
  them (merges and commits already in `onto` by patch left out). BadRequest when HEAD is detached
  or the range has merge commits (`--rebase-merges` is not offered; flattening merges silently is
  worse than refusing).
- `RebaseInteractive { onto, steps: [RebaseStep { sha, action: pick|reword|squash|fixup|drop,
  message? }] }` → `Done`, streaming `Progress`. Steps name every planned commit once, in the new
  order (else Conflict: reload the plan). The first non-drop step cannot be squash/fixup; reword
  needs a message; squash takes an optional one (the last given in a squash run wins; none = git's
  combined text with its comment lines stripped); other actions refuse a message.
- How: git runs with `GIT_SEQUENCE_EDITOR` / `GIT_EDITOR` set to this binary
  (`strata __rebase-todo|__rebase-editor <state dir> <file>`, both paths sh-quoted) and
  `commit.cleanup=whitespace`, so supplied messages are kept verbatim (lines starting with `#`
  included). The todo and messages live in `<git dir>/strata-rebase/`; the editor picks the message
  by the step git is committing (last line of `rebase-merge/done`). Commits that become empty
  are dropped (`--empty=drop`, git ≥ 2.26).
- Conflicts: Conflict, the rebase stays in progress. `Operation` continue/skip keep supplying the
  remaining messages (only when the state's recorded HEAD matches `rebase-merge/orig-head`); the
  state directory is removed once no rebase is in progress.

### Undo / redo (protocol)

- `UndoInfo` → `Undo { undo: UndoEntry?, redo: UndoEntry? }`, where `UndoEntry { id, label, kind,
  time, detail?, blocked? }`. `kind`: commit, amend, checkout, createBranch, deleteBranch,
  renameBranch, reset, merge, cherryPick, revert, rebase, interactiveRebase, stashDrop, createTag,
  deleteTag. `blocked` is a cheap refs/HEAD check (dirty tree is checked only by the request).
  The UI re-asks after each mutation and on `RefsChanged`.
- `Undo { id }` / `Redo { id }` → `Done`. `id` must be the top entry (else Conflict).
- Journal: per repository, in memory and in `<git dir>/strata-undo.json` (survives reconnects),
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

- Uses the system `ssh.exe` (C:\Windows\System32\OpenSSH\ssh.exe), so `~/.ssh/config`,
  ProxyJump, agents, keys all work exactly as in a terminal.
- One ssh process per connected host does everything: version check, upload when
  missing, then `exec strata serve`. Bootstrap script (sent as the remote command):

  ```sh
  V=<version>; D="$HOME/.strata/bin/$V"; B="$D/strata"
  h() { first of sha256sum | shasum -a 256 | openssl dgst -sha256 -r | busybox sha256sum
        on "$1"; H=<hex digest>, or empty when no tool exists; }
  case $(uname -m) in x86_64|amd64|x64) E=<sha256 of the bundled x86_64 binary> ;;
    aarch64|arm64) E=<sha256 of the bundled aarch64 binary> ;; *) E= ;; esac
  if [ -x "$B" ]; then h "$B"
    if [ -z "$E" ] || [ -z "$H" ] || [ "$H" = "$E" ]; then echo STRATA_READY; exec "$B" serve; fi
  fi
  echo "STRATA_NEED $(uname -s) $(uname -m)"
  IFS= read -r SIZE; IFS= read -r SUM
  T="$B.tmp.$$"; M=$(umask); umask 077
  mkdir -p "$D" || exit 90
  find "$D" -maxdepth 1 -name "strata.tmp.*" -mmin +10 -exec rm -f {} +
  head -c "$SIZE" > "$T" || { rm -f "$T"; exit 90; }
  h "$T"; if [ -z "$H" ]; then rm -f "$T"; exit 92; fi
  if [ "$H" != "$SUM" ]; then rm -f "$T"; exit 91; fi
  umask "$M"
  chmod 755 "$T" && mv -f "$T" "$B" && echo STRATA_READY && exec "$B" serve
  ```
  (Sent as one line: `sh -c '...'`, statements joined with `; `, no single quotes inside.)
  Exit codes: 90 write failed, 91 checksum mismatch, 92 no checksum tool. The binary is
  never installed unverified.
  An installed binary is reused only when its SHA-256 matches the bundled binary for the
  server's arch; a stale binary of the same version (dev or patch rebuild) is replaced.
  An admin pre-install of the release asset has the same checksum and is kept. Without a
  checksum tool or a bundled binary for the arch, the installed binary is used as is.
  Hashing the ~3 MB binary costs about 10 ms per connect.
  The app reads stdout lines until `STRATA_READY`; on `STRATA_NEED <os> <arch>` it
  writes `<size>\n<sha256hex>\n<bytes>` from its bundled binaries
  (`resources/server/<arch>/strata`). After READY, stdout carries frames.
- Prompts (host key, password, OTP, passphrase) go through `SSH_ASKPASS` with
  `SSH_ASKPASS_REQUIRE=force`: the askpass program is the app's own exe in askpass
  mode; it relays the prompt to the running app over a loopback socket guarded by a
  random token, the UI shows a dialog, the answer is printed to stdout.
- Hosts list: parse `~/.ssh/config` `Host` entries without wildcards. Also allow a
  free-form target `user@host[:port]`.

## Bridge: Tauri commands and events (app/src-tauri ⇄ app/src)

All payloads are JSON; protocol types appear exactly as serialized by `crates/protocol`.

Commands (`invoke`):

| command | args | returns |
|---|---|---|
| `list_hosts` | – | `HostEntry[]` = `{ alias, hostname?, user?, port?, proxyJump? }` |
| `connect` | `{ target: string }` (alias or user@host:port) | `{ sessionId: string, hello: ServerMsg(hello) }` |
| `disconnect` | `{ sessionId }` | – |
| `rpc` | `{ sessionId, req: Request, clientId?: string }` | `Response` (rejects with `RpcError` JSON; code `disconnected` when the session is gone) |
| `cancel` | `{ sessionId, clientId }` (or `requestId`) | – |
| `set_language` | `{ lang: "ko" | "en" | null }` | – |
| `diagnostics` | – | `string`: versions, ssh, sessions, scrubbed log tail |
| `check_update` | – | `{ available, version?, notes? }` |
| `install_update` | – | – (relaunches) |
| `answer_prompt` | `{ promptId, answer: string \| null }` (null = cancel) | – |
| `window_control` | `{ action: "minimize" \| "toggleMaximize" \| "close" }` | – |

`rpc` with a streaming request (fetch/pull/push/merge) resolves when git finishes;
progress lines arrive as events meanwhile.

Events (`listen`):

| event | payload |
|---|---|
| `strata://repo-event` | `{ sessionId, event: Event }` |
| `strata://progress` | `{ sessionId, requestId, clientId?, line }` |
| `strata://prompt` | `{ promptId, sessionTarget, kind: "password" \| "otp" \| "hostKey" \| "passphrase" \| "other", text: string, secret: boolean }` |
| `strata://prompt-closed` | `{ promptId }` |
| `strata://update-progress` | `{ downloaded, total?, done }` |
| `strata://connection` | `{ sessionId, state: "connecting" \| "uploading" \| "ready" \| "closed", detail?: string, latencyMs?: number }` |

Connect rejections and `closed` details are strings shaped `headline\n\ndetails`: the UI shows the headline and puts the rest under 자세히.

## UI (v1)

Look: `design/mockup-iwae.html` (IWAE style: light, white rounded panes on #ececec,
Pretendard, 36px bars, 28px buttons). Change from the mockup: the left sidebar uses
the same light chrome as the rest, not dark. Logo is a placeholder until a real one
arrives.

Screens/parts:
1. Connect: host list from ssh config + free-form field; connecting state; prompt dialog.
2. Repo picker: browse server dirs (`ListDir`), repos marked; recent repos per host.
3. Main: tabs (one per open repo, shows host), sidebar (local/remote branches with
   ahead/behind, tags, stashes), toolbar (branch picker, undo/redo placeholders,
   fetch/pull/push with counts, branch/stash/pop), graph (virtualized, canvas lines,
   ref chips, author, date, sha; WIP row on top), right panel (WIP: unstaged/staged
   lists, stage/unstage per file and per hunk, discard, diff, commit + amend;
   or commit detail + file diff when a commit is selected), floating status bar
   (server version, watch mode, commit count, memory, "no ports").
4. Live: repo events refresh status/graph; toast "서버에서 바뀜 · <file>".
5. Search (Ctrl+K): message/author/sha → jump.

Copy: Korean, short and plain. Git verbs stay English (Fetch, Pull, Push, Stash).

## Out of scope for v1

File explorer, code editing, PR/issue integration, terminal, interactive rebase,
conflict editor, blame, submodules/LFS, agentless mode, macOS/Linux clients.

## Test environment

WSL Ubuntu 24.04 on this PC runs sshd on port 2222 with user `dev` (key auth with the
Windows `~/.ssh/id_ed25519`). Target: `dev@localhost:2222`. WSL has Rust + musl for
building the server: `scripts/build-server.sh [--arch x86_64|aarch64|all]` runs
`cargo build -p strata-server --release --target <arch>-unknown-linux-musl` in WSL with
`CARGO_TARGET_DIR=/root/strata-target` (aarch64 with `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld`).
WSL also has `qemu-user-static` with binfmt, so the aarch64 binary runs directly; tests:
`CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUNNER=qemu-aarch64-static cargo test -p strata-server --target aarch64-unknown-linux-musl`.
