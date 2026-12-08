#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${CHUD_INSTALL_DIR:-$HOME/.local/bin}"
TARGET="$INSTALL_DIR/chud"
PURGE=false
FORCE=false

for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=true ;;
    --force|-f) FORCE=true ;;
    -h|--help)
      echo "Usage: script/uninstall-chud.sh [--purge] [--force]"
      echo "Removes the installed Chud Code executable without touching OpenCode or unrelated binaries."
      echo "Pass --purge to also remove Chud Code XDG config/data/cache/state directories."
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

if [[ -e "$TARGET" || -L "$TARGET" ]]; then
  if [[ -d "$TARGET" && ! -L "$TARGET" ]]; then
    echo "Refusing to remove directory '$TARGET'." >&2
    exit 1
  fi
  if [[ "$FORCE" != "true" ]]; then
    if [[ -L "$TARGET" ]] || { [[ -e "$INSTALL_DIR/opencode" ]] && [[ "$TARGET" -ef "$INSTALL_DIR/opencode" ]]; }; then
      echo "Refusing to remove '$TARGET' because it is a symlink or shares an inode with opencode (pass --force to remove)." >&2
      exit 1
    fi
    if ! is_chud_binary "$TARGET"; then
      echo "Refusing to remove '$TARGET' because it is not recognized as Chud Code (pass --force to remove)." >&2
      exit 1
    fi
  fi
  rm -f "$TARGET"
  echo "Removed $TARGET"
else
  echo "No chud binary found at $TARGET"
fi

if [[ "$PURGE" == "true" ]]; then
  XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
  XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
  XDG_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}"
  XDG_STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
  for base in "$XDG_CONFIG" "$XDG_DATA" "$XDG_CACHE" "$XDG_STATE"; do
    if [[ -z "$base" || "$base" != /* || "$base" == "/" ]]; then
      echo "Skipping unsafe XDG base path: '$base'" >&2
      continue
    fi
    dir="${base%/}/chud-code"
    if [[ -L "$dir" ]]; then
      rm -f "$dir"
      echo "Removed symlink $dir"
    elif [[ -d "$dir" ]]; then
      rm -rf "$dir"
      echo "Removed $dir"
    fi
  done
else
  echo "Preserved Chud Code config, sessions, and state under XDG chud-code directories (pass --purge to remove)."
fi
