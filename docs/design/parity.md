# Feature parity: GitKraken Desktop, RemoteGit, Strata

Audit date: 2026-11-15. Read-only code audit; nothing in Strata was changed.

Sources:

- GitKraken Desktop: official help center, https://help.gitkraken.com/gitkraken-desktop/ (pages: interface,
  staging, commits, branching-and-merging, pushing-and-pulling, diff, stashing, tags, interactive-rebase,
  search, undo-and-redo, hiding-and-soloing, worktrees, keyboard-shortcuts, preferences, plus the navigation
  index for submodules, LFS, hooks, gitflow, GPG signing, terminal, workspaces, profiles, integrations).
- RemoteGit: https://github.com/adammery/remotegit at v0.5.9 (README, `src/git.js`, `src/app.js`,
  `src-tauri/src/ssh.rs`). Evidence for RemoteGit cites its own files as `RG:git.js:NNN`.
- Strata: this repo. Strata "Have" means a path was found end to end: UI control → `call`/`api.run`
  (`app/src/bridge`, `app/src/repo/useRepo.ts`) → `Request` in the protocol → server handler.
  A wire request with no UI caller is "Partial".

Evidence abbreviations (Strata):

| Short | File |
|---|---|
| P | `crates/protocol/src/lib.rs` |
| S | `crates/server/src/server.rs` |
| SR | `crates/server/src/repo.rs` |
| SD | `crates/server/src/diff.rs` |
| SS | `crates/server/src/status.rs` |
| SW | `crates/server/src/watch.rs` |
| RV | `app/src/repo/RepoView.tsx` |
| CP | `app/src/repo/ChangesPanel.tsx` |
| G | `app/src/repo/Graph.tsx` |
| TB | `app/src/repo/Toolbar.tsx` |
| SB | `app/src/repo/Sidebar.tsx` |
| DV | `app/src/repo/DiffView.tsx` |
| CI | `app/src/repo/CommitInfo.tsx` |
| UR | `app/src/repo/useRepo.ts` |
| A | `app/src/App.tsx` |
| H | `app/src-tauri/src/hosts.rs` |
| SE | `app/src-tauri/src/session.rs` |

Spec out-of-scope list (docs/spec.md, "Out of scope for v1"): file explorer, code editing, PR/issue
integration, terminal, interactive rebase, conflict editor, blame, submodules/LFS, agentless mode,
macOS/Linux clients.

Status values: Have / Partial / Missing / Out of scope (spec). The RemoteGit column uses Yes / Partial / No.

## Parity table

### Commit graph

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Graph with lanes and merge lines | Yes | No (linear `git log HEAD` list, `RG:git.js:367`) | Have | P:356 GraphRow/Segment; server `graph.rs`; G:141-243 canvas | Lanes computed on server; app draws. Strata's main advantage over RemoteGit. |
| All refs in graph (not only HEAD) | Yes | No (HEAD only) | Have | SR graph snapshot; P:371 `refs` on rows | |
| Ref chips (branch/remote/tag/HEAD) | Yes | Partial (tags + unpushed badge) | Have | P:385 RefLabel; `app/src/core/graph.ts` chipsOf; G:373 icons | Local+remote at same commit fold into one chip. |
| WIP row on top | Yes | No | Have | G:296-300; RV:208 wipLabel | |
| Stash nodes in graph | Yes | No | Missing | none | Stashes only in sidebar. |
| Avatars | Gravatar images or initials | GitHub avatar images (`RG:app.js:64`) | Partial | G:440 colored initials circle | No image avatars; fetching images would add outbound traffic (spec selling point). |
| Lazy loading / paging of huge history | Yes (initial 2000, lazy load) | Paged list | Have | P:128 Log{offset,limit}; UR:95 | |
| Commit search (message/author/sha) | Yes (Ctrl+F, highlights) | Yes (+tag) | Have | TB:214 SearchBox → RV:199 `search` → P:137 → SR:385 | Matches summary, author, email, sha prefix. No tag/file/date search. |
| Filter graph to search hits | No (highlight) | Filter list | Missing | none | Strata jumps between hits only. |
| Jump to commit (by sha / parent link) | Yes | — | Have | CI:134 parent links → RV:146 → P:133 FindCommit | |
| Jump to HEAD control | Implicit (select first/HEAD) | — | Partial | SB:91 clicking HEAD branch selects its sha; G:268 Home key = top row | No dedicated "go to HEAD" button/shortcut. |
| Keyboard navigation in graph | Yes (J/K, arrows, Ctrl+Home/End) | Arrows | Have | G:263-293 arrows, PageUp/Down, Home/End | No J/K. |
| Hide branches/tags/remotes | Yes | No | Missing | none | Needs server-side graph filtering (lanes are computed on server). |
| Solo branches | Yes | No | Missing | none | Same as hide. |
| Pin branch to left | Yes | No | Missing | none | |
| Column show/hide/reorder | Yes (Author, Date, Sha; per repo) | No | Partial | `app/src/core/graph.ts` columnsFor (auto by width); G:335 graph column resize persisted | Columns appear/disappear by pane width only; no user toggle or reorder. |
| Branch hover highlight / ghost branch | Yes | No | Missing | none | |
| Graph zoom (80-300%) | Yes | No | Missing | none | |

