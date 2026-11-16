# Test fixtures on the WSL test server

`scripts/dev/make-fixtures.sh` builds a set of repositories on the local test server
(`dev@localhost:2222`, see docs/spec.md, Test environment), each in a state that is tedious
to make by hand. Run it as `dev`:

```sh
wsl -d Ubuntu-24.04 -u dev -- bash /mnt/c/<repo>/scripts/dev/make-fixtures.sh
```

It deletes and rebuilds `/home/dev/fixtures/` on every run, so run it again after a test changed
a fixture. Commits use a fixed author (`Fixture Author <author@example.invalid>`) and clock, so
commit ids stay the same across runs (signed commits excepted). All config it sets is
repo-local; dev's `~/.gitconfig` is never touched. The only files it writes outside the fixtures
folder are throwaway signing keys for `dev`, made once and reused:

- a GPG key `ratatosk test key <dev@example.invalid>` in `~/.gnupg` (ed25519, no passphrase)
- `~/.ssh/ratatosk_test_signing_ed25519{,.pub}` (comment `ratatosk test key`, no passphrase)

Needs `git`, `git-lfs`, `gpg`, `ssh-keygen` and `python3` (all already on the test server).
`/home/dev/fixtures/README.txt` lists the fixtures on the server itself.

Check a fixture over ssh with the driver (no install needed, it runs the freshly built binary):

```sh
cargo run -p ratatosk-server --example drive -- \
  --exec "ssh -p 2222 dev@localhost /mnt/c/<repo>/app/src-tauri/resources/server/x86_64/ratatosk serve" \
  open:/home/dev/fixtures/signed log:0:10 detail@1 worktrees flow
```

(From Git Bash, set `MSYS_NO_PATHCONV=1` so `/home/...` is not rewritten to a Windows path.) <!-- release-scan-allow -->

## The fixtures

All under `/home/dev/fixtures/`.

### `submodules/`

A superproject with five submodules (URLs are bare repos in `_upstream/`):

| path | state | what to test |
|---|---|---|
| `libs/lib` | modified: a tracked edit and an untracked file inside | `modified` badge; status inside the submodule |
| `theme` | out of date: checked out one commit behind the recorded one | `outOfDate` badge; `SubmoduleUpdate` brings it back |
| `docs` | uninitialized; its git dir is kept in `.git/modules/docs` | `uninitialized`; `SubmoduleUpdate { init: true }` works offline |
| `vendor` | uninitialized and never cloned | init fails: git refuses local-path clones for submodules (`protocol.file.allow`); the error text the UI shows |
| `outer` | clean, with its own submodule `outer/inner` (nested) | `OpenRepo` on `outer` lists `inner`; `recursive` update |

### `lfs/`

Git LFS (`git lfs install --local`), tracking `*.png` and `*.bin`.

- `images/logo.png`: changed in a later commit (image diff between LFS versions)
- `images/banner.png`: changed in the work tree, not staged (working image diff, stage/discard)
- `pointer-only/huge.bin`: a pointer to an object that exists nowhere (100 MB claimed). The repo
  sets `lfs.fetchexclude=pointer-only/**`, so checkout keeps the pointer. `Blob` must answer with
  the pointer text and `lfs.smudged: false`, never fail.
- No remote, so `LfsLocks` should take the "not available" (NotFound) path.

### `worktrees/main`

The main worktree plus four linked ones, all next to it in `worktrees/`:

| worktree | state |
|---|---|
| `wt-feature` | on branch `feature`, one commit ahead of `main` |
| `wt-detached` | detached HEAD at `main~1` |
| `wt-locked` | locked, reason "on a removable drive" (remove needs `force`) |
| `wt-prunable` | directory deleted: `prunable`; `WorktreePrune` forgets it |

Test: the worktree list and badges, opening one with `OpenRepo`, add/remove/prune, the branch
that is checked out elsewhere refusing checkout. Re-run the script after pruning.

### `gitflow/`

Configured the way the git-flow tool does it (`gitflow.*`, so `FlowConfig` answers with
`source: "gitflow"`): `main` with tags `1.0.0` and `1.1.0`, `develop`, and work in progress on
`feature/login` (checked out, two commits), `feature/search`, `release/1.2.0` and `hotfix/1.1.1`.
Test: the flow panel, finishing a feature, a release (merge to main and develop, tag) and a
hotfix. Ratatosk's own `ratatosk.flow.*` path: run `FlowInit` here and check it wins over `gitflow.*`.

### `signed/`

