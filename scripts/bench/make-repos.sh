#!/usr/bin/env bash
# Generates the synthetic repositories the performance benchmarks use
# (docs/design/performance.md). Linux only; needs git and python3.
#
#   scripts/bench/make-repos.sh [dir]        (default: /root/bench)
#
#   <dir>/synth   300k commits: a main line with overlapping topic branches
#                 merged back (up to ~6 lanes), 1500 tags, 1200 branches
#   <dir>/wide    100k tracked files in 1000 directories, a 400k-line file
#                 with every 10th line changed in the work tree, an ignored
#                 node_modules/ entry in .gitignore
#
# Repositories that already exist are left alone; delete one to regenerate it.
set -euo pipefail

DIR="${1:-/root/bench}"
mkdir -p "$DIR"
export GIT_AUTHOR_NAME="Bench Author" GIT_AUTHOR_EMAIL="bench@example.com"
export GIT_COMMITTER_NAME="Bench Author" GIT_COMMITTER_EMAIL="bench@example.com"

if [ ! -d "$DIR/synth" ]; then
  echo "generating $DIR/synth ..."
  git init -q -b main "$DIR/synth"
  python3 - <<'PY' | git -C "$DIR/synth" fast-import --quiet
import sys
out = sys.stdout.buffer
w = out.write
N = 300_000
t = 1_500_000_000
mark = 0
names = ["Ada Lovelace", "Alan Turing", "Grace Hopper", "Edsger Dijkstra", "Barbara Liskov",
         "Donald Knuth", "Ken Thompson", "Dennis Ritchie", "Margaret Hamilton", "John Backus"]

def commit(ref, parents, msg, path):
    global mark, t
    mark += 1
    t += 37
    who = names[mark % len(names)]
    email = who.lower().replace(" ", ".") + "@example.com"
    body = msg.encode()
    data = f"line {mark}\n".encode()
    w(f"commit {ref}\nmark :{mark}\n".encode())
    w(f"author {who} <{email}> {t} +0000\ncommitter {who} <{email}> {t} +0000\n".encode())
    w(f"data {len(body)}\n".encode() + body + b"\n")
    if parents:
        w(f"from :{parents[0]}\n".encode())
        for p in parents[1:]:
            w(f"merge :{p}\n".encode())
    w(f"M 644 inline {path}\ndata {len(data)}\n".encode() + data + b"\n")
    return mark

main = None
topics = []          # [tip_mark, remaining, name]
made = 0
tags = []
branch_tips = []
k = 0
while made < N:
    k += 1
    # start a topic every 7 main commits; it lives 3-20 main commits
    if k % 7 == 0 and main is not None:
        topics.append([main, 3 + (k * 13) % 18, f"topic/{k}"])
    for tp in topics:
        tp[0] = commit("refs/heads/" + tp[2], [tp[0]],
                       f"{tp[2]}: change number {made}\n\nSome body text for the commit.",
                       f"src/{tp[2].replace('/', '_')}/f{made % 50}.txt")
        made += 1
        tp[1] -= 1
    done = [tp for tp in topics if tp[1] <= 0]
    topics = [tp for tp in topics if tp[1] > 0]
    parents = [main] if main is not None else []
    for tp in done:
        parents.append(tp[0])
        if len(branch_tips) < 1200 and k % 3 == 0:
            branch_tips.append((tp[2], tp[0]))
    msg = (f"Merge {', '.join(tp[2] for tp in done)}" if done
           else f"main: change number {made}\n\nLonger description of the change.")
    main = commit("refs/heads/main", parents, msg, f"core/m{made % 2000}.txt")
    made += 1
    if made % 200 < 1 + len(done) and len(tags) < 1500:
        tags.append((f"v{len(tags) // 100}.{len(tags) % 100}", main))
for name, m in branch_tips:
    w(f"reset refs/heads/{name}\nfrom :{m}\n\n".encode())
for name, m in tags:
    w(f"reset refs/tags/{name}\nfrom :{m}\n\n".encode())
PY
  git -C "$DIR/synth" checkout -q -f main
  git -C "$DIR/synth" gc -q
  echo "synth: $(git -C "$DIR/synth" rev-list --all --count) commits, $(git -C "$DIR/synth" for-each-ref | wc -l) refs"
fi

if [ ! -d "$DIR/wide" ]; then
  echo "generating $DIR/wide ..."
  git init -q -b main "$DIR/wide"
  cd "$DIR/wide"
  python3 - <<'PY'
import os
for d in range(1000):
    os.makedirs(f"pkg{d:04}", exist_ok=True)
    for f in range(100):
        with open(f"pkg{d:04}/file{f:03}.txt", "w") as fh:
            fh.write(f"package {d} file {f}\n")
with open("huge.txt", "w") as fh:
    for i in range(400_000):
        fh.write(f"line {i} of a big generated file with some text\n")
with open(".gitignore", "w") as fh:
    fh.write("node_modules/\n")
PY
  git add -A
  git commit -q -m "100k files"
  python3 - <<'PY'
lines = open("huge.txt").read().splitlines(True)
for i in range(0, len(lines), 10):
    lines[i] = lines[i].replace("big", "BIG")
open("huge.txt", "w").write("".join(lines))
PY
  echo "wide: $(git ls-files | wc -l) files"
fi
