# QA report: Strata 0.1.0, real app against a real server

Date: 2026-11-15. Debug build (`npx tauri dev --no-watch --config src-tauri/tauri.debug.conf.json`),
driven over CDP with real mouse and keyboard events (`Input.dispatchMouseEvent` /
`Input.dispatchKeyEvent` / `Input.insertText`), against the WSL test server `dev@localhost:2222`
(git 2.43, `strata serve` 0.1.0). Every mutation was checked on the server with `git` afterwards.

Fixture repos lived under `/home/dev/qa/` (bare remotes `remotes/play.git` and `remotes/second.git`,
`play` with renames, PNG/JPEG/binary/CRLF/space/unicode/20 000-line files, tags incl. annotated,
two remotes, untracked files; `merge`, `rebase`, `cpick`, `revert`, `moddel` conflict states;
`stash`, `detached`, `shallow`, `empty`, `bare.git`, `hooks` with a failing pre-commit hook and
`commit.template`). Graph performance was checked on `/home/dev/repos/git` (82 981 commits); no
screenshots of it were saved.

Screenshots (2x) are under `target/audit/qa/` (fictional data only).

Legend: **Pass**; **Fixed** (bug found and fixed in this pass); **Fail** (open, reason given);
**N/A** (not automatable, reason given).

## Results

### Connect

| Item | Result | How it was verified |
|---|---|---|
| Alias from `~/.ssh/config` | Pass (after fix 12) | Temporary `Host strata-qa` entry (removed afterwards); clicked it, picker opened. New tabs now re-read the ssh config. |
| Free-form `user@host:port` | Pass | Typed `dev@localhost:2222` + Enter; picker listed `/home/dev`. |
| Cancel during connect | Pass | `dev@10.255.255.1` (unroutable), clicked 취소: back to the connect screen, no ssh.exe left. |
| Wrong host | Pass | `dev@no-such-host.invalid`: "서버 주소를 찾지 못했습니다. 주소를 확인하세요." with 자세히. |
| Reconnect after killing ssh | Pass | Killed the session's ssh.exe: offline banner, 다시 연결 restored the repo view and status. |
| Reconnect after killing strata on server | Pass | `pkill -f "strata serve"`: banner, 다시 연결 worked (graph 15 rows back). |
| Host-key prompt | Pass | `dev@127.0.0.1:2222` (unknown name): 처음 보는 서버 dialog with fingerprint; 연결 added the key (known_hosts restored afterwards). `hostkey-prompt.png` |
| Password prompt | Pass | Throwaway user `qa` with password auth (removed afterwards, sshd config restored): wrong password re-prompts, right one connects; upload of the server binary verified by sha256 on the server. `password-prompt.png` |
| Cancel a password prompt | Fixed (11) | Cancel used to make ssh ask again (up to 3 times); now it stops the connect. |
| Keyboard-interactive prompt | Pass | Same user with `KbdInteractiveAuthentication yes`: PAM's `(qa@localhost) Password:` relayed and answered. |
| OTP prompt | N/A | Needs an OTP PAM module on the server; prompt classification (`Verification code:`, `OTP`, `One-time password`) is covered by `askpass` unit tests. |

### Repo picker

| Item | Result | How it was verified |
|---|---|---|
| Browse | Pass | Breadcrumbs and folder clicks into `~/qa`; files dimmed, repos tagged 저장소. |
| Open-repo bar / path field | Pass | Typed a repo path into the path field + Enter, then 열기. Wrong path shows "폴더를 열지 못했습니다". |
| Scan repos | Pass | 저장소 찾기 in `~/qa`: 14 repos listed incl. bare remotes. |
| Clone with progress + cancel | Pass | `file:///home/dev/repos/git`: progress lines (`Receiving objects: 2% …`), 중단 stopped it and the partial folder was gone on the server. A small clone opened straight into the repo view. |
| Init | Pass | 새 저장소 `newrepo`: `git status` on server shows `No commits yet`; empty-state graph; first commit through the UI landed. |
| Recent repos | Pass | Clicking a recent entry on the connect screen reconnects and opens the repo. |
| Bare repo | Fail (protocol) | Opens and shows the graph, but the right pane still offers staging and a commit box. `RepoInfo` has no `bare` flag; see protocol requests. |
| Shallow / empty / detached repos | Pass | All open; detached shows 분리된 HEAD · sha in the branch picker and the graph `HEAD` chip. |