### Working changes

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Unstaged / staged lists | Yes | Checkbox list | Have | CP:150-190; P:144 Status; SS | |
| Stage / unstage file | Yes | Yes | Have | CP:92-93, CP:165 dblclick, CP:172-182 → P:149/152 → S:330/340 | |
| Stage all / unstage all | Yes | Yes | Have | CP:250-266 → same requests | |
| Stage / unstage hunk | Yes | Yes | Have | DV hunkAction, CP:98 → P:156 StageHunk → S:362 → SD:363 | |
| Stage / unstage individual lines | Yes | Yes (gutter select, `RG:git.js:294`) | Missing | none | `hunk_patch` (SD:188) only builds whole-hunk patches. |
| Discard file | Yes | Yes | Have | CP:177 → confirm CP:334 → P:162 → S:370 | Deletes untracked files too (git clean on given paths). |
| Discard all | Yes | Yes (`Ctrl+Shift+Backspace`) | Missing | none | Only per-file discard in UI. |
| Discard hunk / line | Yes (hunk) | Yes (line, block; `RG:git.js:1028`) | Missing | none | |
| Untracked files shown, line counts | Yes | Yes | Have | SS:167-221 `--untracked-files=all` | |
| Add to .gitignore (name/ext/dir) | Yes | Yes (`RG:git.js:1067`) | Missing | none | |
| Ignore and stop tracking | Yes | No | Missing | none | |
| File filter in changes list | Yes | Yes (+status filters) | Missing | none | |
| Copy file path | Yes | Yes | Missing | none | |
| Restore file from a commit | Yes | No | Missing | none | |
| Live refresh of changes from server edits | Polling/FS | Polling every 4 s while focused | Have | SW (inotify, poll fallback); P:512 events; UR:188 toast "서버에서 바뀜" | Push-based; better than RemoteGit. |

### Stash

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Stash all (incl. untracked) | Yes | Yes (one per branch, GH Desktop style) | Have | TB:198 → RV:264 → P:196 → S:542 | Always `--include-untracked`; no option to exclude. |
| Stash with message | Yes | No | Partial | P:197 `message` exists; RV:264 always sends `null` | Wire only. |
| Partial stash (selected files) | Yes | No | Missing | none | `git stash push -- <paths>` not exposed. |
| Apply / pop / drop | Yes | Restore / discard | Have | SB:187-193 → RV:222-224, RV:388 → P:200/203/206 → S:557-559 | Drop has a confirm dialog. |
| Pop latest from toolbar | Yes | — | Have | TB:199 → RV:265 | |
| View stash contents / diff | Yes | Yes (`RG:git.js:197,214`) | Missing | none | Stash rows are not selectable. |
| Edit stash message | Yes | No | Missing | none | |
| Stash on branch switch prompt | No | Yes (leave or bring changes) | Missing | none | Strata's checkout dialog notes changes follow along (RV:371). |

