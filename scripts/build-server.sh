#!/usr/bin/env bash
# Builds the static `strata` server (x86_64-unknown-linux-musl, release) and
# copies it to app/src-tauri/resources/server/x86_64/strata, where the app
# bundles it from.
#
# On Linux it runs cargo directly. On Windows (Git Bash) it runs the build
# inside WSL; pick the distro with STRATA_WSL_DISTRO (default Ubuntu-24.04).
# The WSL build uses its own target dir (STRATA_WSL_TARGET_DIR, default
# /root/strata-target) so it never shares ./target with Windows builds.
set -euo pipefail

TARGET=x86_64-unknown-linux-musl
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/app/src-tauri/resources/server/x86_64"
mkdir -p "$DEST"

case "$(uname -s)" in
  Linux)
    TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
    (cd "$ROOT" && CARGO_TARGET_DIR="$TARGET_DIR" cargo build -p strata-server --release --target "$TARGET")
    cp "$TARGET_DIR/$TARGET/release/strata" "$DEST/strata"
    ;;
  MINGW* | MSYS* | CYGWIN*)
    DISTRO="${STRATA_WSL_DISTRO:-Ubuntu-24.04}"
    WSL_TARGET_DIR="${STRATA_WSL_TARGET_DIR:-/root/strata-target}"
    WIN_ROOT="$(cygpath -m "$ROOT")"
    # MSYS would rewrite the Linux paths below into Windows ones
    export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
    WSL_ROOT="$(wsl -d "$DISTRO" -u root -- wslpath -a "$WIN_ROOT" | tr -d '\r')"
    wsl -d "$DISTRO" -u root -- bash -lc "
      set -euo pipefail
      cd '$WSL_ROOT'
      CARGO_TARGET_DIR='$WSL_TARGET_DIR' \"\$HOME/.cargo/bin/cargo\" build -p strata-server --release --target $TARGET
      install -m 755 '$WSL_TARGET_DIR/$TARGET/release/strata' '$WSL_ROOT/app/src-tauri/resources/server/x86_64/strata'
    "
    ;;
  *)
    echo "unsupported host: $(uname -s)" >&2
    exit 1
    ;;
esac

ls -l "$DEST/strata"