### Graph

| Item | Result | How it was verified |
|---|---|---|
| Scroll git.git fast | Pass | 60 jumps across 3.3 M px, no frame > 50 ms; rows fill ~110 ms after a jump; bottom rows (root commit) load. |
| Search + jump | Pass | Ctrl+K, "Initial revision", Enter: row selected and commit info shown. |
| Hide / solo / show all | Pass | Hide `feature` (its commits stay while `origin/feature` points at them), solo `topic` (topic + HEAD history only, 12 rows), 숨긴 브랜치 모두 보이기 back to 14 rows. |
| Select row → commit info | Pass | Message, author, SHA, parents, files with +/-. |
| Parent links | Pass | Clicking the second parent of a merge jumped to and selected `5600133`. |
| Keyboard | Pass | ↓, End (root commit), Home (작업 중 row). |

### Working changes

| Item | Result | How it was verified |
|---|---|---|
| Stage / unstage file | Pass | Hover buttons; `git status --short` matches each step. |
| Stage hunk | Pass | CRLF file hunk staged; `git diff --cached` shows `^M` kept. |
| Stage / unstage selected lines | Pass | Two `+` lines of `app.py` staged; one CRLF `+` line unstaged; server diffs exact. |
| Discard file / hunk / lines | Pass | All three confirmed and checked on the server; file with a space in its name. |
| Untracked, unicode name | Pass | `한글 파일.txt` edited from a terminal: appears live with the toast "서버에서 바뀜 · 한글 파일.txt". |
| Ignore | Pass | Context menu `untracked.txt 무시` appended to `.gitignore` on the server. |
| Rename unstage | Pass | Unstaging `R readme.md → docs/README.md` left ` D` + `??` (both sides), as git does. |
| Binary | Pass | "바이너리 파일이라 바뀐 내용을 보여 줄 수 없습니다." |
| Image diff side by side | Pass | PNG and JPEG: 이전/이후 decoded (`naturalWidth` 40 / 256). `image-diff-jpg.png` |
| Big diff overlay modes | Fixed (10) | 20 000-line file: truncation note, 크게 보기, 나란히/한 줄로, wrap, Esc. The overlay header showed the truncated part's counts (+625 −625) instead of the file's (+2000 −2000). |
| Wrap / whitespace toggle | Pass | Ignore-whitespace hides staging buttons (diff no longer maps to the index). |
| Syntax highlighting / word diff | Pass | `hljs-keyword`, `hljs-title` spans; changed token marked `wd`. |
| Modify/delete conflict diff | Fixed (6) | Said "내용은 같고 권한이나 모드만 바뀌었습니다". `fix-moddel-message.png` |

### Commit

| Item | Result | How it was verified |
|---|---|---|
| Message + description | Pass | Server `git log -1 --format=%B` matches. |
| Amend | Pass | Checkbox prefills the HEAD message; edited message amended (new sha). |
| Sign-off / co-author | Pass | `Co-authored-by:` and `Signed-off-by:` trailers present. |
| Skip hooks | Pass | Failing pre-commit: error with "hook says no" under 자세히; 훅 건너뛰기 commits. |
| Template | Pass | `commit.template` prefilled "Summary here", `#` lines dropped. |
| Undo last commit toast | Pass | 되돌리기 soft-reset HEAD~1, files stayed staged. |
| Ctrl+Enter / IME | Pass | Composing Ctrl+Enter ignored, real Ctrl+Enter committed `한글 입력`. |

### Branches