### Commit

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Commit with summary + description | Yes | Yes | Have | CP:289-301, CP:116-117 → P:165 → S:395 | Message sent via stdin (`-F -`). |
| Ctrl+Enter to commit | Yes | Yes | Have | CP:142 | |
| Amend (incl. message prefill) | Yes | Yes | Have | CP:309 checkbox; CP:128-130 loads HEAD message; S:398 `--amend` | |
| Edit last commit message only | Yes | Via amend | Have | amend with nothing staged allowed (CP:102) | |
| Commit templates | Yes (global + repo) | No | Missing | none | Could read `commit.template` on server. |
| Co-authors | Yes | Yes (`RG:git.js:664`) | Missing | none | Can be typed in description by hand. |
| Sign-off trailer | Not documented | Yes (`RG:git.js:637`) | Missing | none | |
| Skip hooks (`--no-verify`) | Yes | Yes | Missing | none | Hooks do run (server uses real `git`). |
| Allow empty commit | No | Yes | Missing | none | |
| GPG / SSH commit signing | Yes (prefs UI) | No (passphrase keys unsupported) | Partial | S:395 runs server `git commit`, so `commit.gpgsign` in server config applies | No UI; passphrase prompts for a server-side gpg agent are not relayed. |
| Commit and push in one step | Yes | No | Missing | none | |
| Stage all and commit (Ctrl+Shift+Enter) | Yes | — | Missing | none | |
| AI commit message | Yes (GitKraken AI) | Yes (Claude/Codex on server) | Missing | none | Not a parity priority. |

### Branches

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Create branch (at HEAD or selected commit, optional checkout) | Yes | Yes | Have | TB:197, SB:121 → RV:395 BranchDialog → P:172 → S:450 | |
| Checkout local branch | Yes | Yes | Have | SB:92 dblclick, SB:102, TB:139 → RV:374 confirm → P:169 → S:415 | |
| Checkout remote branch as tracking branch | Yes | Yes | Have | SB:102 / TB:156 → S:419-440 `checkout -b --track` | |
| Checkout tag / commit (detached HEAD) | Yes | Yes (commit) | Partial | S:441-444 handles it | No UI control: tag rows only jump (SB:170), no "checkout commit". |
| Branch picker with filter | Yes (left panel filter) | Yes | Have | TB:83-160 | |
| Rename branch | Yes | Yes | Partial | P:181 → S:479 | No UI caller (`renameBranch` only in `app/src/protocol.ts:77`). |
| Delete local branch | Yes | Yes (unmerged warning) | Partial | P:177 → S:471 (`-d`/`-D`) | No UI caller. |
| Delete remote branch | Yes | Yes (`RG:git.js:545`) | Missing | none | |
| Ahead/behind per branch | Yes | Yes | Have | P:319-320; SB:42-46 | |
| Set / change upstream for existing branch | Yes | Publish only | Partial | Push sets `-u` when no upstream (RV:188 → S:517-538) | No explicit set/unset upstream. |
| Merge branch into current | Yes (drag or menu) | Yes (merge or squash) | Partial | P:185 → S:485 streaming | No UI caller. UR:26 already treats `merge` as streaming. |
| Squash merge | Yes (pref) | Yes | Missing | none | |
| Drag-and-drop merge/rebase/push | Yes | No | Missing | none | |
| Fast-forward a branch without checkout | Yes | No | Missing | none | |
| Multi-select delete | Yes | No | Missing | none | |
| Recent / default branch grouping | No | Yes | Missing | none | |

### Merge, rebase, history rewriting

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Rebase branch onto another | Yes | No | Missing | none | |
| Interactive rebase (pick/reword/squash/drop/reorder) | Yes | No | Out of scope (spec) | none | |
| Squash commits | Yes | No | Out of scope (spec) | none | Falls under interactive rebase. |
| Cherry-pick | Yes (multi) | Yes (`RG:git.js:617`) | Missing | none | `Status.operation` already reports `cherry-pick` (P:455). |
| Revert commit | Yes | Yes (`RG:git.js:607`) | Missing | none | |
| Reset soft / mixed / hard | Yes | Mixed only (`RG:git.js:603`) | Missing | none | |
| Undo last (unpushed) commit | Yes | Yes (`RG:git.js:1012`) | Missing | none | |
| Merge/rebase in progress banner | Yes | Yes | Have | CP:218-224 (P:455 `operation`) | Shows count of conflicted files. |
| Mark conflict resolved | Yes | Yes | Have | CP:180 "해결한 것으로 스테이징" → Stage | |
| Take ours / theirs per file | Yes | Yes (`RG:git.js:1121`) | Missing | none | |
| Abort merge / rebase / cherry-pick | Yes | Yes (`RG:git.js:1132`) | Missing | none | User must use a terminal today. |
| Continue rebase / cherry-pick | Yes | Partial | Missing | none | Commit works for merge only. |
| Built-in conflict editor | Yes (paid) | No | Out of scope (spec) | none | |
| External merge tool | Yes | No | Missing | none | Hard for remote files; low priority. |
| AI conflict resolution | Yes | Yes | Missing | none | Not a parity priority. |

