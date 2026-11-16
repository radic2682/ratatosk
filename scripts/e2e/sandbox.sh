#!/usr/bin/env bash
# Builds throwaway repositories for the real-app suite (scripts/e2e/run.mjs) on the WSL test
# server, as user `dev`, under /home/dev/e2e (never touches /home/dev/fixtures or repos):
#
#   sandbox.sh reset              delete /home/dev/e2e
#   sandbox.sh play <name>        /home/dev/e2e/<name> + bare origin /home/dev/e2e/_remotes/<name>.git
#   sandbox.sh conflict <name>    <name> stopped in the middle of `git merge theirs` (story.txt)
#   sandbox.sh rebase <name>      <name> on `topic`, 3 commits ahead of a moved `main`
#   sandbox.sh shop <name>        a clone of the local Forgejo's tester/shop (remote `forge`, public)
#
# `play` layout (fixed author and clock, so ids are stable):
#   main: 6 commits (README.md, src/app.py, notes.txt, img/logo.png), pushed to origin
#   topic: 2 commits off main~1 (pushed), feature: 1 commit off main (local only)
#   tags v1.0 (lightweight, main~2) and v1.1 (annotated, main)
#   work tree: src/app.py modified in two separate hunks, notes.txt modified, new.txt untracked,
#   "space name.txt" untracked, img/logo.png changed (binary)
set -euo pipefail

E=/home/dev/e2e
R=$E/_remotes
export GIT_AUTHOR_NAME="E2E Author" GIT_AUTHOR_EMAIL="author@example.invalid"
export GIT_COMMITTER_NAME="E2E Author" GIT_COMMITTER_EMAIL="author@example.invalid"
T=1767225600 # 2026-01-01
tick() { T=$((T + 3600)); export GIT_AUTHOR_DATE="@$T +0900" GIT_COMMITTER_DATE="@$T +0900"; }
g() { git -c init.defaultBranch=main -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"; }
ci() { tick; g -C "$1" add -A; g -C "$1" commit -q -m "$2"; }
put() { mkdir -p "$(dirname "$1")"; printf '%s' "$2" >"$1"; }
png() { # png <file> <r> <g> <b>: a tiny solid PNG (python3, deterministic)
  python3 - "$@" <<'PY'
import struct, sys, zlib
f, r, g, b = sys.argv[1], *map(int, sys.argv[2:5])
w = h = 8
raw = b"".join(b"\x00" + bytes([r, g, b]) * w for _ in range(h))
def chunk(t, d):
    c = struct.pack(">I", len(d)) + t + d
    return c + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
open(f, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
PY
}

app_py() { # app_py <variant>: 30 lines, variant changes lines 3 and 25
  for i in $(seq 1 30); do
    if [ "$i" = 3 ]; then echo "def head(): return '$1-head'"
    elif [ "$i" = 25 ]; then echo "def tail(): return '$1-tail'"
    else echo "line_$i = $i"; fi
  done
}

play() {
  local d=$E/$1 o=$R/$1.git
  rm -rf "$d" "$o"
  mkdir -p "$R"
  g init -q --bare "$o"
  g init -q "$d"
  g -C "$d" config user.name "E2E Author"
  g -C "$d" config user.email "author@example.invalid"
  g -C "$d" config commit.gpgsign false
  g -C "$d" config pull.rebase false
  put "$d/README.md" $'# play\n\nA sandbox for the Ratatosk real-app suite.\n'
  ci "$d" "Initial commit"
  mkdir -p "$d/src"; app_py base >"$d/src/app.py"; ci "$d" "Add app"
  put "$d/notes.txt" $'one\ntwo\nthree\n'; ci "$d" "Add notes"
  g -C "$d" tag v1.0
  mkdir -p "$d/img"; png "$d/img/logo.png" 200 30 30; ci "$d" "Add logo"
  put "$d/notes.txt" $'one\ntwo\nthree\nfour\n'; ci "$d" "Extend notes"
  g -C "$d" checkout -q -b topic HEAD
  put "$d/topic.txt" $'topic 1\n'; ci "$d" "Topic: first"
  put "$d/topic.txt" $'topic 1\ntopic 2\n'; ci "$d" "Topic: second"
  g -C "$d" checkout -q main
  put "$d/README.md" $'# play\n\nA sandbox for the Ratatosk real-app suite.\n\nMore text.\n'; ci "$d" "Update readme"
  tick; g -C "$d" tag -a v1.1 -m "Release 1.1"
  g -C "$d" remote add origin "$o"
  g -C "$d" push -q -u origin main topic 2>/dev/null
  g -C "$d" push -q origin v1.0 v1.1 2>/dev/null
  g -C "$d" checkout -q -b feature main
  put "$d/feature.txt" $'feature\n'; ci "$d" "Feature work"
  g -C "$d" checkout -q main
  # Work in progress.
  app_py wip >"$d/src/app.py"
  put "$d/notes.txt" $'one\ntwo\nTHREE\nfour\n'
  put "$d/new.txt" $'brand new\n'
  put "$d/space name.txt" $'spaces\n'
  png "$d/img/logo.png" 30 200 30
}

conflict() {
  local d=$E/$1
  rm -rf "$d"
  g init -q "$d"
  g -C "$d" config user.name "E2E Author"
  g -C "$d" config user.email "author@example.invalid"
  seq 1 20 | sed 's/^/line /' >"$d/story.txt"; ci "$d" "Base"
  g -C "$d" checkout -q -b theirs
  sed -i 's/^line 5$/line 5 theirs/; s/^line 15$/line 15 theirs/' "$d/story.txt"; ci "$d" "Theirs"
  g -C "$d" checkout -q main
  sed -i 's/^line 5$/line 5 ours/; s/^line 15$/line 15 ours/' "$d/story.txt"; ci "$d" "Ours"
  tick; g -C "$d" merge -q theirs >/dev/null 2>&1 || true
}

rebase() {
  local d=$E/$1
  rm -rf "$d"
  g init -q "$d"
  g -C "$d" config user.name "E2E Author"
  g -C "$d" config user.email "author@example.invalid"
  put "$d/base.txt" $'base\n'; ci "$d" "Base"
  g -C "$d" checkout -q -b topic
  for i in 1 2 3; do put "$d/t$i.txt" "t$i"$'\n'; ci "$d" "Topic $i"; done
  g -C "$d" checkout -q main
  put "$d/main.txt" $'main moved\n'; ci "$d" "Main moved"
  g -C "$d" checkout -q topic
}

shop() {
  local d=$E/$1
  rm -rf "$d"
  git clone -q -o forge http://localhost:3000/tester/shop.git "$d"
  g -C "$d" config user.name "E2E Author"
  g -C "$d" config user.email "author@example.invalid"
}

mkdir -p "$E"
case "${1:-}" in
  reset) rm -rf "$E"; mkdir -p "$E" ;;
  play) play "$2" ;;
  conflict) conflict "$2" ;;
  rebase) rebase "$2" ;;
  shop) shop "$2" ;;
  *) echo "usage: sandbox.sh reset | play|conflict|rebase|shop <name>" >&2; exit 2 ;;
esac
echo "ok $E/${2:-}"
