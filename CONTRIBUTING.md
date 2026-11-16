# Contributing to Ratatosk

Thank you for helping. Ratatosk is in alpha, so small, focused changes with the checks below are the easiest to review.

## Development setup

1. Install Node.js 22 or newer, the Rust stable toolchain (`rustup`) and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/). On Windows that means Microsoft C++ Build Tools and WebView2.
2. For the server binary you need Linux: WSL (Ubuntu works well) or any Linux machine with Rust, the musl target and `musl-tools`:

   ```sh
   rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
   sudo apt install musl-tools
   ```

3. Install the frontend dependencies and start the app:

   ```sh
   cd app
   npm ci
   npm run tauri dev
   ```

   `npm run dev` starts a browser-only preview of the interface backed by a mock server, which is handy for UI work.

4. Build the server binary that the app bundles and uploads. `scripts/build-server.sh` builds both (x86_64 and aarch64; `--arch` picks one) in WSL. By hand, on Linux:

   ```sh
   cargo build -p ratatosk-server --release --target x86_64-unknown-linux-musl
   install -D -m 755 target/x86_64-unknown-linux-musl/release/ratatosk app/src-tauri/resources/server/x86_64/ratatosk
   # aarch64 links with Rust's bundled musl and rust-lld, no cross C toolchain needed
   CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld cargo build -p ratatosk-server --release --target aarch64-unknown-linux-musl
   install -D -m 755 target/aarch64-unknown-linux-musl/release/ratatosk app/src-tauri/resources/server/aarch64/ratatosk
   ```

   In WSL, set `CARGO_TARGET_DIR` to a folder inside the Linux file system (for example `~/ratatosk-target`); building under `/mnt/c` is much slower.

## Project layout

```
crates/protocol   the wire contract (Rust): the source of truth for every message
crates/graph-core commit ordering and graph lane layout (no I/O), shared by the server and the app's agentless mode
crates/server     the `ratatosk` binary; `ratatosk serve` runs on the remote host
app/src-tauri     Tauri 2 backend: ssh.exe sessions, bootstrap and upload, askpass, bridge
app/src           React + TypeScript interface; app/src/protocol.ts mirrors crates/protocol
installer/        the Windows setup window (crate ratatosk-setup) that runs the NSIS installer silently
design/           mockups, logo and screenshots
docs/             spec, copy guide, FAQ, release notes
scripts/          build and release scripts (dependency-free Node, tested with node --test)
.github/          CI, the manual release workflow, issue and pull request templates
```

Start with [docs/spec.md](docs/spec.md). A change to a message starts in `crates/protocol/src/lib.rs` and is mirrored in `app/src/protocol.ts` in the same pull request.

## Checks before a pull request

Run all of these; CI runs the same ones.

```sh
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cd app && npm ci && npm test && npm run build && npm run e2e
node --test scripts/
```

The Tauri crate embeds `app/dist`, so build the frontend (`npm run build`) before running clippy or tests on a fresh checkout.

## The Windows installer

The download is a small Tauri window (`installer/`, crate `ratatosk-setup`, identifier `dev.ratatosk.setup`) with Tauri's NSIS installer appended to it. The window runs NSIS with `/S` and shows its own progress (bytes written against the file list made at build time).

```sh
cd app && npm run tauri -- build          # the app and the inner NSIS setup
cd .. && node scripts/build-setup.mjs     # target/release/bundle/setup/Ratatosk_<version>_x64-setup.exe
```

- `--sign` signs the result with the updater key; `release-local` and the release workflow pass it, so `latest.json` and in-app updates keep working.
- Modes come from the command line: none is the install window; `/P /UPDATE /R /ARGS …` is the in-app updater (starts at the progress screen, restarts Ratatosk); `/S` installs without a window; `--uninstall` is the uninstall window.
- The uninstall window is `uninstall-ui.exe`: the same exe without the payload, registered as `UninstallString`. `QuietUninstallString` is `uninstall.exe /S`.
- The setup writes `installer-language` (an LCID) next to the app. The app's language order is saved choice, then installer language, then Windows.
- NSIS hooks live in `app/src-tauri/installer/installer-hooks.nsh`; the window's text is in `installer/ui/strings.js`. After changing that text, run `node scripts/subset-installer-font.mjs` (needs `uv`) to rebuild the bundled Pretendard subset.
- NSIS always gets `/D=<folder>` last: the chosen location, else the existing install (`InstallLocation`, else `HKCU\Software\Ratatosk\Ratatosk`), else `%LOCALAPPDATA%\Ratatosk`.
- NSIS and the uninstaller are not tied to the setup window: if setup is killed they finish. The next run waits for a still-running inner setup (`%TEMP%\Ratatosk-inner-setup.pid`), installs again and redoes the steps after it, which only overwrite.
- Logs go to `%TEMP%\Ratatosk-setup-<time>.log`.

