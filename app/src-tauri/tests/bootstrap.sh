#!/bin/bash
# Runs the remote bootstrap script locally with each checksum tool (and none,
# and a wrong checksum) and prints the outcome. Linux/WSL only.
#   cargo run -p ratatosk-app --example smoke -- --print-bootstrap 9.9.9 > /tmp/boot.txt
#   bash app/src-tauri/tests/bootstrap.sh /tmp/boot.txt
set -u
CMD=$(cat "$1"); INNER=${CMD#sh -c \'}; INNER=${INNER%\'}
PAYLOAD=$(mktemp); printf '#!/bin/sh\necho "served $1 umask=$(umask)"\n' > "$PAYLOAD"
SIZE=$(stat -c %s "$PAYLOAD"); SUM=$(sha256sum "$PAYLOAD" | cut -d" " -f1)
run() { # name tools... ; env WRONG=1 for bad sum
  local name=$1; shift
  local bin=$(mktemp -d) home=$(mktemp -d)
  for t in sh head mkdir chmod mv rm uname cat perl "$@"; do p=$(command -v $t) && ln -s "$p" "$bin/$t"; done
  local sum=$SUM; [ "${WRONG:-0}" = 1 ] && sum=0000
  out=$( { printf '%s\n%s\n' "$SIZE" "$sum"; cat "$PAYLOAD"; } | env -i HOME="$home" PATH="$bin" /bin/sh -c "umask 022; $INNER" 2>&1); code=$?
  f="$home/.ratatosk/bin/9.9.9/ratatosk"
  perms=$( [ -e "$f" ] && stat -c %a "$f" || echo none ); tmp=$( ls "$home/.ratatosk/bin/9.9.9/" 2>/dev/null | tr '\n' ' ')
  echo "[$name] exit=$code installed=$perms files=[$tmp] out=$(echo $out | tr '\n' ' ')"
}
run sha256sum sha256sum
run shasum shasum
run openssl openssl
command -v busybox >/dev/null && run busybox busybox || echo "[busybox] not installed in WSL, skipped"
run none
WRONG=1 run wrongsum sha256sum
