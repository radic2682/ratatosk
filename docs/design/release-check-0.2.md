# Release check: Strata 0.2.0 as users get it

Date: 2026-11-15/16. Three parts: the release build under the real release CSP, the published
NSIS installer, and a 30-minute stability run with network faults. Everything ran against the
WSL test server `dev@localhost:2222` (see docs/spec.md, Test environment).

Legend: **Pass**, **Fail** (open, with repro), **Note** (not a bug, or not reproducible).

## How it was run

- **Release build with CDP.** Built from a clean `git archive v0.2.0` (so work in progress in the
  tree was not included), with a local, untracked config `app/src-tauri/tauri.rcdp.conf.json`
  (identifier `dev.strata.app.rcdp`, `--remote-debugging-port=9333`), `npx tauri build --config
  src-tauri/tauri.rcdp.conf.json --no-bundle`, `CARGO_TARGET_DIR=target/rcdp`. The server binaries
  were copied next to the exe as `server/<arch>/strata`, the layout the installer makes. A second
  build (`tauri.rcdp-nowebgl.conf.json`, identifier `dev.strata.app.rcdp2`, port 9334) added
  `--disable-webgl --disable-webgl2` to test the terminal's DOM fallback.
- Driven over CDP with real input events (`Input.dispatchMouseEvent` / `dispatchKeyEvent` /
  `insertText`). A second CDP client logged `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`,
  `Log.entryAdded` and `Audits.issueAdded` for the whole session, and an in-page observer recorded
  `securitypolicyviolation` events, runtime `<style>` elements and any element rendered with the
  browser's default serif font (the "unstyled" check).
- Screenshots (2x) and logs: `target/rcdp-scripts/` (not committed).

## 1. Release build under the release CSP

### CSP as served

The document's `Content-Security-Policy` header (release, `tauri.localhost`):
`script-src 'self'` plus about 50 `sha256-` hashes Tauri adds, `style-src 'self' 'unsafe-inline'`
(no nonce), `connect-src ipc: http://ipc.localhost`, `default-src 'self'`, `object-src 'none'`,
`frame-src 'none'`, `form-action 'none'`, `base-uri 'self'`.

| Item | Result | Evidence |
|---|---|---|
| CSP is enforced | Pass | A probe `fetch(location.href)` from the page was blocked (`connect-src`), logged as a security error. (That probe was mine; it is the only CSP entry in the log.) |
| Runtime `<style>` injection | Note | **Allowed** in this release build: a `<style>` appended at runtime applied (`outline: 7px`). `style-src` carries no nonce, so `'unsafe-inline'` stays in force. CLAUDE.md ("release builds ignore it under the CSP nonce") and the comment in `TerminalPanel.tsx` ("xterm's DOM renderer injects `<style>` elements, which release builds' CSP nonce would block") do not match what v0.2.0 actually serves. Not a user-facing bug; the rule in CLAUDE.md is still a good one, but its reason is wrong today. |
| Console errors / exceptions / CSP violations from the app | Pass | None during the whole session (about 3 hours of driving incl. the stability run). |
| DevTools issues | Note | 34 × `FormEmptyIdAndNameAttributesForInputError` (inputs with neither `id` nor `name`: connect field, settings fields, commit box). Autofill hint only. |
| Stylesheets | Pass | `index`, `forge`, `ai` CSS are `<link>`ed in `<head>`; `Launchpad` and `TerminalPanel` CSS are lazy chunks. First open of each (after a reload) rendered styled; no element ever matched the unstyled check. |

### Screens (dark and light, 100 %)

| Screen | Result | Notes |
|---|---|---|
| First-run tour, connect screen, repo picker | Pass | Styled from the first paint. |
| Repo view (graph, sidebar, changes, status pill) | Pass | `conflict-text`, `shop`, `git.git` clones. |
| Merge editor (`conflict-text`), "둘 다" menu | Pass | Base/ours/theirs panes, result with hunk actions. Nothing written. |
| Commit context menu | Pass | |
| Dialog (새 브랜치) | Pass | Opened from the context menu and cancelled. |
| Drag ghost | Pass | Dragging the `theirs` chip shows a styled chip ghost and a drop-target row highlight. Released on a row, then Escape: no action, repo unchanged (`git status` on the server). |
| Settings: 계정, AI (off / OpenAI-compatible form, provider menu) | Pass | |
| PR section and PR detail (local Forgejo, Gitea account) | Pass | Account added with the test token, PR #1 detail (Markdown body) shown, account removed afterwards; its credential-store entry is gone. |
| Launchpad | Pass | Open repos, my PRs (2), empty review/issue lists. |
| Zoom 80 / 90 / 110 / 125 % | Pass | Layout fits. |
| Zoom 150 % | **Fail (minor)** | At the default 1440×900 window the toolbar overflows its box (`.toolbar` 402 px wide, content 554 px, `overflow: visible`): the **터미널** and **Stash 꺼내기** buttons and the search field are cut off under the right pane and cannot be clicked. Repro: 설정과 정보 → 화면 크기 150 %, open any repo. Screenshot `s10-zoom150-light.png`. |