| Item | Result | How it was verified |
|---|---|---|
| Create (sidebar button) | Fixed (1) | The sidebar 새 브랜치 button crashed the repo view. Now creates and checks out `qa/new-branch`. |
| Checkout / rename / delete | Pass | Double-click with confirm; rename via menu; delete of a merged branch. |
| Force delete | Fixed (2) | Unmerged delete shows "그래도 지우기"; the delete form used to stay open behind it for a branch already gone. |
| Checkout remote branch as local | Pass | `origin/remote-only` → local tracking branch on the server. With conflicting local changes git refuses (hint fixed, 3). |
| Merge / Rebase onto (menu) | Pass | `topic` merged into `main` (2 parents); `rb` rebased onto `main` (`merge-base --is-ancestor`). |
| Push non-current branch | Fixed (4) | Was disabled ("현재 브랜치만 Push할 수 있습니다") although the protocol supports `branch`. Pushed `topic` from `main`, upstream set. |
| Delete remote branch | Fixed (4) | Was disabled ("아직 지원하지 않습니다"). Deleted `origin/other`; local shows `[origin/other: gone]`. `fix-remote-branch-menu-dark.png` |
| Set upstream | Fixed (4) | Now also for non-current branches: `other` → `[origin/other]`. |

### History operations

| Item | Result | How it was verified |
|---|---|---|
| Checkout commit / tag | Pass | `v0.1` and a commit: confirm dialog, `## HEAD (no branch)`, toolbar shows 분리된 HEAD. |
| Cherry-pick / Revert | Pass | New commits on the server with the right subjects. |
| Reset soft / mixed / hard | Pass | Each confirmed and checked; Enter on the Hard dialog focuses 취소 (safe). |

### Conflicts

| Item | Result | How it was verified |
|---|---|---|
| Banner | Pass | "Merge 중 · 충돌 파일 1개 …" with 계속/(건너뛰기)/중단. |
| Ours / theirs | Pass | Theirs on a content conflict, ours and theirs on modify/delete (file kept / deleted on the server). |
| Stage to resolve | Pass | Hand-edited file in a rebase, 해결한 것으로 스테이징, 계속. |
| Merge continue / abort | Pass | Merge commit with both parents; abort removed `MERGE_HEAD`. |
| Rebase continue / skip / abort | Pass | All three, `rebase-merge` gone afterwards. |
| Cherry-pick continue / abort | Pass | |
| Revert continue / skip | Fixed (5) | Continue after taking "ours" (nothing left to commit) said "충돌을 먼저 풀고 다시 시도하세요". Now explains and offers 건너뛰기. `fix-empty-continue.png` |

### Sync

| Item | Result | How it was verified |
|---|---|---|
| Fetch all + prune | Pass | Deleted `stale` on the remote; Fetch with prune removed `origin/stale`. |
| Pull default | Fixed (7) | Divergent branches with no `pull.rebase` set: git's "Need to specify how to reconcile" became a generic error. Now a clear hint with Merge로 Pull / Rebase로 Pull. `fix-divergent-pull-light.png`, `-dark.png` |
| Pull ff-only / merge / rebase | Pass | ff-only refused when diverged (hint added) and fast-forwarded when not; merge made a merge commit; rebase linearised. |
| Push | Pass | |
| Push rejected → force-with-lease | Fixed (8) | Rejected push offers 강제 Push…; the server's `--force-with-lease --force-if-includes` refusals (`stale info`, `remote ref updated since checkout`) now get specific hints instead of "git이 거절했습니다". |
| Push tags | Fixed (4) | New Push menu: 태그도 함께 Push (`--follow-tags`) pushed `v0.2` and `v1.0-ann`. `fix-push-menu-light.png`, `-dark.png` |
| Auto-fetch | Pass | 5분마다: `FETCH_HEAD` touched exactly 5 min after the repo opened (17:35:09 → 17:40:08). Setting turned off again afterwards. |

### Tags, remotes, stash

| Item | Result | How it was verified |
|---|---|---|
| Create lightweight / annotated | Pass | `for-each-ref`: `commit` vs `tag` object with the message. |
| Push tag / delete local / delete remote | Pass | `ls-remote --tags` before/after each. |
| Remotes add / rename / set URL / fetch one / remove | Pass | `git remote -v` after each step. |
| Stash with message, selected files | Pass | `stash show --name-only` lists only the two picked files. |
| View contents | Fixed (9) | Untracked files saved with the stash (third parent) were missing. Now listed under 새 파일 with diffs. `fix-stash-untracked-light.png`, `-dark.png` |
| Apply / pop / drop / clear | Pass | |
| Stale index | Fixed (3) | Drop after the list moved showed "충돌을 먼저 풀고…" (drop skipped the stale check). Now "Stash 목록이 바뀌었습니다. 다시 고르세요.", nothing dropped. |
| Apply/pop with conflicts | Fixed (3) | Showed "충돌을 먼저 풀고 다시 시도하세요"; now says the stash hit conflicts and, for Pop, that it was kept. |

