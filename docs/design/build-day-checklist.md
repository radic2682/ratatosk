# Build-day checklist (v0.2.1)

Builds and test runs were paused on 2026-11-16. Everything below was written without
running it. Run it in this order when building is allowed; fix what fails, then commit.

## 1. Static checks and unit tests
```sh
cargo fmt --all --check
CARGO_TARGET_DIR=target/rf cargo clippy --workspace --all-targets -- -D warnings
CARGO_TARGET_DIR=target/rf cargo test --workspace          # includes ratatosk-setup
node --test "scripts/*.test.mjs"
cd app && npx tsc --noEmit -p . && npx tsc -p e2e && npm test && npm run build
```

## 2. Browser end-to-end suite (Playwright, mock bridge)
```sh
cd app
rm -rf ~/AppData/Local/ms-playwright/__dirlock
# The browser download stalled on 2026-11-16; the suite ran in Edge instead.
export RATATOSK_E2E_CHANNEL=msedge
npx playwright test --reporter=line
npm run e2e:update-shots && npx playwright test visual.spec.ts   # review every baseline PNG
```

## 3. Server binaries and the real-app suite
```sh
bash scripts/build-server.sh
MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -u root -- ratatosk-forgejo-start
MSYS_NO_PATHCONV=1 wsl -d Ubuntu-24.04 -u dev -- bash /mnt/c/Workspace/ssh-git-gui/scripts/dev/make-fixtures.sh
cd app && npx tauri dev --config src-tauri/tauri.debug.conf.json   # keep it running
npm run e2e:real                                                    # writes docs/design/qa-0.2.{json,md}
node ../scripts/dev/check-interaction.mjs                           # on each screen
```

## 4. Installer (outer window + silent NSIS)
```sh
cd app && npx tauri build
node ../scripts/build-setup.mjs
```
Install tests, always into `C:\Workspace\.ratatosk-install-test`:
- Fresh install in Korean and in English through the window; progress moves; 「Ratatosk 열기」 opens the app in the chosen language (`installer-language` = 1042/1033).
- Registry: `Uninstall\Ratatosk` UninstallString = uninstall-ui, QuietUninstallString = `uninstall.exe /S`; Start menu shortcut yes, Desktop no.
- Change location once.
- Update: install v0.2.0 silently, then run the new setup with `/P /UPDATE /R /ARGS`, once with the app open; settings stay, app restarts.
- Interrupted upgrade: delete `Uninstall\Ratatosk`, keep `HKCU\Software\Ratatosk\Ratatosk`; setup installs into that folder.
- Kill setup mid-install and right after NSIS exits; NSIS finishes on its own; a rerun waits, reinstalls and redoes the after-steps.
- Uninstall via `uninstall-ui.exe --uninstall`; folder, Uninstall key and `HKCU\Software\Ratatosk` gone; `%APPDATA%` and `%LOCALAPPDATA%\dev.ratatosk.app` stay.
- `/S` silent install and silent uninstall.
- Real window screenshots at 150%, both themes. Re-run the font subset if the Korean timeout text changes.
- Clean up the scratch folder, registry, shortcuts, `%TEMP%\ratatosk-setup-*` and logs.

## 5. Release-build check and release
- Release build under the real CSP (see docs/design/release-check-0.2.md): terminal theme switch with and without WebGL, toolbar at 150%, tour vs title bar, unresponsive-server state, reload with several tabs.
- `node scripts/bump-version.mjs 0.2.1`, write `docs/releases/v0.2.1.md`, commit, then tag and release only with the owner's OK.
