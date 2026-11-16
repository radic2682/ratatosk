# Security Policy

## Supported versions

Ratatosk is in alpha. Security fixes go into the latest release and the default branch (`main`). Older versions are not maintained separately; update to the latest release.

## Reporting a vulnerability

Report it privately through GitHub: [Report a vulnerability](https://github.com/radic2682/ratatosk/security/advisories/new) (Security tab, then **Report a vulnerability**). Please do not open a public issue.

Include the Ratatosk version, the server OS and architecture, your SSH setup if it matters (for example `ProxyJump` or OTP), steps to reproduce, and the impact. Do not attach private keys, passwords, host names or repository contents you are not allowed to share; describe them instead. If private reporting is unavailable, open a minimal public issue asking for a secure contact channel, without exploit details.

## Security model

These are promises. A change that breaks one of them is a security bug.

**SSH and credentials**

- Ratatosk connects with your own OpenSSH client (`ssh.exe`), your `~/.ssh/config` and your known-hosts checks. It does not ship its own SSH implementation and does not relax host-key verification.
- The app never stores passwords, passphrases or OTP codes. When ssh asks for one, the prompt is shown in a dialog through `SSH_ASKPASS`, and the answer goes straight back to ssh. It is never written to disk and never logged.
- The askpass relay between ssh and the app listens on the loopback interface only and requires a random per-run token.

**The server binary**

- The app uploads only the `ratatosk` binary bundled with the installed version for the server's architecture (Linux x86_64 or aarch64, from `uname -m`), to `~/.ratatosk/bin/<version>/ratatosk` in your home folder. Its SHA-256 is checked on the server before it is made executable and moved into place; a mismatch stops the connection.
- `ratatosk serve` opens no ports and makes no network connections itself. It talks only over the stdin and stdout of the SSH session. Pull and Push run only when you ask for them; Fetch also runs automatically every 5 minutes and when the window regains focus, unless turned off in the settings. All three run the server's own `git` with its configuration and credentials, exactly as in a terminal.
- It runs as your user, with your permissions, and exits when the SSH connection closes. It installs nothing system-wide and leaves no background process.
- It reads and changes only repositories you open, using git's own commands for every write so hooks and configuration behave as usual.

**The app**

- Everything that comes from the server (commit messages, file names, branch names, diffs, git output) is treated as untrusted and rendered as text, never as HTML.
- The web view runs under a strict Content Security Policy: no remote scripts, no inline scripts, no frames. Tauri capabilities are limited to what the app uses.
- Release updates are signed with minisign, and the app verifies the signature before installing an update. Signing keys are kept outside the repository and are used only by the release process.
- Ratatosk has no account, no telemetry and no analytics. Apart from your SSH connections, the only network request it makes by default is the update check against GitHub Releases. If you turn on profile photos (off by default), it loads them from the source you pick: **Gravatar** sends an MD5 hash of each visible commit author's email to gravatar.com; **Connected account** sends the author's email (and, for GitHub and Gitea, one commit SHA of that author) with your stored token, from the app's backend, only to a connected account whose server hosts one of that repository's remotes, never to another host, and downloads the photo only from that server (or GitHub's avatar host for github.com); **Connected account, then Gravatar** asks the account first and Gravatar only when it has no photo. Photos from accounts are checked (PNG, JPEG, GIF or WebP, at most 1 MB) and cached in the app's data folder for 7 days under hashed file names; disconnecting an account deletes its cached photos.

**Pull requests, merge requests and issues (opt-in)**

- This feature makes no network requests until you connect an account in Settings, Accounts. Detecting which forge a remote belongs to is done locally from the remote URL.
- Once connected, the app's backend (Rust, not the web view, so the Content Security Policy is unchanged) talks only to the server of that account, and only for repositories whose remote is on that server: when a repository opens, when you refresh, open a pull request, create one or check one out. There is no background polling.
- Requests use HTTPS (rustls with the system's trusted certificates). Plain `http://` is refused except for `localhost`, so a token never crosses a network in clear text. Redirects and pagination links are followed only within the same origin, so a token is never sent to another host.
- Tokens are stored only in the operating system's credential store (Windows Credential Manager, macOS Keychain, Secret Service on Linux). They are never written to a file, never logged and never handed to the web view; the account list file in the app's config folder holds only the forge type, server address, login name and host aliases. If no credential store is available, connecting fails instead of falling back to a file.
- Disconnecting an account deletes its token from the credential store. The token stays valid on the server until you revoke it there.
- Pull request text, comments counts, branch names and CI results from the server are untrusted: descriptions are rendered as plain text with basic formatting, never as HTML, and links open in your browser only after you confirm.

**AI commit messages (opt-in)**

- Off by default. Nothing is sent until you pick a provider in Settings, AI, press **Write message** next to the commit box and confirm once what is sent where (turn on **Always confirm before sending** to be asked every time). It never runs on its own.
- What is sent, and only to the endpoint you configured: the staged file list, the staged diff up to 60 KB (binary, Git LFS and submodule contents are never read or sent), the summaries of up to 15 recent commits on the current branch, the branch name and a fixed instruction text. No other files, no keys, no server addresses. The request runs in the app's backend (Rust, not the web view).
- Providers: Anthropic's API, or any OpenAI-compatible server, including one on your own PC or network (Ollama, LM Studio, vLLM), so a closed network can keep everything in-house. What the provider does with the data is governed by that provider's terms.
- Requests use HTTPS (rustls with the system's trusted certificates). Plain `http://` is refused except for loopback and private-network addresses; the settings warn that a key and the diff then cross the local network unencrypted. Redirects are not followed, so a key never reaches another host.
- The API key is stored only in the operating system's credential store, bound to the provider and the endpoint's origin: change the endpoint and the key must be entered again. It is never written to a file, never logged, never handed to the web view, and scrubbed from error text. The settings file in the app's config folder holds only the provider, model, endpoint and your consent.
- The model's answer is untrusted text: it goes into the commit box as plain text for you to edit, and is never run or rendered as HTML.

**Launchpad, workspaces and the early conflict warning**

- Launchpad uses the forge accounts you connected (the same rules as above) and makes no request when none is connected. It shows the local state of repositories you have open from their existing SSH sessions.
- Workspace files contain only names, ssh targets and repository paths. Imported files are checked field by field; anything else in them is ignored, and options or `..` paths are refused. The file dialogs run in the backend, so the web view has no file-system access.
- The early conflict warning only compares branches with git on your server through the open SSH session. It makes no network requests.