### Remotes

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Remote list with remote branches | Yes | Yes | Have | P:327 Remote; SB:150-160 | |
| Add / remove / edit remote | Yes | No | Missing | none | |
| Fetch all | Yes | Yes | Have | TB:171 → RV:186 → P:188 → S:496 `--all` | |
| Fetch one remote | Yes | — | Partial | P:189 `remote` param; S:500 | UI always sends `null`. |
| Prune on fetch / auto-prune | Yes | No | Missing | none | |
| Auto-fetch interval | Yes (default 1 min) | No | Missing | none | |
| Pull (default strategy) | Yes | Yes | Have | TB:176-181 → RV:187 → P:191 → S:509 | Uses server's `pull.rebase`/`pull.ff` config. |
| Pull options: ff-only / merge / rebase | Yes (dropdown + default) | No | Missing | none | P:191 `Pull` takes no options. |
| Push with progress and cancel | Yes | Yes | Have | TB:186-192 → RV:188 → P:192 → S:517; cancel via UR:280 | |
| Publish branch (push -u) | Yes | Yes | Have | RV:188 `setUpstream: !status.upstream`; S:528-537 picks remote | |
| Force push with lease | Yes (offered on reject) | No | Partial | P:193 `force`; S:521 uses `--force-with-lease` | UI always sends `force: false`. |
| Push tags | Yes | No | Missing | none | |
| Streaming progress lines | Yes | No | Have | P:62 Progress; UR:26 | |

### Tags

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| List tags, jump to tagged commit | Yes | Yes | Have | P:335 Tag; SB:170-176 | |
| Create lightweight tag | Yes | Yes (`RG:git.js:613`) | Missing | none | |
| Create annotated tag / show annotation | Yes | No | Missing | none | |
| Delete local / remote tag | Yes | No | Missing | none | |
| Push tag | Yes | No | Missing | none | |

### History, diff, compare

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Commit detail (message, author, committer, parents, files, +/-) | Yes | Yes | Have | CI:42 → P:141 → S:217; CI:84-173 | Copy SHA (CI:66). |
| Commit file diff | Yes | Yes | Have | CI:60 → P:223 Diff Commit | First-parent diff only. |
| Inline and split view | Yes (hunk/inline/split) | Unified / split | Have | DV:71-139; `app/src/core/diff.ts` splitRows | Mode persisted. |
| Full-file context view | Yes (inline = full file) | No | Missing | none | Only hunks are shown. |
| Word wrap toggle | Yes | — | Have | DV:32-53, DV:124 | |
| Syntax highlighting | Yes | Yes (highlight.js) | Missing | none | No highlighter in `app/package.json`. |
| Word-level (intra-line) diff | Yes | No | Missing | none | |
| Ignore whitespace toggle | Not documented | Yes (`RG:git.js:229` `-w`) | Missing | none | |
| Image diff | Yes | Yes (side by side, `RG:git.js:1251`) | Missing | none | Binary shown as message (DV:163). |
| Prev/next change navigation | Yes | — | Missing | none | |
| Rename detection | Yes | Yes | Have | SD:236, SD:306 `-M`; P:424 `old_path` | |
| Large diff truncation | — | Yes | Have | P:465 `truncated`; DV:190 | |
| Compare two commits | Yes (Shift+click) | No | Missing | none | DiffTarget has no range variant (P:217). |
| Compare commit vs working tree | Yes | No | Missing | none | |
| Compare branches | Indirect | No | Missing | none | |
| File history | Yes | No | Missing | none | |
| Blame | Yes | No | Out of scope (spec) | none | |
| External diff tool | Yes | No | Missing | none | Low value for remote files. |

