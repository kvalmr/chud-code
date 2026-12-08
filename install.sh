#!/usr/bin/env bash
# Chud Code — Cross-Platform User-Local Installer (Linux & macOS)
# Installs the standalone `chud` executable into ~/.local/bin (or --install-dir)
# after mandatory SHA-256 verification and archive traversal/symlink validation.
# Never requires root/sudo, never modifies shell rc files, and never touches OpenCode.

set -euo pipefail

DEFAULT_REPO="kvalmr/chud-code"
REPO="${CHUD_GITHUB_REPO:-$DEFAULT_REPO}"
BASE_URL="${CHUD_RELEASE_BASE_URL:-}"
VERSION="${CHUD_VERSION:-latest}"
INSTALL_DIR="${CHUD_INSTALL_DIR:-$HOME/.local/bin}"
ARCHIVE_PATH=""
CHECKSUM_FILE=""
FORCE=false

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --version <ver>         Release version to install (e.g. 0.2.0, v0.2.0-rc7, or latest)
  --repo <owner/name>     GitHub repository slug (or set CHUD_GITHUB_REPO)
  --base-url <https-url>  Explicit HTTPS base URL hosting release archives and SHA256SUMS
  --archive <file>        Install from a pre-downloaded .tar.gz archive
  --checksum-file <file>  SHA256SUMS or .sha256 file to verify --archive against
  --install-dir <dir>     Destination directory (default: ~/.local/bin)
  --force, -f             Replace an existing non-Chud file or link at <install-dir>/chud
  --yes, -y               Non-interactive confirmation flag (accepted for CI/script compatibility)
  --help, -h              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "Missing value for --version" >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 ]] || { echo "Missing value for --repo" >&2; exit 1; }
      REPO="$2"
      shift 2
      ;;
    --base-url)
      [[ $# -ge 2 ]] || { echo "Missing value for --base-url" >&2; exit 1; }
      BASE_URL="$2"
      shift 2
      ;;
    --archive)
      [[ $# -ge 2 ]] || { echo "Missing value for --archive" >&2; exit 1; }
      ARCHIVE_PATH="$2"
      shift 2
      ;;
    --checksum-file)
      [[ $# -ge 2 ]] || { echo "Missing value for --checksum-file" >&2; exit 1; }
      CHECKSUM_FILE="$2"
      shift 2
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || { echo "Missing value for --install-dir" >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --force|-f)
      FORCE=true
      shift
      ;;
    --yes|-y)
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "$INSTALL_DIR" || "$INSTALL_DIR" == "/" ]]; then
  echo "Refusing unsafe installation directory: '$INSTALL_DIR'" >&2
  exit 1
fi

detect_platform() {
  local raw_os raw_arch os arch
  raw_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$raw_os" in
    linux) os="linux" ;;
    darwin) os="darwin" ;;
    *)
      echo "Unsupported operating system: $raw_os (use install.ps1 on native Windows)" >&2
      exit 1
      ;;
  esac

  raw_arch="$(uname -m)"
  case "$raw_arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *)
      echo "Unsupported CPU architecture: $raw_arch" >&2
      exit 1
      ;;
  esac

  printf '%s-%s' "$os" "$arch"
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    echo "No SHA-256 tool found (expected sha256sum, shasum, or openssl)." >&2
    exit 1
  fi
}

