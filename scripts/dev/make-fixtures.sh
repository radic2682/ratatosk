#!/usr/bin/env bash
# (Re)creates the test fixtures on the local WSL test server, as user `dev`:
#
#   wsl -d Ubuntu-24.04 -u dev -- bash /mnt/c/<repo>/scripts/dev/make-fixtures.sh
#
# Everything is rebuilt from scratch under /home/dev/fixtures (deleted first).
# Outside it, the script only creates throwaway signing keys for `dev`, once:
# a GPG key labelled "ratatosk test key" in ~/.gnupg (no passphrase) and
# ~/.ssh/ratatosk_test_signing_ed25519{,.pub}. It changes no global git config
# (everything is repo-local) and needs no root. See scripts/dev/FIXTURES.md.
set -euo pipefail

if [ "$(id -un)" != dev ] || [ "$HOME" != /home/dev ]; then
  echo "run as dev: wsl -d Ubuntu-24.04 -u dev -- bash $0" >&2
  exit 1
fi
for tool in git git-lfs gpg ssh-keygen python3; do
  command -v "$tool" >/dev/null || { echo "missing: $tool" >&2; exit 1; }
done

F=/home/dev/fixtures
UP=$F/_upstream   # bare repositories the fixtures clone from / use as submodules
TMP=$F/_tmp       # scratch (removed at the end)
SSH_KEY=$HOME/.ssh/ratatosk_test_signing_ed25519
KEY_LABEL="ratatosk test key"

# Fixed identity and clock: same input, same commit ids (except signed commits).
export GIT_AUTHOR_NAME="Fixture Author" GIT_AUTHOR_EMAIL="author@example.invalid"
export GIT_COMMITTER_NAME="Fixture Author" GIT_COMMITTER_EMAIL="author@example.invalid"
export GIT_CONFIG_NOSYSTEM=1 LC_ALL=C TZ=UTC
unset GIT_DIR GIT_WORK_TREE
T=1767225600 # 2026-01-01T00:00:00Z
tick() {
  T=$((T + 3600))
  export GIT_AUTHOR_DATE="@$T +0000" GIT_COMMITTER_DATE="@$T +0000"
}
tick

# git with the knobs every fixture needs, independent of dev's global config.
g() {
  git -c init.defaultBranch=main -c commit.gpgsign=false -c tag.gpgsign=false \
    -c protocol.file.allow=always -c advice.detachedHead=false -c core.autocrlf=false \
    -c merge.conflictStyle=merge -c pull.rebase=false "$@"
}
# commit -m <msg> in repo $1 (all changes staged first)
ci() {
  local dir=$1 msg=$2
  tick
  g -C "$dir" add -A
  g -C "$dir" commit -q --allow-empty -m "$msg"
}
put() { mkdir -p "$(dirname "$1")"; printf '%s' "$2" >"$1"; }
# png <file> <w> <h> <r> <g> <b>: a small gradient PNG (deterministic bytes)
png() {
  mkdir -p "$(dirname "$1")"
  python3 - "$@" <<'PY'
import struct, sys, zlib
path, w, h, r, g, b = sys.argv[1], *map(int, sys.argv[2:])
rows = b"".join(
    b"\x00" + bytes(c for x in range(w) for c in (r, (g + x * 4) % 256, (b + y * 4) % 256))
    for y in range(h)
)
def chunk(t, d):
    return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
data = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))
open(path, "wb").write(data)
PY
}
new_repo() { g init -q "$1"; }
bare() { g init -q --bare "$UP/$1.git"; }
# a bare upstream with n commits touching README.md; echoes nothing
seed_upstream() {
  local name=$1 n=$2 w=$TMP/seed-$1
  bare "$name"
  new_repo "$w"
  for i in $(seq 1 "$n"); do
    put "$w/README.md" "$name, revision $i
"
    ci "$w" "$name: revision $i"
  done
  g -C "$w" push -q "$UP/$name.git" main
  rm -rf "$w"
}