### Repositories, connection, servers

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Repos on SSH servers | Via WSL/remote not native | Yes (needs git+sh on server) | Have | SE (ssh.exe + uploaded `strata serve`) | Strata uploads a verified binary; RemoteGit needs nothing extra. |
| Uses system ssh, `~/.ssh/config`, ProxyJump, agent | n/a | Yes | Have | H:33-48 incl. `Include`; SE:27 | |
| Host list from ssh config + free-form target | n/a | Server list in app | Have | H:34, H:302 parse_target | |
| Password / OTP / passphrase / host-key prompts | n/a | No (keys only) | Have | `app/src-tauri/src/askpass.rs`:126-148, 313 | |
| Pick SSH key file in app | n/a | Yes (`ssh.rs:67` `-i`) | Missing | none | Strata relies on ssh config/agent. |
| Agent forwarding toggle | n/a | Yes (`ssh.rs:71` `-A`) | Missing | none | Works via `ForwardAgent` in ssh config. |
| Connection health: keepalive, latency, reconnect | n/a | Persistent connection | Have | SE:27 ServerAliveInterval; UR:239 ping 15 s; A:265 reconnect | |
| Test connection / server diagnostics | n/a | Yes (checks git, gh, AI tools; installs git) | Partial | `app/src-tauri/src/diagnostics.rs` (local diagnostics copy) | No server-side tool check. |
| Browse server folders to open repo | Local browser | Yes (scan + browser) | Have | `app/src/app/RepoPicker.tsx`:43-106 → P:116 ListDir; repos marked (P:282) | |
| Scan server for repos | No | Yes (`RG:git.js:54`) | Missing | none | |
| Recent repos (per host, on connect screen) | Yes | Yes | Have | RepoPicker.tsx:34; ConnectScreen.tsx:32 | |
| Repo list shows dirty / ahead / behind | Workspaces | Yes (`RG:git.js:884`) | Missing | none | |
| Repo alias | Yes (tab alias) | Yes | Missing | none | |
| Clone repo | Yes | Yes (onto server) | Missing | none | |
| Init / create new repo | Yes | Yes (README, .gitignore, license) | Missing | none | |
| Local (this computer) repos | Yes | Yes | Have | `app/src-tauri/src/local.rs`, `session.rs` `connect_local`; "이 컴퓨터" on the connect screen | The app exe runs `serve` itself (`:local` target); no ssh. See spec, "This computer". |
| Open in VS Code (Remote-SSH) | Open in editor | Yes (`RG:app.js:628-630`) | Missing | none | `vscode://vscode-remote/ssh-remote+<host><path>`. |
| Copy ssh command / open terminal in repo | Terminal (Alt+T) | Copy SSH command (`RG:app.js:633`) | Missing | none | In-app terminal is out of scope; copy-command is not. |
| Worktrees (list/create/open/remove/lock) | Yes | List + add (`RG:git.js:1080-1100`) | Missing | none | Opening a worktree path likely works via OpenRepo; untested. |
| Submodules | Yes | No | Out of scope (spec) | none | |
| Git LFS | Yes | No | Out of scope (spec) | none | |
| Git hooks run on commit/push | Yes (+ prefs) | Yes | Have | S:395 etc. run server `git` | No hook settings UI. |
| Gitflow | Yes | No | Missing | none | Low priority. |
| Activity / command log | Yes | No | Partial | diagnostics log tail (`diagnostics.rs`) | No per-repo git command log in UI. |

### App shell

