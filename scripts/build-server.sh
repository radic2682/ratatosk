#!/usr/bin/env bash
# Builds the static `ratatosk` server (release, musl) for Linux x86_64 and/or
# aarch64 and copies each to app/src-tauri/resources/server/<arch>/ratatosk,
# where the app bundles them from.
#
#   scripts/build-server.sh [--arch x86_64|aarch64|all]   (default: all)
#
# aarch64 is cross-built with Rust's bundled musl CRT and rust-lld, so it needs
# no C cross toolchain, only `rustup target add aarch64-unknown-linux-musl`.
#
# On Linux it runs cargo directly. On Windows (Git Bash) it runs the build
# inside WSL; pick the distro with RATATOSK_WSL_DISTRO (default Ubuntu-24.04).
# The WSL build uses its own target dir (RATATOSK_WSL_TARGET_DIR, default
# /root/ratatosk-target) so it never shares ./target with Windows builds.
set -euo pipefail

ARCH=all
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="${2:-}"; shift 2 ;;
    --arch=*) ARCH="${1#--arch=}"; shift ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in
  x86_64 | aarch64) ARCHES="$ARCH" ;;
  all) ARCHES="x86_64 aarch64" ;;
  *) echo "--arch must be x86_64, aarch64 or all (got: $ARCH)" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RES="$ROOT/app/src-tauri/resources/server"

# Runs inside Linux (natively or in WSL): $1 = repo root, $2 = target dir, rest = arches.
build_linux='
set -euo pipefail
root=$1 target_dir=$2; shift 2
cargo=cargo; command -v cargo >/dev/null 2>&1 || cargo="$HOME/.cargo/bin/cargo"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
for arch in "$@"; do
  target=$arch-unknown-linux-musl
  (cd "$root" && CARGO_TARGET_DIR="$target_dir" "$cargo" build -p ratatosk-server --release --target "$target")
  mkdir -p "$root/app/src-tauri/resources/server/$arch"
  install -m 755 "$target_dir/$target/release/ratatosk" "$root/app/src-tauri/resources/server/$arch/ratatosk"
done
'

case "$(uname -s)" in
  Linux)
    # shellcheck disable=SC2086
    bash -c "$build_linux" build "$ROOT" "${CARGO_TARGET_DIR:-$ROOT/target}" $ARCHES
    ;;
  MINGW* | MSYS* | CYGWIN*)
    DISTRO="${RATATOSK_WSL_DISTRO:-Ubuntu-24.04}"
    WSL_TARGET_DIR="${RATATOSK_WSL_TARGET_DIR:-/root/ratatosk-target}"
    WIN_ROOT="$(cygpath -m "$ROOT")"
    # MSYS would rewrite the Linux paths below into Windows ones
    export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
    WSL_ROOT="$(wsl -d "$DISTRO" -u root -- wslpath -a "$WIN_ROOT" | tr -d '\r')"
    # The script goes over stdin: wsl.exe would expand $vars in a command line.
    # shellcheck disable=SC2086
    printf '%s' "$build_linux" | wsl -d "$DISTRO" -u root -- bash -ls -- "$WSL_ROOT" "$WSL_TARGET_DIR" $ARCHES
    ;;
  *)
    echo "unsupported host: $(uname -s)" >&2
    exit 1
    ;;
esac

for arch in $ARCHES; do
  f="$RES/$arch/ratatosk"
  size=$(wc -c < "$f" | tr -d ' ')
  if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$f" | cut -d' ' -f1)
  else sum=$(shasum -a 256 "$f" | cut -d' ' -f1); fi
  printf '%-8s %9s bytes  sha256 %s  %s\n' "$arch" "$size" "$sum" "$f"
done
