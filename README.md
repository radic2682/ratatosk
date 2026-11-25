<p align="center">
  <img src="design/logo/ratatosk-icon.png" width="96" alt="Ratatosk logo">
</p>

<h1 align="center">Ratatosk</h1>

<p align="center">
  A desktop Git client for repositories that live on SSH servers.<br>
  One small binary on the server. No ports, no forwarding, no Node, no outbound traffic.
</p>

<p align="center"><sub>Formerly Strata.</sub></p>

<p align="center">
  <img alt="Version 0.2.6" src="https://img.shields.io/badge/version-0.2.6-2563eb">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24c8db">
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078d4">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-16a34a">
</p>

<p align="center"><a href="README.ko.md">한국어</a></p>

<p align="center">
  <img src="design/screens/main-light.png" width="900" alt="Ratatosk showing a repository on a remote server: branches on the left, the commit graph in the middle, working changes and the commit box on the right">
</p>
<p align="center">
  <img src="design/screens/main-photos-dark.png" width="900" alt="The same window in the dark theme, with profile photos turned on">
</p>

> **Status:** alpha. Browsing, staging, committing and syncing work, but screens and behavior may still change between versions.

## Why Ratatosk

Your code lives on a build server, a lab machine or a cloud VM. Terminal git works there, but reading history and staging hunks is slow work. Desktop Git clients want the repository on your own disk, and remote editors install a large server and open forwarded ports.

- **Fast on huge repositories.** History and the graph are read on the server, next to the data, and only the rows you look at travel over SSH. The graph lane layout is computed on the server too.
- **Live.** The server watches the working tree. Edit a file over SSH, in a terminal or from a build script, and Ratatosk updates the changes list and the graph on its own.
- **A real graph.** Branches, merges and tags drawn as lanes with ref chips, not a list of commits.
- **Your own PC too.** "This computer" opens repositories on the PC Ratatosk runs on, with the same graph and tools and no SSH. It uses the Git you already have installed.
- **Your accounts, without cloning.** Connect a GitHub, GitLab or Forgejo account and your repositories are listed on the start screen. Click one and it opens read-only, with no folder to pick: the graph, commits, diffs, branches and pull requests. Clone it when you want to work on it.
- **Built for closed networks.** Ratatosk uploads one static binary to your home folder on the server. It talks to the app over the SSH connection you already have. It opens no ports, needs no port forwarding, needs no Node or Python on the server, and makes no network connections of its own.

## How it works

```
 Your PC (Windows)                                   SSH server (Linux x86_64/ARM64)
+-------------------+      +-----------+           +--------------------------------+
| Ratatosk app        | ---> | ssh.exe   | ==SSH==>  | sh (bootstrap, first time only)|
| (Tauri + React)   | <--- | (OpenSSH) |           |   -> ratatosk serve              |
+-------------------+      +-----------+           |        reads the repo (gix)    |
    stdin/stdout of ssh carries length-prefixed     |        runs git for writes     |
    JSON frames                                     |        watches files (inotify) |
                                                    +--------------------------------+
```

1. Ratatosk starts the Windows OpenSSH client (`ssh.exe`) with your normal configuration, so `~/.ssh/config`, `ProxyJump`, keys and the agent work exactly as in a terminal. Password, OTP, passphrase and host-key prompts appear as dialogs in the app.
2. Over that one connection it runs a short shell script. If `~/.ratatosk/bin/<version>/ratatosk` already exists and is executable, the script runs it. If not, the app sends the binary bundled with this version over the same connection, the script checks its SHA-256, makes it executable and moves it into place.
3. `ratatosk serve` then speaks Ratatosk's protocol over the connection's stdin and stdout. It exits when the connection closes.

**What is put on the server:** one file, `~/.ratatosk/bin/<version>/ratatosk`, in your own home folder. Nothing runs as root, nothing is installed system-wide, and nothing keeps running after you disconnect. A new Ratatosk version adds a new version folder.

**Removing it:** delete the folder.

```sh
rm -rf ~/.ratatosk
```

**Pre-installing (for administrators):** if users may not upload programs, place the binary for them ahead of time. Each release publishes `ratatosk-<version>-x86_64-unknown-linux-musl` and `ratatosk-<version>-aarch64-unknown-linux-musl` (pick the one matching `uname -m`), each with a `.sha256` file, next to the installers. Check the hash, then install it into each user's home folder:

```sh
# x86_64 server; on ARM64 (uname -m: aarch64) use the aarch64-unknown-linux-musl files
sha256sum -c ratatosk-0.1.0-x86_64-unknown-linux-musl.sha256
install -D -m 755 ratatosk-0.1.0-x86_64-unknown-linux-musl ~/.ratatosk/bin/0.1.0/ratatosk
```

When the file is already there, Ratatosk uses it and uploads nothing. See the [FAQ](docs/FAQ.md) for more.

## Features

- **Connect:** hosts from your `~/.ssh/config`, or any `user@host:port`. Prompts from ssh (password, OTP, passphrase, host key) come up as dialogs. Connecting can be cancelled.
- **Open repositories:** browse folders on the server, find repositories under a folder, clone or create one on the server (cloning can pick from the repositories of your connected GitHub, GitLab and Forgejo accounts). Recent repositories are remembered per server. One tab per repository, with several servers open at once.
- **Read-only view:** a repository of a connected account opens from the start screen without a folder. Ratatosk keeps a small copy in its own data folder (history first, file contents only when a diff needs them) and fetches only what changed the next time. Everything that writes is hidden; Fetch, the graph, commit details, diffs, branches, tags and pull requests stay. The token reaches git only through its environment, for the account's own server.
- **Graph:** a virtualized commit graph with rounded lanes, branch and tag chips and a row for working changes on top. Hide branches or show only some. Optional Gravatar photos in the commit dots (off by default).
- **Changes:** stage, unstage or discard whole files, single hunks or selected lines. Syntax highlighting, word-level changes, ignore whitespace, side-by-side or inline diffs, image diffs, and a large diff view.
- **Commit:** amend, sign-off, skip hooks, co-authors, the server's commit template, and undo the last commit.
- **Branches and history:** checkout, create, rename, delete, merge and rebase; cherry-pick, revert and reset (soft, mixed, hard); compare two commits or a commit with the working tree; file history and blame.
- **Conflicts:** a banner for a merge, rebase, cherry-pick or revert in progress, with continue, skip and abort, and "take ours" or "take theirs" per file.
- **Sync:** Fetch (all remotes, prune), Pull (default, fast-forward only, merge or rebase), Push with progress and cancel, force push with lease after a rejected push, optional auto-fetch. Manage remotes and tags (annotated tags, push, delete on the remote).
- **Stash:** with a message or only selected files; view, apply, pop, drop, clear.
- **Pull requests (opt-in):** connect a GitHub (or GitHub Enterprise), GitLab (or self-managed GitLab) or Gitea/Forgejo account in Settings, Accounts to list open pull or merge requests with their CI state, read one, check it out as a local branch, create one from a branch or right after Push, and see open issues. Nothing goes over the network until you connect an account; tokens stay in the system credential store.
- **Launchpad:** one view across all connected accounts and open tabs: pull requests waiting for your review, your own open pull requests with CI and review state, issues assigned to you, and each open repository's branch, ahead/behind counts and uncommitted files. Filter, refresh, open a pull request or jump to the repository's tab.
- **Workspaces:** save your open repositories as a named set, open them all at once (each reconnects when you click it), and share the set with your team as a JSON file that holds only server names and paths.
- **Early conflict warning:** after each Fetch, Ratatosk compares the files you changed with your teammates' remote branches that are not merged into yours (the 30 most recently updated) and shows a chip in the toolbar, a list of file, branch and author, and a tag on each file in the changes list.
- **AI commit messages (opt-in):** "Write message" drafts a commit message from the staged changes in your repository's style, with Anthropic or any OpenAI-compatible server, including local ones such as Ollama, LM Studio or vLLM. Nothing is sent until you pick a provider in Settings, AI, press the button and confirm once what goes where; keys stay in the system credential store.
- **Everywhere:** right-click menus, a command palette (`Ctrl+P`), keyboard shortcuts, "Open in VS Code" over Remote-SSH, copy the ssh command for a repository.
- **First run:** a short tour of the screen, and a built-in example repository you can explore without a server (nothing goes over the network). Ratatosk offers to reopen last session's tabs; each reconnects when you click it.
- **Live updates:** changes made on the server outside Ratatosk show up on their own, with a short notice of what changed.
- **Korean and English, light and dark:** the interface follows the system language and theme, or the ones you choose in Settings (`Ctrl+,`).

<p align="center">
  <img src="design/screens/tour-light.png" width="720" alt="The first-run tour pointing at a branch chip in the example repository">
