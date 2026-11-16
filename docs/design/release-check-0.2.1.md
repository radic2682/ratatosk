# Release check: Ratatosk 0.2.1 under the release CSP

Date: 2026-11-16. Checks the fixes made after the 0.2.0 release check
([release-check-0.2.md](release-check-0.2.md)) and the rename to Ratatosk, in a release build
under the real release CSP. Everything ran against the WSL test server `dev@localhost:2222`
(see docs/spec.md, Test environment). The installer and the long stability run were not repeated.

Legend: **Pass**, **Fail** (open, with repro), **Fixed** (found here, fixed in the tree and
rechecked), **Note** (not a bug, or not reproducible).

## How it was run

- **Release build with CDP.** Built from the working tree at the rename commits, with a local,
  untracked config `app/src-tauri/tauri.rcdp.conf.json` (identifier `dev.ratatosk.app.rcdp`,
  `--remote-debugging-port=9333`): `npx tauri build --config src-tauri/tauri.rcdp.conf.json
  --no-bundle` from `app/`, with `CARGO_TARGET_DIR` set to `target/rcdp`. The exe was copied into
  its own folder with the server binaries next to it as `server/<arch>/ratatosk`, the layout the
  installer makes. A second build (`tauri.rcdp-nowebgl.conf.json`, identifier
  `dev.ratatosk.app.rcdp2`, port 9334) added `--disable-webgl --disable-webgl2` for the terminal's
  DOM fallback. Both configs are excluded from git (`.git/info/exclude`).
- **Profiles.** The 9333 profile was fresh, with the Strata carry-over marker created up front so
  the first-run tour and an empty storage could be checked. The 9334 profile was left without the
  marker, so its first start ran the real carry-over from an existing Strata 0.2 profile.
- Driven over CDP with real input events (`Input.dispatchMouseEvent` / `dispatchKeyEvent` /
  `insertText`). A second CDP client logged `Runtime.consoleAPICalled`,
  `Runtime.exceptionThrown`, `Log.entryAdded`, `Audits.issueAdded`, page navigations and renderer
  crashes for the whole session, and installed an observer on every document
  (`Page.addScriptToEvaluateOnNewDocument`, so it survived reloads) that recorded
  `securitypolicyviolation` events, runtime `<style>` elements and any element rendered with the
  browser's default serif font (the "unstyled" check).
- Screenshots (2x) and logs: `target/rcdp-scripts/` (not committed).

## CSP as served

Same policy as 0.2.0: `style-src 'self' 'unsafe-inline'` (no nonce), `connect-src ipc:
http://ipc.localhost`, `default-src 'self'`, `object-src 'none'`, `frame-src 'none'`,
`form-action 'none'`, `base-uri 'self'`, `script-src 'self'` plus the hashes Tauri adds.

| Item | Result | Evidence |
|---|---|---|
| CSP is enforced, and the logger sees violations | Pass | A probe `fetch('https://example.invalid/')` from the page was blocked (`connect-src`) and showed up three ways: a security log entry, a DevTools CSP issue and the in-page observer. That probe was mine; it is the only CSP entry in either log. |

## 1. Terminal theme switch

| Item | Result | Notes |
|---|---|---|
| WebGL renderer: 어둡게 → 밝게 → 어둡게 → 밝게 | Pass | The terminal follows every switch at once: background, default text, prompt colours, ANSI bold red / green / blue background and the selection colour. Checked in both themes at 2x. No runtime `<style>` left once the WebGL addon has taken over. |
| DOM fallback (WebGL disabled): same switches | Pass | `getContext('webgl'/'webgl2')` both null; the DOM renderer is used (two runtime `<style>` elements, as noted in 0.2.0). Text colour and background follow the theme (`rgb(31,31,31)` on white in light, `rgb(230,230,230)` on `rgb(31,32,35)` in dark); output stays readable. |
| 시스템 설정 following the OS theme | Note | Not checked: CDP's emulated `prefers-color-scheme` is dropped when the driving client disconnects, so the short-lived driver could not hold it. The explicit 밝게 / 어둡게 paths above share the same terminal code. |
| Korean wide characters | Note | As in 0.2.0, the DOM renderer puts extra space inside `한글`. The WebGL renderer shows the same at 125 % zoom only (fine at 100 % and 150 %). Cosmetic. |

## 2. Toolbar at 150 % zoom

| Item | Result | Notes |
|---|---|---|
| 150 % at the default 1440×900 window | Pass | The toolbar fits its box (`scrollWidth` = `clientWidth`). Undo/redo, new branch, Stash, Pop and 터미널 move into a 더 보기 (…) menu, which opens and lists them with their shortcuts; the search collapses to an icon button. Every visible control is hit-testable at its centre. Dark and light at 2x. |
| 125 % | Pass | All 13 toolbar buttons inline, nothing outside the box or covered. |

## 3. First-run tour and the window buttons

| Item | Result | Notes |
|---|---|---|
| Connect tour (1 / 2) and repo tour ("커밋 그래프 1 / 4") | Pass | `document.elementFromPoint` on 최소화, 최대화 and 닫기 returns the buttons; the empty part of the bar is the drag region. A real click on 최대화 maximised the window and a second click restored it, both while the tour card was showing. Below the bar, clicks still go to the tour. |
| Ring around the 설정과 정보 button (step 2 / 2) | **Fixed** | The step that points at the settings button drew its accent ring cut off at the top: the button sits 4 px below the window edge and the hole adds a 6 px margin, so the hole started at −2 px and the ring above it was off screen. The hole is now kept 2 px inside the window. Rechecked in the rebuilt release app, light and dark at 2x: the ring is closed on all four sides. |