### Built-in terminal

| Item | Result | Notes |
|---|---|---|
| WebGL renderer | Pass | Canvas renderer active (`xterm` has 2 canvases, no runtime `<style>` left after the addon loads). ANSI bold/colour/background, underline and Korean render correctly. |
| DOM fallback (WebGL disabled) | Pass | `getContext('webgl'/'webgl2')` both null; xterm falls back to the DOM renderer, its two runtime `<style>` elements apply (see the CSP note), colours and font are correct. Minor: Korean wide characters get extra spacing in the DOM renderer (`한 글`); line wrap column differs from WebGL. |
| **Theme switch while a terminal is open** | **Fail** | The terminal always shows the **previous** theme's colours. Repro: open a repo, open 터미널, 설정과 정보 → 어둡게: the terminal stays white with light-theme text; → 밝게: it turns dark; → 어둡게: white again. With the DOM fallback it is worse: after 밝게 the background turns white but the text stays `#e6e6e6`, so output is nearly invisible. Cause: `useTheme()` lives in `App` and sets `data-theme` in its own `useEffect`; React runs the child's effect first, so `TermView`'s `[theme]` effect (`TerminalPanel.tsx`, `termRef.current.options.theme = themeOf()`) reads the CSS tokens of the old theme. `Graph.tsx` already waits a frame for this. Screenshots `s13-term-webgl-dark.png`, `s14-term-after-light.png`, `s14b-term-after-dark2.png`, `s31-term-dom-light.png`. |

### Other findings in part 1

- **Unexplained exit on reload (seen once, not reproduced).** With two repo tabs, a terminal, the
  merge editor and the forge account flows done, `location.reload()` closed the app: the log shows
  `session …: closed` for the first session and nothing after it (no `page load: closed N
  session(s)` line, which every later reload printed), no Windows Application Error event and no
  WebView2 crash dump. Five later attempts (1 and 2 sessions, with terminal, merge editor,
  Launchpad, PR detail and a connected forge account) did not reproduce it. The window close is
  inside `close_all_sessions` in the `on_page_load` handler, if the log is complete. Reload is
  blocked for users in release builds (accelerators off), so the realistic trigger would be a
  WebView2 renderer restart. Worth a look at what can abort there (a panic inside a wry callback
  aborts the process silently with `strip = true`).
- **Taskkill without /F does not close the app.** `taskkill /PID <pid>` reports success but the
  window stays (frameless window). Only matters for scripts and installers that ask the app to quit.

## 2. Installer (`Strata_0.2.0_x64-setup.exe`, currentUser NSIS)

Installed with `/S /D=<scratch folder>`, launched once, uninstalled with the bundled
`uninstall.exe /S`.

| Item | Result | Notes |
|---|---|---|
| `/D=` honoured | Pass | Files went to the scratch folder: `strata-app.exe`, `uninstall.exe`, `server/{x86_64,aarch64}/strata`, `server/README.txt`. Exit code 0. |
| Registry and shortcuts | Pass | `HKCU\…\Uninstall\Strata` (DisplayVersion 0.2.0, InstallLocation = the folder), Start-menu `Strata.lnk`, **and a Desktop `Strata.lnk`** (the silent install creates a desktop shortcut). Publisher shows as lowercase `strata`. |
| Installed app starts | Pass | Window up, connected to `dev@localhost:2222`, opened `~/repos/shop`, graph and status pill (`strata serve 0.2.0`) correct. (Driven over CDP by setting `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9335` for that launch only.) |
| Update check on start | **Fail (release infra)** | The app checks for updates 1.5 s after start (documented in FAQ). In the log: `update endpoint did not respond with a successful status code`. The endpoint `https://github.com/<owner>/strata/releases/latest/download/latest.json` returns **404** from outside (private repository or no `latest.json` asset). Users on 0.2.0 will not get updates until that URL serves the file anonymously. |
| Window buttons during the first-run tour | **Fail (minor)** | While the tour card is shown, `.tour-dim` covers the title bar: minimise / maximise / close (and dragging) do nothing. `document.elementFromPoint` on the close button returns `DIV.tour-dim`. Repro: fresh profile, connect, open a repo, try to close the window while "커밋 그래프 1 / 4" is showing. |
| Close button exits cleanly | Pass | After dismissing the tour, the close button exits; no `ssh.exe`, no `strata serve` left on the server. |
| Uninstall `/S` | Pass with leftovers | Exit 0. Removed: the install folder, the Uninstall key, the Start-menu shortcut, the Desktop shortcut. **Left:** `HKCU\Software\Strata\Strata` with `(default) = <install folder>` (the NSIS install-dir key; a reinstall would default to the old folder), app data `%APPDATA%\dev.strata.app\.window-state.json` and `%LOCALAPPDATA%\dev.strata.app` (logs, EBWebView). Keeping app data on a silent uninstall is the Tauri default; the registry key looks like an oversight. I removed the leftovers I created. |

## 3. Stability: 30 minutes under load with faults