extract_expected_sha256() {
  local sum_file="$1"
  local archive_basename="$2"
  local match=""
  # Match `<64-hex>  <basename>` or `<64-hex> *<basename>` first
  match="$(awk -v target="$archive_basename" '
    NF >= 2 {
      file = $2
      sub(/^\*/, "", file)
      sub(/^\.\//, "", file)
      if (file == target && $1 ~ /^[0-9A-Fa-f]{64}$/) {
        print tolower($1)
        exit
      }
    }
  ' "$sum_file")"
  if [[ -z "$match" ]]; then
    # Single-artifact .sha256 file fallback (only when file has a single line with no mismatched filename)
    match="$(awk '
      NR == 1 && NF == 1 && $1 ~ /^[0-9A-Fa-f]{64}$/ {
        print tolower($1)
      }
    ' "$sum_file")"
  fi
  printf '%s' "$match"
}

assert_https_url() {
  local url="$1"
  if [[ "$url" != https://* ]]; then
    echo "Refusing insecure non-HTTPS download URL: $url" >&2
    exit 1
  fi
}

is_chud_binary() {
  local bin="$1"
  [[ -f "$bin" && ! -L "$bin" && -x "$bin" ]] \
    && LC_ALL=C grep -aq "Chud Code" "$bin" \
    && LC_ALL=C grep -aq "chud-code" "$bin"
}

validate_tar_archive() {
  local archive="$1"
  local entries
  entries="$(tar -tzf "$archive")"
  if [[ -z "$entries" ]]; then
    echo "Release archive '$archive' is empty." >&2
    exit 1
  fi
  local has_chud=false
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    if [[ "$entry" == /* || "$entry" == *".."* ]]; then
      echo "Refusing archive with unsafe path traversal entry: '$entry'" >&2
      exit 1
    fi
    local clean="${entry#./}"
    case "$clean" in
      chud) has_chud=true ;;
      LICENSE|NOTICE|README.md) ;;
      *)
        echo "Refusing archive containing unexpected entry: '$entry'" >&2
        exit 1
        ;;
    esac
  done <<< "$entries"

  if [[ "$has_chud" != "true" ]]; then
    echo "Release archive '$archive' does not contain top-level 'chud' executable." >&2
    exit 1
  fi

  # Reject symbolic or hard links inside tar listing
  local verbose_listing
  verbose_listing="$(tar -tvzf "$archive")"
  if printf '%s\n' "$verbose_listing" | LC_ALL=C grep -Eq '^[lh]'; then
    echo "Refusing archive containing symbolic or hard links." >&2
    exit 1
  fi
}

TARGET_BIN="$INSTALL_DIR/chud"

# Pre-flight destination safety check (passive inspection only — never executes existing target)
if [[ -L "$TARGET_BIN" ]] || { [[ -e "$TARGET_BIN" && -e "$INSTALL_DIR/opencode" ]] && [[ "$TARGET_BIN" -ef "$INSTALL_DIR/opencode" ]]; }; then
  if [[ "$FORCE" != "true" ]]; then
    echo "Refusing to replace '$TARGET_BIN' because it is a symlink or shares an inode with opencode (pass --force to override)." >&2
    exit 1
  fi
fi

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

PLATFORM="$(detect_platform)"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/chud-install.XXXXXX")"
TMP_BIN=""
cleanup() {
  if [[ -n "${TMP_BIN:-}" && -e "$TMP_BIN" ]]; then
    rm -f "$TMP_BIN"
  fi
  if [[ -n "${WORK_DIR:-}" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

if [[ -n "$ARCHIVE_PATH" ]]; then
  if [[ ! -f "$ARCHIVE_PATH" ]]; then
    echo "Archive not found: $ARCHIVE_PATH" >&2
    exit 1
  fi
  ARCHIVE_BASENAME="$(basename "$ARCHIVE_PATH")"
  LOCAL_ARCHIVE="$ARCHIVE_PATH"
  if [[ -z "$CHECKSUM_FILE" ]]; then
    if [[ -f "${ARCHIVE_PATH%.tar.gz}.sha256" ]]; then
      CHECKSUM_FILE="${ARCHIVE_PATH%.tar.gz}.sha256"
    elif [[ -f "$(dirname "$ARCHIVE_PATH")/SHA256SUMS" ]]; then
      CHECKSUM_FILE="$(dirname "$ARCHIVE_PATH")/SHA256SUMS"
    else
      echo "Checksum file required: pass --checksum-file <SHA256SUMS> or place SHA256SUMS alongside $ARCHIVE_BASENAME." >&2
      exit 1
    fi
  fi
  if [[ ! -f "$CHECKSUM_FILE" ]]; then
    echo "Checksum file not found: $CHECKSUM_FILE" >&2
    exit 1
  fi
  LOCAL_CHECKSUM="$CHECKSUM_FILE"
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "curl is required to download Chud Code release artifacts." >&2
    exit 1
  fi

  if [[ -z "$BASE_URL" ]]; then
    if [[ -z "$REPO" ]]; then
      echo "Specify --repo <owner/chud-code> (or CHUD_GITHUB_REPO) or --archive <path-to-tar.gz>." >&2
      exit 1
    fi
    if [[ ! "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
      echo "Invalid GitHub repository slug: '$REPO'" >&2
      exit 1
    fi
    if [[ "$VERSION" == "latest" ]]; then
      API_URL="https://api.github.com/repos/${REPO}/releases/latest"
      assert_https_url "$API_URL"
      TAG="$(curl -fsSL "$API_URL" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
      if [[ -z "$TAG" ]]; then
        echo "Could not resolve latest release tag from $API_URL (for prereleases, pass --version v0.2.0-rc7)." >&2
        exit 1
      fi
    else
      case "$VERSION" in
        v*) TAG="$VERSION" ;;
        *) TAG="v$VERSION" ;;
      esac
    fi
    if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._]+)?$ ]]; then
      echo "Invalid release tag format: '$TAG'" >&2
      exit 1
    fi
    VER_NUM="${TAG#v}"
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  else
    BASE_URL="${BASE_URL%/}"
    if [[ "$VERSION" == "latest" ]]; then
      echo "--version <X.Y.Z> is required when using --base-url." >&2
      exit 1
    fi
    VER_NUM="${VERSION#v}"
    if [[ ! "$VER_NUM" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._]+)?$ ]]; then
      echo "Invalid version format: '$VERSION'" >&2
      exit 1
    fi
  fi

  assert_https_url "$BASE_URL"
  ARCHIVE_BASENAME="chud-${VER_NUM}-${PLATFORM}.tar.gz"
  ARCHIVE_URL="${BASE_URL}/${ARCHIVE_BASENAME}"
  SUMS_URL="${BASE_URL}/SHA256SUMS"
  SINGLE_SUM_URL="${BASE_URL}/chud-${VER_NUM}-${PLATFORM}.sha256"

  assert_https_url "$ARCHIVE_URL"
  LOCAL_ARCHIVE="$WORK_DIR/$ARCHIVE_BASENAME"
  LOCAL_CHECKSUM="$WORK_DIR/SHA256SUMS"

  echo "Downloading ${ARCHIVE_BASENAME}..."
  curl -fL --proto '=https' --tlsv1.2 -sS "$ARCHIVE_URL" -o "$LOCAL_ARCHIVE"

  if ! curl -fL --proto '=https' --tlsv1.2 -sS "$SUMS_URL" -o "$LOCAL_CHECKSUM" 2>/dev/null; then
    assert_https_url "$SINGLE_SUM_URL"
    curl -fL --proto '=https' --tlsv1.2 -sS "$SINGLE_SUM_URL" -o "$LOCAL_CHECKSUM"
  fi
fi

EXPECTED_SHA="$(extract_expected_sha256 "$LOCAL_CHECKSUM" "$ARCHIVE_BASENAME")"
if [[ -z "$EXPECTED_SHA" ]]; then
  echo "Could not find SHA-256 entry for '$ARCHIVE_BASENAME' in '$LOCAL_CHECKSUM'." >&2
  exit 1
fi

ACTUAL_SHA="$(compute_sha256 "$LOCAL_ARCHIVE")"
if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
  echo "SHA-256 verification FAILED for '$ARCHIVE_BASENAME'!" >&2
  echo "  Expected: $EXPECTED_SHA" >&2
  echo "  Actual:   $ACTUAL_SHA" >&2
  exit 1
fi
echo "Verified SHA-256: $ACTUAL_SHA"

validate_tar_archive "$LOCAL_ARCHIVE"

EXTRACT_DIR="$WORK_DIR/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$LOCAL_ARCHIVE" -C "$EXTRACT_DIR"

EXTRACTED_BIN="$EXTRACT_DIR/chud"
if [[ ! -f "$EXTRACTED_BIN" || -L "$EXTRACTED_BIN" ]]; then
  echo "Extracted binary is missing or unsafe." >&2
  exit 1
fi

chmod 0755 "$EXTRACTED_BIN"
if ! is_chud_binary "$EXTRACTED_BIN"; then
  echo "Extracted executable failed passive Chud Code identity check." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
TMP_BIN="$(mktemp "$INSTALL_DIR/.chud.install.XXXXXX")"
cp "$EXTRACTED_BIN" "$TMP_BIN"
chmod 0755 "$TMP_BIN"
mv -f "$TMP_BIN" "$TARGET_BIN"
TMP_BIN=""

echo "Installed Chud Code -> $TARGET_BIN"
"$TARGET_BIN" --version

if [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
  echo ""
  echo "Note: $INSTALL_DIR is not currently on your PATH."
  echo "Add it to your shell configuration if needed:"
  echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
fi