echo "== cleaning $F"
case "$F" in /home/dev/fixtures) ;; *) exit 1 ;; esac
rm -rf -- "$F"
mkdir -p "$UP" "$TMP"

# ───────────────────────── signing keys (kept between runs) ─────────────────────────

echo "== signing keys"
mkdir -p "$HOME/.gnupg" && chmod 700 "$HOME/.gnupg"
gpg_fpr() {
  gpg --batch --with-colons --list-secret-keys "$KEY_LABEL" 2>/dev/null |
    awk -F: '$1 == "fpr" { print $10; exit }'
}
if [ -z "$(gpg_fpr)" ]; then
  gpg --batch --quiet --pinentry-mode loopback --passphrase '' \
    --quick-gen-key "$KEY_LABEL <dev@example.invalid>" ed25519 sign never
fi
GPG_FPR=$(gpg_fpr)
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
if [ ! -f "$SSH_KEY" ]; then
  ssh-keygen -q -t ed25519 -N '' -C "$KEY_LABEL" -f "$SSH_KEY"
fi

# ───────────────────────── submodules ─────────────────────────

echo "== submodules"
seed_upstream sub-lib 3
seed_upstream sub-theme 3
seed_upstream sub-docs 2
seed_upstream sub-inner 2
# sub-outer has sub-inner as its own submodule (nesting)
bare sub-outer
w=$TMP/seed-outer
new_repo "$w"
put "$w/README.md" "outer
"
g -C "$w" submodule add -q "$UP/sub-inner.git" inner
ci "$w" "outer: add inner"
g -C "$w" push -q "$UP/sub-outer.git" main
rm -rf "$w"

seed_upstream sub-vendor 1
S=$F/submodules
new_repo "$S"
put "$S/README.md" "Superproject with five submodules.
"
ci "$S" "Initial commit"
g -C "$S" submodule add -q "$UP/sub-lib.git" libs/lib
g -C "$S" submodule add -q "$UP/sub-theme.git" theme
g -C "$S" submodule add -q "$UP/sub-docs.git" docs
g -C "$S" submodule add -q "$UP/sub-vendor.git" vendor
g -C "$S" submodule add -q "$UP/sub-outer.git" outer
g -C "$S" submodule update -q --init --recursive
ci "$S" "Add submodules"
# libs/lib: modified (a tracked edit and an untracked file inside)
put "$S/libs/lib/README.md" "sub-lib, edited in place
"
put "$S/libs/lib/scratch.txt" "untracked inside the submodule
"
# theme: out of date (checked out one commit behind what is recorded)
g -C "$S/theme" checkout -q HEAD~1
# docs: uninitialized, its git dir kept in .git/modules, so init works offline
g -C "$S" submodule deinit -q -f docs
# vendor: uninitialized and never cloned; init has to clone a local path, which git
# refuses for submodules by default (protocol.file.allow): tests the error path
g -C "$S" submodule deinit -q -f vendor
rm -rf "$S/.git/modules/vendor"

# ───────────────────────── LFS ─────────────────────────

echo "== lfs"
L=$F/lfs
new_repo "$L"
g -C "$L" lfs install --local >/dev/null
g -C "$L" config lfs.fetchexclude "pointer-only/**"
g -C "$L" lfs track -q "*.png" "*.bin" >/dev/null 2>&1 || g -C "$L" lfs track "*.png" "*.bin" >/dev/null
put "$L/README.md" "Images tracked with Git LFS.
"
ci "$L" "Track images with LFS"
png "$L/images/logo.png" 64 64 200 40 40
png "$L/images/banner.png" 128 32 20 120 200
ci "$L" "Add logo and banner"
png "$L/images/logo.png" 64 64 40 180 60
ci "$L" "Recolor the logo"
# a pointer whose object exists nowhere (fetchexclude keeps it a pointer)
put "$L/pointer-only/huge.bin" "version https://git-lfs.github.com/spec/v1
oid sha256:$(printf 'ratatosk fixture missing object' | sha256sum | cut -c1-64)
size 104857600
"
ci "$L" "Add a pointer-only file (object not available)"
# unstaged: the banner changed in the work tree
png "$L/images/banner.png" 128 32 220 200 20