## 4. Unresponsive server

| Item | Result | Notes |
|---|---|---|
| `SIGSTOP` on the session's `ratatosk serve` | Pass | About 25 s after the stop the tab dot and the footer dot turn orange and the status pill shows "서버가 응답하지 않습니다". Light and dark at 2x. |
| `SIGCONT` after a stop shorter than the idle timeout | Pass | The tab goes back to 연결됨 on its own. |
| `SIGCONT` after a stop longer than 60 s | **Fixed** | The server exited within 0.25 s of `SIGCONT` and the app showed "연결이 끊겼습니다" (ssh exit code 0). Cause: the server's idle watch, added after 0.2.0, measures time with a monotonic clock that keeps running while the process is stopped. On resume the watch thread woke first, saw more than 60 s since the last frame and exited before the reader thread had read the pings that queued up in stdin meanwhile. The watch now notices that it slept far longer than it asked for (the process was suspended) and gives the reader 2 s to catch up before it judges. Rechecked with the rebuilt server: after a 70 s stop the tab returned to 연결됨 and live updates resumed (a file created on the server appeared in the change list and went away again). A silent client is still dropped after the timeout (existing test). |

## 5. Reload with several repo tabs

| Item | Result | Notes |
|---|---|---|
| Ctrl+R and F5 | Pass | Do nothing in the release build (a marker set on `window` survived both), as intended. |
| `location.reload()` with three repo tabs (`shop` with a terminal, `conflict-text`, `git.git`) | Pass | The app stays open. The log shows `page load: closed 3 leftover session(s), attempt(s) and terminal(s)` and each session closing; no `ratatosk serve` is left on the server. The connect screen offers "지난번에 열어 둔 탭 3개"; 다시 열기 brings the three tabs back, the active one reconnected and the others waiting for a click (by design). |
| Repeated reloads | Pass | Three reloads in a row, then a reload 300 ms into a reconnect with a terminal open, then five reloads 2 s apart. The app never closed, the offer was still there afterwards, and no renderer crash or exception was logged. The unexplained exit from the 0.2.0 check did not show up. |

## 6. Logo and icons

| Item | Result | Notes |
|---|---|---|
| Title bar, connect screen, About (설정 → 정보) | Pass | The squirrel logo shows in all three, light and dark at 2x. About loads `ratatosk-logo-160` (160 px source shown at 48 px). |
| Window and exe icon | Pass | The window's small icon (`WM_GETICON`) and the icon embedded in the exe, extracted and compared side by side with `icons/32x32.png`, are the same squirrel. |
| Taskbar | Note | Not captured on screen. The window sets no big icon and no class icon, so the taskbar falls back to the exe's icon, which is the app's (above). |

## 7. Console, CSP and styles over the whole session

| Item | Result | Notes |
|---|---|---|
| Console errors, exceptions, CSP violations from the app | Pass | None in either instance over about 35 minutes of driving, including a dozen page loads, both theme switches, three zoom levels, the stall and the reloads. The only error entries are my CSP probe. |
| Runtime `<style>` and unstyled elements | Pass | No element ever matched the unstyled check. The only runtime `<style>` elements were xterm's DOM-renderer pair (short-lived in the WebGL build, until the addon takes over; permanent with WebGL off). |
| DevTools issues | Note | 86 × `FormEmptyIdAndNameAttributesForInputError` (inputs with neither `id` nor `name`), as in 0.2.0. Autofill hint only. |
| Carry-over from Strata, fresh profile | Pass | No warning in the app log; local storage after start holds only `ratatosk.*` keys. |
| Carry-over from an existing Strata 0.2 profile | Pass | First start logged `copied 7 settings files from Strata` and nothing at warning level. The keys were renamed (`ratatosk.recent`, `ratatosk.session`, `ratatosk.tour`, no `strata.*` left), the tour was marked as seen, and the saved session from Strata was offered and reopened `shop`. |
| Carry-over when no Strata folder exists at all | Note | Not run: the carry-over looks for the Strata folder next to the app's own, and one exists on the test machine; covered by the unit tests in `legacy.rs`. |

## Other observations

- The app and the server still report version **0.2.0** (status pill "ratatosk serve 0.2.0",
  About "버전 0.2.0"); the version bump for 0.2.1 is not in the tree yet.
- The undo item in the toolbar's … menu can show a raw English reason from git history
  ("지금은 되돌릴 수 없습니다: HEAD moved since then (expected … at …, now … at …)"), carried
  over from an undo history written in an earlier session. Not new in 0.2.1.
- 최대화 keeps its label and icon while the window is maximised (no 이전 크기로 / restore state).

## Fixes made during this check

1. **Server exits after being resumed from a long stop.** `crates/server/src/main.rs` (idle
   watch detects its own oversleep and waits for the reader), new test
   `stopped_server_keeps_a_live_client` in `crates/server/tests/e2e.rs` (fails without the fix),
   one sentence in `docs/spec.md`. The bundled binaries in `resources/server/` were not rebuilt
   here; run `scripts/build-server.sh` before the release build.
2. **Tour ring cut off at the window edge.** `app/src/core/tour.ts` (`holeRect` keeps the hole
   inside the window when given its size), `app/src/app/Tour.tsx`, unit tests in
   `app/src/core/tour.test.ts`, and a Playwright test in `app/e2e/release-fixes.spec.ts` (fails
   without the fix).

## Summary of open items

None of the seven areas has an open failure. Notes: version still 0.2.0; 시스템 설정 theme
following and the taskbar icon were not observed directly; the no-Strata-folder carry-over path
is covered by unit tests only; Korean spacing in the DOM renderer (and WebGL at 125 %).