### Other views and app

| Item | Result | How it was verified |
|---|---|---|
| File history | Pass | Same 4 commits as `git log -- a.txt`. |
| Blame | Fixed (13) | Matches `git blame`; work-tree lines showed git's "Not Committed Yet" and jumped to a zero sha. Now "커밋 전", not clickable. |
| Compare two commits / commit vs work tree | Pass | File lists and counts equal `git diff --stat`. |
| Command palette | Pass | Ctrl+P, "Fetch", Enter: `FETCH_HEAD` updated. Particle bug "topic로" fixed (14). |
| Shortcuts list | Pass | Ctrl+/ dialog. |
| Context menus, Shift+F10 | Pass | Graph row, file, branch, tag, remote, stash; Shift+F10 opens the focused item's menu; arrows move. |
| Live updates | Pass | Terminal `git add`, `commit`, `branch`, `checkout` reflected within ~1 s. |
| Theme | Pass | 밝게/어둡게/시스템 설정 switch `data-theme`. |
| Language switch keeps state | Pass | English and back: repo, selected commit and commit draft kept. |
| Profile photos | Pass | Gravatar on → requests to gravatar.com (404 for example.com → initials); off → no requests. |
| Check update (empty config) | Pass | "최신 버전입니다" (documented: no endpoints in dev builds). |
| Copy diagnostics / About | Pass | Notice shown; text has versions, ssh, sessions. |
| VS Code | Pass | Opened `play [vscode-remote]` window via Remote-SSH (closed afterwards). |
| Window controls | Pass | Maximize/restore (innerWidth 3840 ↔ 1440), minimize (`IsIconic`), close quits the app and every `strata serve`. |
| Drag region | Pass (markup) | `data-tauri-drag-region` on title bar/sidebar top, `false` on every control. Not dragged with the real mouse (would move the user's window). |
| Single instance | Pass | Second launch exits 0 and brings the running window forward (log line added). |
| Window state persistence | Pass | Resized to 2400×1500 at (300,200), closed, relaunched: same size and place. |
| Esc / IME / Ctrl+Enter | Pass | Esc closes dialogs/menus/overlay and clears the commit selection; IME composition never submits. |
| Session cleanup on page reload | Fixed (15) | A reloaded page left its sessions (and `strata serve`) running: 9 server processes after a few dev reloads. |

## Spacing

Measured with `getBoundingClientRect` (and `Range.getBoundingClientRect` for text) in the running
app at 1907×1051 CSS px; 2x crops in `target/audit/qa/spacing/` (`before-*`, `after-*`, light and dark).

| Item | Before | After | Change |
|---|---|---|---|
| Title-bar tab chip: text centering | text box 5.9 above / 7.1 below in the 28px chip (0.6px high) | 6.5 / 6.5; chip, label text, status dot and × all centred on y = 18.0, the bar's midline | One-line controls use `line-height: normal`: body's 1.4 leading split unevenly around Pretendard's ascent/descent. |
| Title-bar tab chip: clipped ring | active ring cut off top and bottom (`.tabs` was 28px tall with `overflow: hidden`) | `.tabs` spans the 36px bar; ring drawn inside the chip | `.tabs { align-self: stretch; padding: 0 1px }`, `.tab.on` inset ring |
| Tab bar alignment | — | bar 0–36 (mid 18); chips 4–32 (4 above, 4 below); "+" 4–32; settings 4–32; window buttons mid 18; sidebar header logo 8–28, title and icon buttons mid 18 | — |
| Right panel 작업 중인 변경 pill | text 5.9 / 7.1; weight 500 → 700 when active (the other tab moved on switch) | text 6.5 / 6.5; padding 10 / 10 (dot at 10, text ends 10 from the edge); one weight (600) in both states | |
| Same offset on every one-line control | `.tb`, `.btn`, `.pick`, file rows `.f`, sidebar rows, badges (0.85px high in the 18px badge) | all within ±0.5px; sweep finds none | rule covers `.tb .btn .ptab .pick .tab .search .chip .hunk-btn .mini-btn .menu-i .crumb .seg .link-btn .row-s .sh .entry .f .badge kbd` |
| Toolbar heights | branch picker 30, button groups 34, search 30 | all 34 | new `--tool-h` token |
| Search field padding | icon 11px from the left edge, Ctrl K 7px from the right | 11 / 11 | `padding: 0 10px` |
| Pane gaps (visible edges) | pane rings were drawn 1px outside each box, so visible gaps were sidebar→graph 5, graph→panel 4, right edge 5, bottom 5 | sidebar edge 256 → graph 262 = **6**; graph 1495 → panel 1501 = **6**; panel 1901 → window 1907 = **6**; bottoms 1045 → 1051 = **6**; connect and picker panes 6 left / right / bottom | Pane hairline is now an inside outline (`outline: 1px solid; outline-offset: -1px`), so box = visible edge; `--pane-shadow` keeps only the soft drop shadow. |
| Splitters | side splitter 253–259 (centred on the sidebar edge, net width 0), panel splitter 1495–1501 (exactly the gap) | unchanged: invisible until hover, never widen the gap; dragging keeps 6 | — |
| Below the tab bar | chip bottom 32 → pane top 36 = 4 | 4 (kept) | Owner rule #4 (chip centred, 4 above = 4 below in the 36px bar) and rule #3 (6px below the bar) conflict at bar 36 / chip 28; centring won. 6 would need a 40px bar (spec says 36). |
| Sidebar | flush with the window's left, top and bottom edges | unchanged | Chrome, not a pane (spec); its border is inside its box, so sidebar→graph reads 6. |

## Interaction details

`node scripts/dev/check-interaction.mjs` (CDP, against the running debug app) walks every visible
interactive element and fails on: a clickable element without `cursor: pointer`, a disabled control
with the pointer, an icon button with neither `aria-label` nor `data-tip`, a bar (title bar, toolbar,
panel tabs, sidebar header) showing the pointer, or one-line control text more than 0.5px off centre.
Before: 40 problems on the repo screen (every button, tab, sidebar row, graph row and file row showed
the arrow: `button { cursor: default }`). After: `ok` on the repo view, with a diff open, with a
context menu, commit info, settings menu, new-branch dialog, diff overlay, file history, the connect
screen and the picker.

| Item | Result |
|---|---|
| Cursor | Fixed: pointer on buttons, links, tabs, menu items, options, tree items, line-selection checkboxes, graph rows, title-bar tabs, sidebar rows, file rows, picker entries and 자세히 summaries; arrow on disabled controls (`button:disabled`, `[aria-disabled=true]`) and on bars; text cursor only in fields; splitters and the graph column handle keep `col-resize`; no global progress cursor. Tabs aren't reorderable, so no grab cursor. |
| Hover / pressed / focus / disabled | Hover tints are tokens. Fixed: `.side-link`, `.link-btn` and `.menu-i` no longer highlight while disabled; `.side-link` and `.link-btn` dim to 0.5 when disabled. Focus ring only on `:focus-visible` (global rule). |
| Tooltips | Every icon-only button has `data-tip` or `aria-label` (check passes); delay 500 ms (was 450), 60 ms when moving between tips; clamped inside the window. |
| user-select | Chrome is unselectable. Fixed: blame code lines and the overlay's path are selectable now, like the commit title and body, SHA and diff text. |
| Layout shift | Fixed: panel tabs, the 나란히/한 줄로 switch and checked menu items keep one font weight across states. The selected sidebar row still turns bold (left-aligned, moves nothing). |
| Scrollbars | One thin style (10px, inset thumb) with token colours in both themes; no double scrollbars on the screens checked. |
| Menus | ↑/↓ moves the same highlight as hover (`.cur`); disabled items dimmed and not hovered; separators full width; menus clamped inside the window (`ui/Menu.tsx`). |

## Fixes

1. `repo/Sidebar.tsx`: 새 브랜치 passed its click event as the start sha → `sha.slice` crash. Regression test `repo/Sidebar.test.tsx`.
2. `repo/RepoView.tsx` (deleteBranch): close the form when the "not fully merged" dialog takes over.
3. `core/changes.ts` `errorHint`: hints for "would be overwritten", unstaged changes, ff-only refusals; `core/commit.ts` `isStaleStash` (stale stash vs a real apply conflict), drop routed through the stale check; stash apply/pop conflict dialog. Tests in `core/core.test.ts`.
4. `protocol.ts` mirrors `push.branch` and `deleteRemoteBranch`; branch menu Push / 추적 브랜치 정하고 Push for any branch; remote branch 원격에서 지우기…; toolbar Push options menu (Push, 태그도 함께 Push, 강제 Push…); mock updated.
5. `core/commit.ts` `emptyContinue` + operation continue handler offering 건너뛰기. Test.
6. `core/changes.ts` `emptyDiffMessage` by change kind (conflict, empty new/deleted file). Test.
7. `isDivergentPull` + Pull error actions Merge로 Pull / Rebase로 Pull (also on ff-only refusal). Test.
8. Force-push refusal hints (`stale info`, `remote ref updated since checkout`). Tests.
9. `repo/CommitInfo.tsx`: stash view lists `stash^3` files (compare/diff against the empty tree).
10. `DiffOverlay` header uses the file list's whole-file counts (`counts` prop).
11. `src-tauri/src/askpass.rs` `attempt_to_cancel` + `lib.rs` `answer_prompt`: cancelling a question cancels the connect attempt. Test in `relay_answers_cancels_and_rejects_bad_token`.
12. `App.tsx`: a new tab re-reads `~/.ssh/config`.
13. `repo/SideView.tsx` BlameView: uncommitted lines say 커밋 전 and don't jump.
14. `i18n/index.ts` `finalSound`: words ending in "-ic" take 으로/을 (`topic으로`). Test.
15. `src-tauri/src/lib.rs`: `on_page_load` (main window, Started) closes every session and connect attempt left from the previous page. Verified live (log line, server process count 1 → 0).
16. Lead request: `session.rs` `map_arch` maps only `aarch64`/`arm64`; `armv8l`/`armv7l`/`i686` get the "no program for this server" message. Tests `arch_mapping`, `server_binary_picks_aarch64_when_bundled`, `bundled_resources_have_both_architectures`.
17. Spacing and interaction fixes in the two sections above (`ui/styles.css`, `ui/tokens.css` `--tool-h`, `ui/Tooltip.tsx`), with the CDP check `scripts/dev/check-interaction.mjs`.

No server or protocol files were changed.

## Open items

- **Protocol request:** `RepoInfo.bare: bool` so the UI can hide staging and the commit box for bare repos (server knows it: `need_worktree`).
- **Server binary cache:** the app reuses `~/.strata/bin/<version>/strata` when the version matches, even if the bundled binary changed (seen during this pass: the deployed binary differed from the bundle after a rebuild). Keying the directory by version + short sha, or checking the sha, would avoid stale servers in dev and patch releases.
- Small copy/UX notes, not fixed: no toast after Amend; undoing a commit doesn't put its message back in the box; the Hard Reset note says all working changes are dropped (untracked files stay); deleting a local tag always says "원격에는 남습니다"; a wrong password re-prompt doesn't say the last one was wrong; stash view parent links (index/untracked commits) aren't in the graph; during a merge the commit box isn't prefilled from `MERGE_MSG` (계속 uses it).

## Checks run

- `npm test` (13 files, 66 tests) and `npm run build`: pass.
- `cargo fmt -p strata-app --check`, `cargo clippy -p strata-app --all-targets -- -D warnings`: clean.
- `cargo test -p strata-app` (separate target dir, the debug exe was running): 35 unit + 1 bridge test pass (1 live test ignored as designed).
- `node scripts/dev/check-interaction.mjs`: ok on every screen listed above.