Try installs only into a scratch folder (`/D=<folder>` as the last argument) and uninstall afterwards: an install writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Ratatosk`, which a real Ratatosk install shares.

When you change the server, also build it for Linux (above) and try it against a real SSH server. For interface changes, look at every changed screen in the light and dark themes and attach screenshots of both to the pull request.

## End-to-end tests

There are two suites. Both live outside `app/src`, so the app bundle never carries them.

### Browser suite (fast, runs in CI)

Playwright drives the real interface in Chromium against the mock bridge (`app/src/bridge/mock`), with no Tauri and no ssh. Specs are in `app/e2e/`.

```sh
cd app
npx playwright install chromium   # once
npm run e2e                       # headless, parallel; starts its own Vite server on port 1430
npx playwright test graph         # one file
npx playwright test --ui          # watch and debug
```

If the browser download stalls, run the suite in an installed Chromium-based browser instead:
`RATATOSK_E2E_CHANNEL=msedge npm run e2e` (or `chrome`). The screenshot baselines in
`e2e/__screenshots__/win32` were made with Microsoft Edge.

- Every test opens `#demo=<preset>` (see `app/src/demo.ts`) with `window.__RATATOSK_E2E__` set, which makes the mock deterministic: no fake server changes on a timer, fixed delays, a request log at `window.__ratatoskMock.requests`, and controls such as `fireChange`, `drop`, `stall` and `addCommits`. `app/e2e/fixtures.ts` also fixes the clock and clears storage.
- `app/e2e/interaction.spec.ts` runs the interaction rules from `scripts/dev/check-interaction.mjs` (cursors, labels on icon buttons, centred text) on every screen, in light and dark.
- `app/e2e/visual.spec.ts` compares about a dozen key screens in both themes with baselines in `app/e2e/__screenshots__/<platform>/`. Baselines differ per OS, so a platform without them skips these tests. After an intended visual change, run `npm run e2e:update-shots`, then look at every changed PNG before committing it. Baselines show only the mock's made-up data.
- To find selectors, `node scripts/e2e/explore.mjs "#demo=main" ".tabview:not([hidden]) .side"` prints the DOM outline of a preset. It needs a Vite server on port 1430.
- Type-check the specs with `npx tsc -p e2e`.

### Real-app suite (local, slower)

`scripts/e2e/run.mjs` drives the running debug app over the Chrome DevTools Protocol (port 9223) against the WSL test server (`dev@localhost:2222`, see docs/spec.md, Test environment). It uses real mouse and keyboard events and checks every result on the server with `git`. Forge scenarios also check the local Forgejo through its API.

```sh
cd app
npx tauri dev --config src-tauri/tauri.debug.conf.json   # once; keep it running
npm run e2e:real                                         # all scenarios
npm run e2e:real -- --only '^commit\.' --no-reset        # a subset, keep the fixtures
npm run e2e:real -- --list
```

- Before the run it rebuilds `/home/dev/fixtures` (`scripts/dev/make-fixtures.sh`) and builds throwaway repositories under `/home/dev/e2e` (`scripts/e2e/sandbox.sh`).
- The OTP scenario reads the current code with `oathtool` inside WSL. The forge scenarios read the Forgejo test token inside WSL, connect an account in the app, and remove it again afterwards. Neither secret is logged.
- Results go to `docs/design/qa-0.2.json` (machine-readable) and `docs/design/qa-0.2.md` (summary, including slow steps). Screenshots of failures go to `target/e2e-real/` and are never committed.

## A local SSH test server

Any Linux VM, or WSL on the same PC, can act as the server. This recipe uses Ubuntu, port 2222 and a user named `dev` with key authentication.

```sh
sudo apt install openssh-server git
sudo useradd -m -s /bin/bash dev
sudo install -d -m 700 -o dev -g dev /home/dev/.ssh
# Append your public key (the contents of ~/.ssh/id_ed25519.pub on your PC):
sudo tee -a /home/dev/.ssh/authorized_keys < id_ed25519.pub
sudo chown dev:dev /home/dev/.ssh/authorized_keys
sudo chmod 600 /home/dev/.ssh/authorized_keys

printf 'Port 2222\nPasswordAuthentication no\n' | sudo tee /etc/ssh/sshd_config.d/ratatosk-dev.conf
sudo systemctl daemon-reload
sudo systemctl restart ssh.socket ssh   # or: sudo service ssh restart (without systemd)
```

On Windows, check it from PowerShell with `ssh -p 2222 dev@localhost`, and add a host entry so it shows up in Ratatosk's list:

```
Host ratatosk-dev
    HostName localhost
    Port 2222
    User dev
```

Give it something to look at, for example `sudo -u dev git clone https://github.com/git/git.git /home/dev/git` for a large history, or a few small repositories made with `git init`. To test a fresh upload, remove `~/.ratatosk` for the `dev` user.

## Commit messages

- Plain English, imperative subject that says what changed: `Stage a single hunk from the diff view`, `Fix ahead/behind counts for branches without upstream`.
- Keep the subject short (under about 72 characters); add a body when the reason is not obvious.
- No AI attribution: no `Co-Authored-By` trailers for tools and no "Generated with" lines.
- Never commit personal names, private email addresses, machine paths, host names, employer information, keys or signing material. Samples and tests use made-up data. `node scripts/release-scan.mjs` catches the common cases.

## Interface text

Ratatosk's interface is written in Korean first, with an English dictionary keyed by the Korean sentence. Follow [docs/copy-guide.md](docs/copy-guide.md) for style and the fixed git glossary, and add the English entry for every new string.

## Security

Treat everything from the server (commit messages, file names, diffs) as untrusted text: render it as text, never as HTML. Do not weaken the Content Security Policy or widen Tauri capabilities without a written reason in the pull request. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
