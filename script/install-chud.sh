#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${CHUD_INSTALL_DIR:-$HOME/.local/bin}"
DIST_DIR="$REPO_ROOT/packages/cli/dist"
FORCE=false

for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=true ;;
    -h|--help)
      echo "Usage: script/install-chud.sh [--force]"
      echo "Installs the standalone chud binary into \$CHUD_INSTALL_DIR (default: ~/.local/bin)"
      echo "without touching OpenCode, shell profiles, or unrelated chud executables."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$INSTALL_DIR" || "$INSTALL_DIR" == "/" ]]; then
  echo "Refusing unsafe installation destination: '$INSTALL_DIR'" >&2
  exit 1
fi

# Passively inspect an existing target file for Chud Code markers without executing unverified binaries.
is_chud_binary() {
  local bin="$1"
  [[ -f "$bin" && ! -L "$bin" && -x "$bin" ]] \
    && LC_ALL=C grep -aq "Chud Code" "$bin" \
    && LC_ALL=C grep -aq "chud-code" "$bin"
}

TARGET_BIN="$INSTALL_DIR/chud"

# Refuse symlinks or hardlinks into OpenCode unless explicitly forced.
if [[ -L "$TARGET_BIN" ]] || { [[ -e "$TARGET_BIN" && -e "$INSTALL_DIR/opencode" ]] && [[ "$TARGET_BIN" -ef "$INSTALL_DIR/opencode" ]]; }; then
  if [[ "$FORCE" != "true" ]]; then
    echo "Refusing to replace '$TARGET_BIN' because it is a link or shares an inode with opencode (pass --force to override)." >&2
    exit 1
  fi
fi

# Refuse overwriting an unrelated regular file, directory, or executable named `chud` unless --force is passed.
if [[ -e "$TARGET_BIN" && ! -L "$TARGET_BIN" ]]; then
  if [[ -d "$TARGET_BIN" ]]; then
    echo "Refusing to overwrite directory '$TARGET_BIN'." >&2
    exit 1
  fi
  if [[ "$FORCE" != "true" ]] && ! is_chud_binary "$TARGET_BIN"; then
    echo "Refusing to overwrite existing '$TARGET_BIN' because it is not recognized as Chud Code (pass --force to replace)." >&2
    exit 1
  fi
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

TARGET="chud-${OS}-${ARCH}"
BINARY="$DIST_DIR/$TARGET/bin/chud"

if [[ ! -x "$BINARY" ]]; then
  echo "Built binary not found at $BINARY; building Chud Code for ${OS}-${ARCH}..."
  (cd "$REPO_ROOT" && bun run chud:build)
fi

if [[ ! -x "$BINARY" ]]; then
  echo "Build did not produce executable at $BINARY" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
TMP_BIN=""
cleanup() {
  if [[ -n "${TMP_BIN:-}" && -e "$TMP_BIN" ]]; then
    rm -f "$TMP_BIN"
  fi
}
trap cleanup EXIT

TMP_BIN="$(mktemp "$INSTALL_DIR/.chud.install.XXXXXX")"
install -m 0755 "$BINARY" "$TMP_BIN"
mv -f "$TMP_BIN" "$TARGET_BIN"
TMP_BIN=""

echo "Installed chud -> $TARGET_BIN"
"$TARGET_BIN" --version

if [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
  echo ""
  echo "Note: $INSTALL_DIR is not currently on your PATH."
  echo "Add the following line to your shell profile if needed:"
  echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
fi
