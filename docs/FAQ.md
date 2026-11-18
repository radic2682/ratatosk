# Ratatosk FAQ

[한국어](FAQ.ko.md)

Short answers to the questions people ask first. If yours is not here, open an [issue](https://github.com/radic2682/ratatosk/issues/new/choose).

## Installing

### Windows says "Windows protected your PC"

The installer is not code-signed yet, so Microsoft Defender SmartScreen does not recognize it. Click **More info**, then **Run anyway**. You can check that the file is the published one by comparing it with the release page (`Get-FileHash Ratatosk_<version>_x64-setup.exe` in PowerShell).

This only concerns the first install. Updates are verified with Ratatosk's own minisign signature before they install, whether or not the installer is code-signed. The plan for code signing is in [CODE_SIGNING.md](CODE_SIGNING.md).

### Which systems are supported?

- **Your PC:** Windows 10 and 11 on x64, with the built-in OpenSSH client.
- **The server:** Linux on x86_64 or ARM64 (aarch64) with git 2.20 or newer. Any common distribution works, including old ones, because the server binary is statically linked (musl) and needs no system libraries.

Not yet supported: macOS and Linux desktops, 32-bit ARM servers, and BSD or other non-Linux servers. Ratatosk tells you when it connects to a server it has no binary for.

## The server side

### What does Ratatosk install on the server?

One file in your own home folder: `~/.ratatosk/bin/<version>/ratatosk`. It is uploaded over your SSH connection the first time you connect with a given Ratatosk version, and its SHA-256 is checked before it is made executable.

Nothing else: no root access, no system packages, no services, no cron jobs, no changes to your shell profile or your repositories' configuration. The process (`ratatosk serve`) runs only while Ratatosk is connected and exits when the connection closes.

### How do I remove it?

```sh
rm -rf ~/.ratatosk
```

Old versions can also be removed one by one from `~/.ratatosk/bin/`. If Ratatosk connects again later, it uploads its binary again.

Ratatosk used to be called Strata and kept its binary in `~/.strata/bin/`. The first upload of Ratatosk removes that folder when it holds only old Strata binaries; anything else under `~/.strata` is left alone.

### Does it work when the server has no internet access?

Yes. The server binary makes no network connections of its own and opens no ports. Everything travels over the SSH connection from your PC. Only Fetch, Pull and Push contact a remote. Pull and Push run only when you click them; Fetch also runs every 5 minutes and when you come back to the window by default (Settings → General → Auto fetch turns it off). All three run the server's own `git`, with the same remotes and credentials a terminal would use.

Your PC also needs no internet access to work with servers. By default the only request Ratatosk makes from your PC, apart from SSH, is the update check against GitHub. Profile photos from Gravatar are off by default; turning them on adds requests to gravatar.com. Pull requests and issues are off until you connect an account; after that Ratatosk talks to that account's server for repositories on it.

### My company does not allow uploading programs to servers

An administrator can install the binary ahead of time. Each release publishes `ratatosk-<version>-x86_64-unknown-linux-musl` and `ratatosk-<version>-aarch64-unknown-linux-musl` (pick the one matching `uname -m`), each with a `.sha256` file. Check it and put it in place for each user:

```sh
# x86_64 server; on ARM64 (uname -m: aarch64) use the aarch64-unknown-linux-musl files
sha256sum -c ratatosk-0.1.0-x86_64-unknown-linux-musl.sha256
install -D -m 755 ratatosk-0.1.0-x86_64-unknown-linux-musl ~/.ratatosk/bin/0.1.0/ratatosk
```

When the file exists, Ratatosk uses it and uploads nothing. The binary can also be built from source (`cargo build -p ratatosk-server --release --target x86_64-unknown-linux-musl`, or `aarch64-unknown-linux-musl` with `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld`) if your policy requires that.

If programs cannot be uploaded or run from the home folder (a policy, a `noexec` home folder, or a server Ratatosk has no binary for), Ratatosk switches to agentless mode on its own. It then uses only `sh` and `git` on the server, over the same SSH connection, and uploads nothing. A per-host setting picks agent, agentless or automatic (the default). Agentless mode is slower on large repositories because the graph is built on your PC, live updates come from a check every few seconds instead of watching files, and a few features are not available there: interactive rebase, undo and redo, worktrees, submodule and LFS commands, and gitflow.

### Does it run as root? Can it see other users' files?

No. It runs as the user you log in as, with exactly that user's permissions.

## Connecting

### Can I open repositories on my own PC?

Yes. Pick **This computer** (이 컴퓨터) at the top of the start screen. Ratatosk then runs its server from the app itself, so nothing is uploaded and SSH is not used. You need Git installed on the PC (Git for Windows on Windows); it uses the same Git, credentials and SSH agent as your terminal. The built-in terminal opens PowerShell in the repository folder, and VS Code opens the folder directly.

### Does Ratatosk use my SSH config?

Yes. It runs the Windows OpenSSH client (`ssh.exe`), so `~/.ssh/config`, `known_hosts`, keys, `ssh-agent`, `ProxyJump`, `ProxyCommand` and other options behave exactly as in a terminal. The host list shows the `Host` entries of your config (entries without wildcards), and you can type any `user@host:port`.

### My server asks for an OTP or a password. Does that work?

Yes. When ssh asks a question (password, one-time code, key passphrase, an unknown host key), Ratatosk shows it in a dialog and passes your answer straight to ssh. Answers are never saved or logged, so you are asked again on the next connection, just as in a terminal. To avoid repeated prompts, use key authentication with `ssh-agent`, or SSH connection sharing if your policy allows it.

### Does ProxyJump or a bastion host work?

Yes, through your SSH config. Each hop asks its own questions in the same dialog, and the server binary is placed only on the final host.

### Connecting fails. What should I check first?

Run `ssh <host>` in PowerShell with the same host. If that fails, Ratatosk fails the same way. If it works there but not in Ratatosk, open an issue with the output of **Copy diagnostics**, with host names replaced.

## Using it

### Does Ratatosk change my repositories?

Only when you ask: staging, committing, switching branches, Fetch, Pull, Push and so on. Every change runs the server's own `git`, so hooks and configuration apply. Reading history and watching files does not write anything into the repository.

### Can I see pull requests or merge requests?

Yes, if you connect an account in **Settings > Accounts**: GitHub or GitHub Enterprise, GitLab or a self-managed GitLab, Gitea or Forgejo. Create a personal access token (the dialog links to the right page: scope `repo` on GitHub, `api` on GitLab, repository and issue access on Gitea/Forgejo) and paste it. Ratatosk checks it once, then lists the open pull requests of repositories whose remote is on that server, with their CI state, and lets you read one, check it out as a local branch, create one and see open issues. If your remotes use an ssh alias instead of the server's name, add the alias under **Other host names**.

### Where is the token stored?

Only in the system credential store: Windows Credential Manager, the macOS Keychain or Secret Service on Linux. It is never written to a file or a log, and the interface never sees it after you submit it. Nothing is sent anywhere until you connect an account, and only to that account's server over HTTPS. Disconnecting deletes the stored token; revoke it on the server too if you no longer need it.

### What does the AI feature send?

Nothing until you turn it on: pick a provider in **Settings > AI** (Anthropic, or an OpenAI-compatible server such as Ollama, LM Studio or vLLM on your PC or network), then press **Write message** next to the commit box. The first time, Ratatosk shows exactly what goes where and asks. It sends the list of staged files, the staged changes up to 60 KB (never the contents of binary or Git LFS files), the summaries of the last 15 commits on your branch (so the message follows your repository's style) and the branch name, only to the endpoint you set. The key stays in the system credential store and is used only for that endpoint. The draft lands in the commit box for you to edit; nothing is committed for you. With a local server, nothing leaves your network.

### Is it safe with a huge repository?

Yes, that is what it is built for. History is read on the server and only visible rows are sent. The file watcher skips `.git/objects` and falls back to polling when the system limit on inotify watches is reached.