# ───────────────────────── worktrees ─────────────────────────

echo "== worktrees"
W=$F/worktrees
new_repo "$W/main"
put "$W/main/README.md" "Main worktree.
"
ci "$W/main" "Initial commit"
put "$W/main/app.txt" "v1
"
ci "$W/main" "Add app"
g -C "$W/main" branch feature
g -C "$W/main" branch locked-work
g -C "$W/main" branch gone-work
g -C "$W/main" worktree add -q "$W/wt-feature" feature
put "$W/wt-feature/feature.txt" "work in progress
"
ci "$W/wt-feature" "Feature work"
g -C "$W/main" worktree add -q --detach "$W/wt-detached" HEAD~1
g -C "$W/main" worktree add -q "$W/wt-locked" locked-work
g -C "$W/main" worktree lock --reason "on a removable drive" "$W/wt-locked"
g -C "$W/main" worktree add -q "$W/wt-prunable" gone-work
rm -rf "$W/wt-prunable" # directory gone: prunable

# ───────────────────────── gitflow ─────────────────────────

echo "== gitflow"
G=$F/gitflow
new_repo "$G"
put "$G/VERSION" "1.0.0
"
ci "$G" "Release 1.0.0"
g -C "$G" tag -a 1.0.0 -m "1.0.0"
g -C "$G" checkout -q -b develop
put "$G/src.txt" "base
"
ci "$G" "Start development"
g -C "$G" checkout -q -b release/1.1.0
put "$G/VERSION" "1.1.0
"
ci "$G" "Bump version to 1.1.0"
g -C "$G" checkout -q main
tick
g -C "$G" merge -q --no-ff -m "Merge branch 'release/1.1.0'" release/1.1.0
g -C "$G" tag -a 1.1.0 -m "1.1.0"
g -C "$G" checkout -q develop
tick
g -C "$G" merge -q --no-ff -m "Merge tag '1.1.0' into develop" 1.1.0
g -C "$G" branch -q -d release/1.1.0
# in progress: a feature, a release and a hotfix
g -C "$G" checkout -q -b feature/login develop
put "$G/login.txt" "login form
"
ci "$G" "Add login form"
put "$G/login.txt" "login form
validation
"
ci "$G" "Validate login input"
g -C "$G" checkout -q -b feature/search develop
put "$G/search.txt" "search
"
ci "$G" "Add search"
g -C "$G" checkout -q -b release/1.2.0 develop
put "$G/VERSION" "1.2.0
"
ci "$G" "Bump version to 1.2.0"
g -C "$G" checkout -q -b hotfix/1.1.1 main
put "$G/VERSION" "1.1.1
"
put "$G/fix.txt" "crash fix
"
ci "$G" "Fix crash on start"
g -C "$G" checkout -q feature/login
# the git-flow tool's own config (Ratatosk reads it when ratatosk.flow.* is absent)
g -C "$G" config gitflow.branch.master main
g -C "$G" config gitflow.branch.develop develop
g -C "$G" config gitflow.prefix.feature feature/
g -C "$G" config gitflow.prefix.bugfix bugfix/
g -C "$G" config gitflow.prefix.release release/
g -C "$G" config gitflow.prefix.hotfix hotfix/
g -C "$G" config gitflow.prefix.support support/
g -C "$G" config gitflow.prefix.versiontag ""

# ───────────────────────── signed commits ─────────────────────────