</p>
<p align="center">
  <img src="design/screens/merge-editor-light.png" width="720" alt="The three-way merge editor: base, ours and theirs above, the result with a choice per conflict below">
</p>
<p align="center">
  <img src="design/screens/terminal-light.png" width="720" alt="The built-in terminal docked under the commit graph, in the repository folder on the server">
</p>
<p align="center">
  <img src="design/screens/view-light.png" width="720" alt="A repository of a connected account opened read-only: the graph and commit details, with Open on the web and Clone above the graph">
</p>
<p align="center">
  <img src="design/screens/pr-panel-light.png" width="720" alt="A pull request open over the graph, with checks, review state and its description">
</p>
<p align="center">
  <img src="design/screens/launchpad-light.png" width="720" alt="Launchpad: open repositories, recent repositories and workspaces on the left; review requests, your pull requests and assigned issues on the right">
</p>
<p align="center">
  <img src="design/screens/ai-message-light.png" width="720" alt="A commit message drafted from the staged changes, next to the Write message button">
</p>

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+P` / `Ctrl+Shift+P` | Command palette: every action, searchable |
| `Ctrl+K` / `Ctrl+F` | Search commits |
| `Ctrl+/` | Show keyboard shortcuts |
| `Ctrl+,` | Open settings |
| `` Ctrl+` `` | Show or hide the terminal |
| `Ctrl+Z` | Undo the last operation made in Ratatosk (not inside text fields) |
| `Ctrl+Shift+Z` / `Ctrl+Y` | Redo |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Zoom in / out / back to 100% |
| `Ctrl+T` | New tab |
| `Ctrl+W` | Close tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `↑` `↓` `PgUp` `PgDn` `Home` `End` | Move through commits in the graph |
| `Shift+F10` / Menu key | Open the context menu for the selected commit, branch, file or stash |
| `Esc` | Close dialogs and menus; clear the commit selection |
| `Ctrl+Enter` | Commit (in the message box) |
| `Enter` / `Space` | Select a file; run a menu item |
| Click, `Shift`+click | Select one line, or a range of lines, in a diff (then stage, unstage or discard them) |
| `Alt+↑` / `Alt+↓` | Reorder commits in the interactive rebase dialog |
| `↑` / `↓`, `Enter`, `Backspace` | Folder browser: move, open, go up |

Right-click works on graph rows, branches, remote branches, tags, stashes, remotes and files.

## Requirements

- **Your PC:** Windows 10 or 11 (x64) with the built-in OpenSSH client (`C:\Windows\System32\OpenSSH\ssh.exe`; it is installed by default on current Windows versions, or under Settings > System > Optional features).
- **The server:** Linux on x86_64 or ARM64 (aarch64) with `git` 2.20 or newer and a POSIX shell. No root access, no extra packages, no open ports and no internet access are needed. The uploaded binary is checked with `sha256sum`, `shasum`, `openssl` or `busybox`, whichever the server has. Where nothing may be uploaded or run, agentless mode needs only `sh` and `git` (see the [FAQ](docs/FAQ.md)).

macOS and Linux desktops, 32-bit ARM and non-Linux servers are not supported yet.

## Install

Installers are published on the [Releases](https://github.com/radic2682/ratatosk/releases) page.

- `Ratatosk_<version>_x64-setup.exe`: the Windows installer. Installs for the current user (no administrator rights), by default into `%LOCALAPPDATA%\Ratatosk`. The setup window has one **Install** button, a **Change location** link and a language menu (Korean or English, following Windows at first). Ratatosk starts in the language you picked there until you choose another one in Settings. It adds a Start menu entry, no Desktop shortcut.
  - Updates from inside the app run the same setup and keep your settings.
  - Uninstall from Windows Settings > Apps > Installed apps. Your settings and history (`%APPDATA%\dev.ratatosk.app`, `%LOCALAPPDATA%\dev.ratatosk.app`) stay; delete those folders yourself if you want them gone.
  - Scripted installs: `Ratatosk_<version>_x64-setup.exe /S` installs without a window (`/D=<folder>` last to pick the folder). `"%LOCALAPPDATA%\Ratatosk\uninstall.exe" /S` uninstalls without a window.
- `ratatosk-<version>-x86_64-unknown-linux-musl`, `ratatosk-<version>-aarch64-unknown-linux-musl` and their `.sha256` files: the server binaries, for administrators who pre-install them. The app already contains both.
- The installer is not code-signed yet, so Windows SmartScreen may say "Windows protected your PC" on the first run. Click **More info**, then **Run anyway**. Updates are still checked against Ratatosk's own signature before they install. See the [FAQ](docs/FAQ.md#windows-says-windows-protected-your-pc) and [docs/CODE_SIGNING.md](docs/CODE_SIGNING.md).

## Build from source

You need Node.js 22 or newer, the Rust stable toolchain and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) (on Windows: Microsoft C++ Build Tools and WebView2). Building the Linux server binary needs WSL or a Linux machine with the `x86_64-unknown-linux-musl` and `aarch64-unknown-linux-musl` targets. [CONTRIBUTING.md](CONTRIBUTING.md) has the details and a local SSH test server recipe.