Six commits, newest first (`%G?` in brackets):

1. unsigned (`N`)
2. signed with an SSH key not in the allowed signers file (`U` → `untrusted`)
3. signed with a GPG key dev's keyring does not have (`E` → `unknownKey`; the key was thrown away)
4. signed with the SSH test key (`G` → `good`, signer `author@example.invalid`)
5. signed with the GPG test key (`G` → `good`, signer `ratatosk test key`)
6. unsigned (`N`)

The repo sets `gpg.ssh.allowedSignersFile` to `.git/allowed_signers`. Test: the signature
badge and detail in the commit view. To sign new commits from Ratatosk, set
`user.signingkey` (the GPG fingerprint from `README.txt`, or
`~/.ssh/ratatosk_test_signing_ed25519.pub` with `gpg.format=ssh`) in this repo's config.

### `rebase-merges/`

`topic` (checked out) branched from `main`, then merged `part-a` (two commits) and `part-b`
(one commit) with `--no-ff`, with commits between and after the merges; `main` moved on
meanwhile. Test: the interactive rebase plan with `keep_merges` (label/reset/merge lines),
rebasing `topic` onto `main` keeping both merges, and the plan without merges (flattened).

### `conflict-text/`, `conflict-binary/`, `conflict-delete-modify/`

Each is left in the middle of `git merge theirs` with conflicts:

- `conflict-text`: `story.txt` has three conflicting hunks (one where ours added a line) and two
  edits that merged cleanly; `config.toml` conflicts too. Test the merge editor: hunk by hunk,
  ours/theirs/both, writing the result, then continuing the merge.
- `conflict-binary`: `icon.png` changed on both sides (red vs. green). Test taking ours/theirs
  for a binary file and the image preview of both sides.
- `conflict-delete-modify`: `removed-by-us.txt` (deleted on main, edited on theirs, `DU`) and
  `removed-by-them.txt` (edited on main, deleted on theirs, `UD`). Test keep vs. delete.

Abort with `git merge --abort` or just re-run the script.

### Big history

Not copied: use `/home/dev/repos/git` (a clone of git itself) for graph speed, search and
long-history tests.

## Not set up (needs the owner's OK)

The script installs nothing and changes no system config. These would need root:

- **OTP / keyboard-interactive login** (to test askpass with a one-time code): install
  `libpam-google-authenticator` (or `libpam-oath`), add `auth required pam_google_authenticator.so`
  to `/etc/pam.d/sshd`, set `KbdInteractiveAuthentication yes` and e.g.
  `AuthenticationMethods publickey,keyboard-interactive` in `/etc/ssh/sshd_config` (ideally in a
  `Match User otp` block for a separate test user), create that user, enroll a secret with
  `google-authenticator`, restart sshd. A second sshd on another port would keep the normal
  login on 2222 untouched.
- **A local Forgejo** (to test PR/issue features without a public forge, including PR checkout
  from a deleted fork): download the Forgejo binary (or `docker`/`podman` with the
  `codeberg.org/forgejo/forgejo` image), create a `forgejo` system user and a data dir, run it
  bound to `127.0.0.1` (HTTP on e.g. 3000, its own SSH on another port), then create an admin, a
  base repo, a fork with a PR, and a token for the app's Gitea account type.

## Extra test services (local only)

These were set up on the WSL test server with the owner's OK. None of them is
reachable from outside this PC.

- **OTP login:** user `otp` on `localhost:2222`. Log in with your SSH key, then a
  TOTP code (`AuthenticationMethods publickey,keyboard-interactive`, Google
  Authenticator PAM). The TOTP secret is in `/home/otp/.google_authenticator` <!-- release-scan-allow -->
  inside WSL; `oathtool --totp -b <secret>` prints the current code. Other users
  are unaffected (`nullok`, keyboard-interactive is enabled only for `otp`).
- **Linux client tests:** WSL root's key (`/root/.ssh/id_ed25519`) is authorized for
  `dev`, so the Linux build can connect to `dev@localhost:2222` from inside WSL.
- **Local Forgejo:** Forgejo 17.0.1 at `http://localhost:3000` (runs as user
  `forgejo`, SQLite, no SSH, LFS on). Start it with `ratatosk-forgejo-start` (as
  root in WSL) after a WSL restart. Admin `tester`; password and an API token are
  in `/root/ratatosk-forgejo.txt` inside WSL. Repo `tester/shop` mirrors
  `/home/dev/repos/shop` (remote `forge`) and has an open demo pull request from
  `pr-demo`.