echo "== signed"
SG=$F/signed
new_repo "$SG"
put "$SG/.git/allowed_signers" "author@example.invalid namespaces=\"git\" $(cat "$SSH_KEY.pub")
"
g -C "$SG" config gpg.ssh.allowedSignersFile "$SG/.git/allowed_signers"
put "$SG/a.txt" "unsigned
"
ci "$SG" "Unsigned commit"
tick
put "$SG/b.txt" "gpg
"
g -C "$SG" add -A
g -C "$SG" -c gpg.format=openpgp -c user.signingkey="$GPG_FPR" commit -q -S -m "Signed with the GPG test key (good)"
tick
put "$SG/c.txt" "ssh
"
g -C "$SG" add -A
g -C "$SG" -c gpg.format=ssh -c user.signingkey="$SSH_KEY.pub" commit -q -S -m "Signed with the SSH test key (good)"
# a GPG key dev's keyring does not have: made in a scratch GNUPGHOME, then thrown away
OTHER_GNUPG=$TMP/gnupg-unknown
mkdir -p "$OTHER_GNUPG" && chmod 700 "$OTHER_GNUPG"
GNUPGHOME=$OTHER_GNUPG gpg --batch --quiet --pinentry-mode loopback --passphrase '' \
  --quick-gen-key "unknown signer <unknown@example.invalid>" ed25519 sign never