| Feature | GitKraken | RemoteGit | Strata status | Evidence | Notes |
|---|---|---|---|---|---|
| Tabs, multiple repos open | Yes | Single repo + switcher | Have | A:183-193 Ctrl+T/W/Tab; `app/src/app/tabs.ts` | Each tab has its own session/host. |
| Ctrl+1..9 tab switch, drag reorder | Yes | No | Missing | none | |
| Remember tabs across restarts | Yes | — | Missing | none | |
| Command palette | Yes (Ctrl+P) | No | Missing | none | A:179 currently blocks Ctrl+P. |
| Keyboard shortcut list (Ctrl+/) | Yes | Yes | Missing | none | |
| Fuzzy file finder / file history search | Yes (Ctrl+Shift+H) | No | Missing | none | |
| Context menus (graph rows, branches, files, tags, stashes) | Yes | Yes | Missing | none | No `onContextMenu` anywhere in `app/src`. Blocks most rows above. |
| Undo / redo of git actions | Yes | Undo commit | Missing | none | Spec lists toolbar placeholders; none rendered in TB. |
| Resizable panes | Yes | Yes | Have | RV:231, RV:313 Splitter (persisted) | |
| Toasts / error dialog with details | Yes | Yes | Have | UR:62-79; RV:399 ErrorDialog | |
| Cancel long operations | — | — | Have | UR:280 → bridge cancel → P:34 Cancel | |
| Themes light/dark/system | Yes (+ custom) | Light/dark/system | Have | `app/src/ui/theme.ts`:17-24; `app/src/app/AppMenu.tsx`:86-89 | |
| Language (ko/en) | No | No | Have | AppMenu.tsx:90-95; `app/src-tauri/src/i18n.rs` | |
| Fonts / editor font size | Yes | No | Missing | none | |
| Date format / locale preference | Yes | — | Partial | `app/src/core/time.ts` relTime/absTime (fixed format) | No preference. |
| Zoom | Yes | No | Missing | none | |
| Profiles (identities) | Yes | No | Missing | none | Server's `user.name`/`email` apply. |
| Workspaces | Yes | No | Missing | none | |
| Auto-update | Yes | Yes (signed) | Have | `app/src-tauri/src/update.rs`; AppMenu.tsx:69 | |
| Menu bar / tray mini window | No | Yes | Missing | none | |
| Status bar (server version, watch mode, commits) | Partial | No | Have | RV:304 StatusBar | |
| Pull requests / issues / CI status | Yes | Yes (via `gh` on server) | Out of scope (spec) | none | |
| Jira / Trello | Yes | No | Out of scope (spec) | none | |
| In-app terminal | Yes | No | Out of scope (spec) | none | |
| Edit files in app | Yes | No | Out of scope (spec) | none | |

## Where RemoteGit is ahead of Strata

Checked against RemoteGit source, not only its README.

- Line-level staging (gutter selection) and line/block discard (`RG:git.js:294`, `RG:git.js:1028`).
- Syntax highlighting in diffs (bundled highlight.js), whitespace-insensitive diff (`-w`), side-by-side
  image diff with sizes.
- Commit options: co-authors, sign-off, skip hooks, allow empty (`RG:git.js:628-660`).
- Undo last commit, reset to commit (mixed), revert, cherry-pick, checkout commit, create tag at commit,
  create branch at commit, all from a commit context menu (`RG:git.js:603-617`, `RG:git.js:1012`).
- Branch rename and delete (local and remote, unmerged warning) wired to UI; merge with squash option.
- Conflict helpers: use mine / use theirs, mark resolved, abort operation, merge committed with git's
  prepared message (`RG:git.js:1121-1138`).
- Stash contents and per-file stash diff; stash-or-bring prompt on branch switch.
- Ignore file (adds to `.gitignore`), copy path, file list filters.
- Repo management: scan server for repos, repo list with dirty/ahead/behind markers, alias, worktree list
  and add, clone onto server, create new repo with README/.gitignore/license.
- Workflow shortcuts: Open in VS Code via Remote-SSH, copy an `ssh -t` command that lands in the repo,
  shortcut list (`⌘/`).
- Connection: choose key file, agent forwarding toggle, "Test connection" that checks and can install git
  on the server.
- Extras outside Strata's v1 scope or priority: GitHub PRs and CI status via `gh`, AI commit messages and
  AI conflict resolution, local repos, tray/menu bar window.

## Where Strata is ahead of RemoteGit

- A real commit graph: lanes and merge lines for all refs, computed on the server, with ref chips and a WIP
  row. RemoteGit shows a linear `git log HEAD` list (`RG:git.js:367-371`), which matches the owner's
  "weak graph" impression.
- Speed on large repos: server keeps the graph in memory (gix) and pages rows (P:128); search runs on the
  server over all rows (SR:385). RemoteGit runs `git log` per page over SSH.
- Live updates pushed from an inotify watcher with poll fallback (SW; P:512-517), with a "changed on
  server" toast. RemoteGit polls `git status` every 4 s and only while focused.
- Interactive SSH auth: password, OTP, passphrase and host-key prompts relayed through askpass. RemoteGit
  is key-only.
