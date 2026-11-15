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

- Rust, static musl build (x86_64 first, aarch64 later). Talks only over stdin/stdout
  with length-prefixed JSON frames (`crates/protocol`). Exits on stdin EOF.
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

## Connection (app backend)

- Uses the system `ssh.exe` (C:\Windows\System32\OpenSSH\ssh.exe), so `~/.ssh/config`,
  ProxyJump, agents, keys all work exactly as in a terminal.
- One ssh process per connected host does everything: version check, upload when
  missing, then `exec strata serve`. Bootstrap script (sent as the remote command):

  ```sh
  V=<version>; D="$HOME/.strata/bin/$V"; B="$D/strata"
  if [ -x "$B" ]; then echo STRATA_READY; exec "$B" serve; fi
  echo "STRATA_NEED $(uname -s) $(uname -m)"
  IFS= read -r SIZE; IFS= read -r SUM
  M=$(umask); umask 077
  mkdir -p "$D" && head -c "$SIZE" > "$B.tmp" || exit 90
  if command -v sha256sum >/dev/null 2>&1; then H=$(sha256sum "$B.tmp")
  elif command -v shasum >/dev/null 2>&1; then H=$(shasum -a 256 "$B.tmp")
  elif command -v openssl >/dev/null 2>&1; then H=$(openssl dgst -sha256 -r "$B.tmp")
  elif command -v busybox >/dev/null 2>&1; then H=$(busybox sha256sum "$B.tmp")
  else rm -f "$B.tmp"; exit 92; fi
  if [ "${H%% *}" != "$SUM" ]; then rm -f "$B.tmp"; exit 91; fi
  umask "$M"
  chmod 755 "$B.tmp" && mv "$B.tmp" "$B" && echo STRATA_READY && exec "$B" serve
  ```
  Exit codes: 90 write failed, 91 checksum mismatch, 92 no checksum tool. The binary is
  never installed unverified.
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
building the server: `wsl -d Ubuntu-24.04 -u root -- bash -lc 'cd /mnt/c/Workspace/ssh-git-gui && CARGO_TARGET_DIR=/root/strata-target ~/.cargo/bin/cargo build -p strata-server --release --target x86_64-unknown-linux-musl'`.