OTHER_FPR=$(GNUPGHOME=$OTHER_GNUPG gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')
tick
put "$SG/d.txt" "unknown gpg
"
g -C "$SG" add -A
GNUPGHOME=$OTHER_GNUPG g -C "$SG" -c gpg.format=openpgp -c user.signingkey="$OTHER_FPR" commit -q -S -m "Signed by a GPG key nobody here knows"
GNUPGHOME=$OTHER_GNUPG gpgconf --kill gpg-agent 2>/dev/null || true
# an SSH key that is not in the allowed signers file
ssh-keygen -q -t ed25519 -N '' -C "unknown ssh signer" -f "$TMP/unknown_ssh"
tick
put "$SG/e.txt" "unknown ssh
"
g -C "$SG" add -A
g -C "$SG" -c gpg.format=ssh -c user.signingkey="$TMP/unknown_ssh.pub" commit -q -S -m "Signed by an SSH key not in allowed_signers"
put "$SG/f.txt" "unsigned again
"
ci "$SG" "Unsigned commit on top"

# ───────────────────────── rebase --rebase-merges ─────────────────────────

echo "== rebase-merges"
RM=$F/rebase-merges
new_repo "$RM"
put "$RM/base.txt" "base
"
ci "$RM" "Base"
put "$RM/base.txt" "base
main 1
"
ci "$RM" "Main: first change"
g -C "$RM" checkout -q -b topic
put "$RM/topic.txt" "topic 1
"
ci "$RM" "Topic: start"
g -C "$RM" checkout -q -b part-a
put "$RM/a.txt" "a1
"
ci "$RM" "Part A: one"
put "$RM/a.txt" "a1
a2
"
ci "$RM" "Part A: two"
g -C "$RM" checkout -q topic
g -C "$RM" checkout -q -b part-b
put "$RM/b.txt" "b1
"
ci "$RM" "Part B: one"
g -C "$RM" checkout -q topic
tick
g -C "$RM" merge -q --no-ff -m "Merge branch 'part-a' into topic" part-a
put "$RM/topic.txt" "topic 1
topic 2
"
ci "$RM" "Topic: between merges"
tick
g -C "$RM" merge -q --no-ff -m "Merge branch 'part-b' into topic" part-b
put "$RM/topic.txt" "topic 1
topic 2
topic 3
"
ci "$RM" "Topic: after merges"
g -C "$RM" checkout -q main
put "$RM/main.txt" "main moved on
"
ci "$RM" "Main: moved on"
g -C "$RM" checkout -q topic

# ───────────────────────── conflicts (left mid-merge) ─────────────────────────

echo "== conflicts"
lines() { seq 1 40 | sed 's/^/line /'; }

C=$F/conflict-text
new_repo "$C"
lines >"$C/story.txt"
printf 'title = "Base"\ncolor = "blue"\n' >"$C/config.toml"
ci "$C" "Base"
g -C "$C" checkout -q -b theirs
sed -i -e 's/^line 3$/line 3 (theirs)/' -e 's/^line 20$/line 20 (theirs)/' \
  -e 's/^line 38$/line 38 (theirs)/' -e 's/^line 30$/line 30 (theirs only, merges cleanly)/' "$C/story.txt"
printf 'title = "Theirs"\ncolor = "green"\n' >"$C/config.toml"
ci "$C" "Theirs: edit three places"
g -C "$C" checkout -q main
sed -i -e 's/^line 3$/line 3 (ours)/' -e 's/^line 20$/line 20 (ours)\nline 20b (ours, added)/' \
  -e 's/^line 38$/line 38 (ours)/' -e 's/^line 10$/line 10 (ours only, merges cleanly)/' "$C/story.txt"
printf 'title = "Ours"\ncolor = "blue"\n' >"$C/config.toml"
ci "$C" "Ours: edit the same places"
tick
g -C "$C" merge theirs >/dev/null 2>&1 || true

C=$F/conflict-binary
new_repo "$C"
png "$C/icon.png" 32 32 10 10 10
put "$C/notes.txt" "notes
"
ci "$C" "Base icon"
g -C "$C" checkout -q -b theirs
png "$C/icon.png" 32 32 10 200 10
ci "$C" "Theirs: green icon"
g -C "$C" checkout -q main
png "$C/icon.png" 32 32 200 10 10
ci "$C" "Ours: red icon"
tick
g -C "$C" merge theirs >/dev/null 2>&1 || true

C=$F/conflict-delete-modify
new_repo "$C"
put "$C/removed-by-us.txt" "will be deleted on main
"
put "$C/removed-by-them.txt" "will be deleted on theirs
"
put "$C/keep.txt" "keep
"
ci "$C" "Base"
g -C "$C" checkout -q -b theirs
put "$C/removed-by-us.txt" "will be deleted on main
but theirs edited it
"
g -C "$C" rm -q removed-by-them.txt
ci "$C" "Theirs: edit one file, delete the other"
g -C "$C" checkout -q main
g -C "$C" rm -q removed-by-us.txt
put "$C/removed-by-them.txt" "will be deleted on theirs
but ours edited it
"
ci "$C" "Ours: delete one file, edit the other"
tick
g -C "$C" merge theirs >/dev/null 2>&1 || true

# ───────────────────────── index ─────────────────────────

rm -rf "$TMP"
cat >"$F/README.txt" <<EOF
Ratatosk test fixtures, made by scripts/dev/make-fixtures.sh (see scripts/dev/FIXTURES.md).
Rebuilt from scratch on every run: do not keep work here.

submodules/              uninitialized (docs; vendor never cloned), modified (libs/lib), out of date (theme), nested (outer/inner)
lfs/                     LFS images with history, a pointer-only file, an unstaged image change
worktrees/main           worktrees: wt-feature, wt-detached, wt-locked (locked), wt-prunable (gone)
gitflow/                 git-flow config; feature/login, feature/search, release/1.2.0, hotfix/1.1.1
signed/                  GPG good, SSH good, unsigned, unknown GPG key, SSH key not allowed
rebase-merges/           topic with two merges, main moved on (rebase -i --rebase-merges)
conflict-text/           mid-merge: several text hunks in one file + a second file
conflict-binary/         mid-merge: binary (PNG) conflict
conflict-delete-modify/  mid-merge: deleted by us / deleted by them
_upstream/               bare repositories the fixtures use (submodule URLs)

Big history: /home/dev/repos/git (a clone of git itself; not copied here).
Signing keys ("$KEY_LABEL"): GPG $GPG_FPR in ~/.gnupg, SSH $SSH_KEY.pub
EOF
echo "== done: $F"