Setup: release build connected to two clones made for this test (`~/rc02/git`, a local clone of
git.git, 82 976 commits, and `~/rc02/shop`), each with its own bare remote and an "upstream"
clone, so the shared `~/repos` fixtures stayed untouched. A script on the server, every 20 s for
1800 s, appended to a tracked file and committed, appended to an untracked file (stays dirty), and
every third tick pushed a commit from the upstream clone and ran `git fetch` in the repo the app
had open. 90 ticks, 0 failed commits or fetches. A sampler recorded every minute: `strata-app`
working set and private bytes, all WebView2 processes of the profile, the app's `ssh.exe`
children, JS heap and DOM node count (CDP), and the RSS of each `strata serve` on the server.

### Memory (33 samples, 14:52–15:25 UTC)

| Metric | Start | End | Peak | Reading |
|---|---|---|---|---|
| strata-app working set (MB) | 37.1 | 36.3 | 38.1 | flat |
| strata-app private (MB) | 9.7 | 11.6 | 11.8 | +1.9 MB over 33 min, slow upward drift; needs a longer run to call |
| WebView2, 6 processes, working set (MB) | 443.6 | 409.3 | 457.4 | flat / down |
| WebView2 private (MB) | 288 | 334 | 474 | spikes at reconnects (399, 403, 474), back to ~290–335 |
| JS heap (MB) | 8.3 | 13.6 | 13.6 | sawtooth 9–12 MB, troughs drift ~9 → ~10 MB; last sample before a GC |
| DOM nodes | 1223 | 1174 | 1256 | flat |
| `strata serve` git.git RSS (MB) | 49.8 | 49.9 | 49.9 | flat (+0.1 MB over 28 min) |
| `strata serve` shop RSS (MB) | 3.4 | 3.5 | 3.5 | flat |
| app `ssh.exe` children | 2 | 2 | 2 | never more than one per tab |

No leak seen. The two slow drifts (app private bytes, JS heap troughs) are small; a 2-hour run
with a forced GC (`HeapProfiler.collectGarbage`) before each sample would settle them.

Live updates kept up the whole time: at the end both tabs showed `load commit 90`, ↑90 ↓30, and
the untracked file with +90, matching `git rev-list --left-right --count HEAD...@{u}` on the server.

### Faults

| Time (KST) | Fault | What the app did | Result |
|---|---|---|---|
| 23:56:27 | Killed the git tab's `ssh.exe` | Banner "연결이 끊겼습니다. 다시 연결하세요." within 4 s; 다시 연결 restored the view with the commits made meanwhile. The old `strata serve` exited. | Pass |
| 00:01:15 | Network black hole for the shop session only (WSL `tc` netem 100 % loss on that TCP flow, 75 s) | Still "연결됨" for ~55 s, then banner (`Timeout, server localhost not responding`, from ssh's ServerAlive 15 s × 3). 다시 연결 after the hole closed worked. | Pass |
| | | The server side of the dead session (`sshd` + `strata serve`) lived on until ~1–2 min after the hole closed, then exited. On a real network that stays down, it would live until the server's TCP keepalive (default ~2 h, `ClientAliveInterval` unset on the test server). | Note: `strata serve` has no idle timeout of its own although the app pings every 10 s; exiting after e.g. 60 s without any request would bound this. |
| 00:06:54 | `SIGSTOP` on the git tab's `strata serve` for 60 s (sleep-like stall) | Tab stayed "연결됨" with no hint for the whole minute; after `SIGCONT` live updates resumed on their own (no reconnect needed). | Pass, with a note: unanswered pings are not surfaced, so a stalled server looks healthy. |
| 00:08:51 | `kill -9` of the shop tab's `strata serve` | Banner within 5 s, 다시 연결 worked. | Pass |
| 00:26 | Closed the app with its close button | No `ssh.exe`, no WebView2 of the profile, no `strata serve` of this app left. | Pass |

Zombie check after every fault: Windows side never had more `ssh.exe` than open tabs; server side
had no leftover `strata serve` except the black-hole case above.

**Observation (not reproduced):** at the end of the run the shop tab's graph was scrolled to
`scrollTop = 1800` (top row `load commit 31`, ~20 minutes old) although nobody scrolled it, so new
commits arrived above the visible area. Two attempts to reproduce (hidden tab while commits arrive;
server kill + reconnect + commits) kept the view at the top. Screenshot `st09-final-shop.png`.

## Summary of open items

1. Terminal colours lag one theme switch behind (both renderers; unreadable text with the DOM
   renderer). Cause identified (effect order), fix in `TerminalPanel.tsx`.
2. Updater endpoint returns 404: shipped 0.2.0 installs cannot update until the release asset is
   public.
3. 150 % zoom: toolbar buttons (터미널, Stash 꺼내기, search) cut off and unclickable.
4. First-run tour blocks the window's title-bar buttons.
5. Uninstaller leaves `HKCU\Software\Strata\Strata`.
6. One unexplained app exit on page reload (not reproduced).
7. Notes: the CSP has no style nonce (CLAUDE.md and a code comment say otherwise); no server-side
   idle timeout; stalled server not surfaced; graph scroll anchoring seen once.