```bash
git clone https://github.com/radic2682/ratatosk.git
cd ratatosk/app
npm ci
npm run tauri dev
```

| Command | Purpose |
| --- | --- |
| `cd app && npm run tauri dev` | Run the desktop app in development mode |
| `cd app && npm run dev` | Browser preview of the interface with a mock server |
| `cd app && npm test` | Frontend unit tests |
| `cd app && npm run build` | Type-check and build the frontend |
| `cargo test --workspace` | Rust tests (protocol, server, app backend) |
| `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` | Formatting and lints |
| `scripts/build-server.sh [--arch x86_64|aarch64|all]` | Build the static Linux server binaries (musl, in WSL) into `app/src-tauri/resources/server/<arch>/ratatosk` (default: both) |
| `node --test scripts/` | Tests for the release scripts |
| `node scripts/release-scan.mjs` | Check tracked files for personal paths, emails and denylisted words |
| `node scripts/bump-version.mjs --check` | Show every place that carries the version; fail if they disagree |
| `node scripts/notices.mjs` | Regenerate `THIRD_PARTY_NOTICES.md` from the dependency graphs |
| `node scripts/release-local.mjs` | Plan, build and publish a release from this PC (see below) |

### Releasing

Releases are built on a Windows PC and uploaded with the GitHub CLI. The release workflow in GitHub Actions runs only when started by hand.

1. `node scripts/bump-version.mjs <version>` sets the version in every package file, `Cargo.lock` and the README badges, and creates `docs/releases/v<version>.md`. Fill in the notes (English only), commit, then tag and push the tag yourself: `git tag v<version>` and `git push origin v<version>`. The release script never creates or pushes tags.
2. Provide the signing secrets in the environment or in an env file outside the repository (default `C:\Workspace\.ratatosk-release\release.env`, or the path in `RATATOSK_RELEASE_ENV`), one `KEY=VALUE` per line: `TAURI_SIGNING_PRIVATE_KEY` (or `TAURI_SIGNING_PRIVATE_KEY_PATH`), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (may be empty) and `RATATOSK_UPDATER_PUBLIC_KEY`. Values already in the environment win. Secrets are never printed. Setups from before the rename keep working: when the new names are missing, `C:\Workspace\.strata-release\release.env`, `STRATA_RELEASE_ENV` and `STRATA_UPDATER_PUBLIC_KEY` are read. The GitHub Actions workflow still takes the public key from the repository secret `STRATA_UPDATER_PUBLIC_KEY`.
3. `node scripts/release-local.mjs` (a dry run) prints the plan and what is missing.
4. `node scripts/release-local.mjs --build` runs the tests, lints and release scan, builds both server binaries (`scripts/build-server.sh`, or `--server-bin <arch>=<file>`), checks the release configuration, builds the installers with the updater configuration and collects everything into `dist-release/v<version>/` with `latest.json`.
5. `node scripts/release-local.mjs --build --publish` also creates the GitHub release with `gh release create --verify-tag`, using `docs/releases/v<version>.md` as the notes. Add `--draft` to review it first, or `--clobber` to replace the files of an existing release.

## Security and privacy

Ratatosk has no account, no telemetry and no servers of its own. It uses your SSH client and your SSH configuration, never stores passwords or OTP codes, checks the uploaded server binary's hash before installing it, and the server part opens no ports and makes no network connections itself. Release updates are signed. Profile photos from Gravatar are off by default. Pull request integration is off until you connect an account, and its tokens are kept only in the system credential store. The full list of promises and how to report a vulnerability are in [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the checks to run and the commit message rules. UI text follows [docs/copy-guide.md](docs/copy-guide.md).

## License

[MIT](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
