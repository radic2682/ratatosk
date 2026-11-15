# Security Policy

## Supported versions

Strata is in alpha. Security fixes go into the latest release and the default branch (`main`). Older versions are not maintained separately; update to the latest release.

## Reporting a vulnerability

Report it privately through GitHub: [Report a vulnerability](https://github.com/radic2682/strata/security/advisories/new) (Security tab, then **Report a vulnerability**). Please do not open a public issue.

Include the Strata version, the server OS and architecture, your SSH setup if it matters (for example `ProxyJump` or OTP), steps to reproduce, and the impact. Do not attach private keys, passwords, host names or repository contents you are not allowed to share; describe them instead. If private reporting is unavailable, open a minimal public issue asking for a secure contact channel, without exploit details.

## Security model

These are promises. A change that breaks one of them is a security bug.

**SSH and credentials**

- Strata connects with your own OpenSSH client (`ssh.exe`), your `~/.ssh/config` and your known-hosts checks. It does not ship its own SSH implementation and does not relax host-key verification.
- The app never stores passwords, passphrases or OTP codes. When ssh asks for one, the prompt is shown in a dialog through `SSH_ASKPASS`, and the answer goes straight back to ssh. It is never written to disk and never logged.
- The askpass relay between ssh and the app listens on the loopback interface only and requires a random per-run token.

**The server binary**

- The app uploads only the `strata` binary bundled with the installed version for the server's architecture (Linux x86_64 or aarch64, from `uname -m`), to `~/.strata/bin/<version>/strata` in your home folder. Its SHA-256 is checked on the server before it is made executable and moved into place; a mismatch stops the connection.
- `strata serve` opens no ports and makes no network connections itself. It talks only over the stdin and stdout of the SSH session. Fetch, Pull and Push run only when you ask for them, and they run the server's own `git` with its configuration and credentials, exactly as in a terminal.
- It runs as your user, with your permissions, and exits when the SSH connection closes. It installs nothing system-wide and leaves no background process.
- It reads and changes only repositories you open, using git's own commands for every write so hooks and configuration behave as usual.

**The app**

- Everything that comes from the server (commit messages, file names, branch names, diffs, git output) is treated as untrusted and rendered as text, never as HTML.
- The web view runs under a strict Content Security Policy: no remote scripts, no inline scripts, no frames. Tauri capabilities are limited to what the app uses.
- Release updates are signed with minisign, and the app verifies the signature before installing an update. Signing keys are kept outside the repository and are used only by the release process.
- Strata has no account, no telemetry and no analytics. Apart from your SSH connections, the only network request it makes by default is the update check against GitHub Releases. If you turn on profile photos (off by default), it also loads avatars from gravatar.com, which sends an MD5 hash of each visible commit author's email to Gravatar.

**Pull requests, merge requests and issues (opt-in)**

- This feature makes no network requests until you connect an account in Settings, Accounts. Detecting which forge a remote belongs to is done locally from the remote URL.
- Once connected, the app's backend (Rust, not the web view, so the Content Security Policy is unchanged) talks only to the server of that account, and only for repositories whose remote is on that server: when a repository opens, when you refresh, open a pull request, create one or check one out. There is no background polling.
- Requests use HTTPS (rustls with the system's trusted certificates). Plain `http://` is refused except for `localhost`, so a token never crosses a network in clear text. Redirects and pagination links are followed only within the same origin, so a token is never sent to another host.
- Tokens are stored only in the operating system's credential store (Windows Credential Manager, macOS Keychain, Secret Service on Linux). They are never written to a file, never logged and never handed to the web view; the account list file in the app's config folder holds only the forge type, server address, login name and host aliases. If no credential store is available, connecting fails instead of falling back to a file.
- Disconnecting an account deletes its token from the credential store. The token stays valid on the server until you revoke it there.
- Pull request text, comments counts, branch names and CI results from the server are untrusted: descriptions are rendered as plain text with basic formatting, never as HTML, and links open in your browser only after you confirm.