- Multiple repos and hosts open at once in tabs, one SSH session per tab.
- Streaming progress lines for fetch/pull/push/merge, with cancel.
- `--force-with-lease` and merge already on the wire (needs UI).
- Korean/English UI.

## Recommended for v1

Ranked by what a GitKraken user on a remote-SSH workflow would miss first. Size: S = under a day,
M = a few days, L = a week or more. Layers: P = protocol, Srv = server, Tauri = app backend, UI = React.

| Rank | Item | Current | Size | Layers | Notes |
|---|---|---|---|---|---|
| 1 | Context menus on graph rows, branches, tags, stashes, files | Missing | M | UI | Prerequisite for most items below; GitKraken and RemoteGit both rely on them. |
| 2 | Wire existing requests to UI: rename branch, delete branch (with unmerged warning, force retry), merge into current | Partial | S | UI | Protocol and server already done (P:177-187, S:471-494). |
| 3 | Force push with lease when a push is rejected | Partial | S | UI | P:193 exists; offer it from the push error dialog. |
| 4 | Conflict basics: abort merge/rebase/cherry-pick, take ours/theirs, continue | Missing | M | P, Srv, UI | Today a failed pull leaves the user needing a terminal. |
| 5 | Cherry-pick, revert, reset (soft/mixed/hard), checkout commit/tag | Missing / Partial | M | P, Srv, UI | Checkout of tag/commit already works on the server (S:441). |
| 6 | Undo last unpushed commit | Missing | S | P, Srv, UI | `reset --soft HEAD~1` with guard on upstream. Full undo/redo stack is L. |
| 7 | Pull options (ff-only / merge / rebase) and fetch prune | Missing | S | P, Srv, UI | Add options to `Pull` and `Fetch`. |
| 8 | Tags: create lightweight/annotated, delete local/remote, push | Missing | M | P, Srv, UI | |
| 9 | Syntax highlighting and intra-line word diff | Missing | M | UI | Pure frontend; watch bundle size and CSP (no runtime `<style>`). |
| 10 | Line-level stage/unstage and hunk/line discard | Missing | M | P, Srv, UI | Generalize `hunk_patch` (SD:188) to a line selection; add reverse-apply to work tree for discard. |
| 11 | Stash improvements: message, view stash diff, partial stash (selected files), discard all | Partial / Missing | S-M | P, Srv, UI | Message already on wire; stash diff can reuse `DiffTarget::Commit` against `stash@{n}`. |
| 12 | Commit options: co-authors, sign-off, skip hooks, server `commit.template` prefill | Missing | S | P, Srv, UI | |
| 13 | Open in VS Code (Remote-SSH) and copy ssh command for the repo | Missing | S | Tauri, UI | Matches RemoteGit; does not conflict with "no terminal" non-goal. |
| 14 | Compare: two commits, commit vs working tree, file history | Missing | M-L | P, Srv, UI | Needs a range `DiffTarget` and a file-log request. |
| 15 | Ignore whitespace toggle and image diff | Missing | S / M | P, Srv, UI | Whitespace: flag on `Diff`. Images: send blob bytes (size-capped) for before/after. |
| 16 | Remote management: add/remove/edit remote, set/unset upstream, delete remote branch | Missing | M | P, Srv, UI | |
| 17 | Command palette and shortcut list (Ctrl+P, Ctrl+/) | Missing | M | UI | Ctrl+P is currently swallowed (A:179). |
| 18 | Clone and init on server | Missing | M | P, Srv, UI | Clone needs streaming progress (already available) and credential prompts on the server side. |
| 19 | Repo list status (dirty/ahead/behind) and scan for repos | Missing | M | P, Srv, UI | |
| 20 | Hide / solo branches, column toggles | Missing / Partial | L | P, Srv, UI | Hide/solo means recomputing lanes on the server for a ref subset. |
| 21 | Worktrees list/add/open | Missing | M | P, Srv, UI | |
| 22 | Auto-fetch interval | Missing | S | UI | Cheap given the existing Fetch request; make it opt-in for locked-down networks. |

Not recommended for v1 (spec non-goals or low value for this product): interactive rebase, blame, conflict
editor, submodules, LFS, terminal, PR/issue integrations, AI features, profiles, workspaces, gitflow,
external diff/merge tools.
