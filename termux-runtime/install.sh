#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for Antigravity Android (Termux native runtime)

AGY_VERSION_TARGET="${AGY_VERSION_TARGET:-1.6.5}"
AGY_TARBALL_URL="https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.5-6320729260687360/android-arm/cli_android_arm64.tar.gz"
AGY_TARBALL_SHA512="577e25db394af3a7a87f489aff22f2998539c12ba151797c0ea6ce9a121f25ce0710de18bb636eaef5a670e06751bb712dd6754d5c414bc784f24d6653b63bca"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
INSTALL_DIR="${AGY_ANDROID_HOME:-$HOME/antigravity-android}"
LOCAL_BIN="$HOME/.local/bin"
AGY_BIN="$LOCAL_BIN/agy"
TERMUX_DIR="$HOME/.termux"
TERMUX_PROPS="$TERMUX_DIR/termux.properties"

SKIP_DOWNLOAD=0
FORCE_DOWNLOAD=0
SKIP_PKG=0

for arg in "$@"; do
  case "$arg" in
    --skip-download) SKIP_DOWNLOAD=1 ;;
    --force-download) FORCE_DOWNLOAD=1 ;;
    --skip-pkg) SKIP_PKG=1 ;;
    -h|--help)
      cat <<EOF
Usage: install.sh [options]

Options:
  --skip-download   Skip downloading/verifying the agy binary
  --force-download  Re-download and verify agy even if v${AGY_VERSION_TARGET} is present
  --skip-pkg        Skip automatic 'pkg install' check on Termux
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [ "${AGY_SKIP_DOWNLOAD:-0}" = "1" ]; then
  SKIP_DOWNLOAD=1
fi

log() {
  printf '[antigravity-install] %s\n' "$*"
}

warn() {
  printf '[antigravity-install] WARNING: %s\n' "$*" >&2
}

install_termux_packages() {
  if [ "$SKIP_PKG" -eq 1 ] || ! command -v pkg >/dev/null 2>&1; then
    return 0
  fi

  local missing=()
  command -v node >/dev/null 2>&1 || missing+=("nodejs")
  command -v python3 >/dev/null 2>&1 || missing+=("python")
  command -v curl >/dev/null 2>&1 || missing+=("curl")
  command -v tar >/dev/null 2>&1 || missing+=("tar")
  command -v git >/dev/null 2>&1 || missing+=("git")

  if [ "${#missing[@]}" -gt 0 ]; then
    log "Installing missing Termux packages: ${missing[*]}"
    pkg update -y || true
    pkg install -y "${missing[@]}"
  fi
}

compute_sha512() {
  local file="$1"
  if command -v sha512sum >/dev/null 2>&1; then
    sha512sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 512 "$file" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import hashlib, sys
h = hashlib.sha512()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1048576), b""):
        h.update(chunk)
print(h.hexdigest())
' "$file"
  else
    echo "Error: no SHA-512 tool found (sha512sum, shasum, or python3)" >&2
    return 1
  fi
}

install_agy_binary() {
  mkdir -p "$LOCAL_BIN"
  if [ "$SKIP_DOWNLOAD" -eq 1 ]; then
    log "Skipping agy binary download (--skip-download)"
    return 0
  fi

  local current_ver=""
  if [ -x "$AGY_BIN" ]; then
    current_ver=$("$AGY_BIN" --version 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)
  fi

  if [ "$FORCE_DOWNLOAD" -eq 0 ] && [ "$current_ver" = "$AGY_VERSION_TARGET" ]; then
    log "agy v${AGY_VERSION_TARGET} already installed at $AGY_BIN"
    return 0
  fi

  local os_tag
  os_tag=$(uname -o 2>/dev/null || uname -s)
  local arch_tag
  arch_tag=$(uname -m)
  if [ "$os_tag" != "Android" ] || { [ "$arch_tag" != "aarch64" ] && [ "$arch_tag" != "arm64" ]; }; then
    warn "Official tarball targets Android arm64 (detected os=$os_tag arch=$arch_tag). Continuing download/verify..."
  fi

  local tmp_dir
  tmp_dir=$(mktemp -d)
  trap "rm -rf '$tmp_dir'" RETURN

  local archive="$tmp_dir/cli_android_arm64.tar.gz"
  local extract_dir="$tmp_dir/extract"
  mkdir -p "$extract_dir"

  log "Downloading agy v${AGY_VERSION_TARGET} (android_arm64)..."
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$AGY_TARBALL_URL" -o "$archive"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$archive" "$AGY_TARBALL_URL"
  else
    echo "Error: neither curl nor wget is installed" >&2
    return 1
  fi

  log "Verifying SHA-512 checksum..."
  local actual_sha
  actual_sha=$(compute_sha512 "$archive" | tr '[:upper:]' '[:lower:]')
  if [ "$actual_sha" != "$AGY_TARBALL_SHA512" ]; then
    echo "Error: SHA-512 mismatch!" >&2
    echo "  Expected: $AGY_TARBALL_SHA512" >&2
    echo "  Actual:   $actual_sha" >&2
    return 1
  fi

  tar -xzf "$archive" -C "$extract_dir"

  local candidate=""
  for name in antigravity agy; do
    if [ -f "$extract_dir/$name" ]; then
      candidate="$extract_dir/$name"
      break
    fi
  done
  if [ -z "$candidate" ]; then
    candidate=$(find "$extract_dir" -type f \( -name 'antigravity' -o -name 'agy' \) | head -n 1 || true)
  fi
  if [ -z "$candidate" ]; then
    candidate=$(find "$extract_dir" -type f -perm -u+x | head -n 1 || true)
  fi
  if [ -z "$candidate" ] || [ ! -f "$candidate" ]; then
    echo "Error: could not locate agy binary in extracted archive" >&2
    return 1
  fi

  local staging="$AGY_BIN.tmp.$$"
  cp -f "$candidate" "$staging"
  chmod 755 "$staging"
  mv -f "$staging" "$AGY_BIN"
  log "Installed agy to $AGY_BIN"
}

install_xdg_open_wrapper() {
  mkdir -p "$LOCAL_BIN"
  local wrapper="$LOCAL_BIN/xdg-open"
  cat > "$wrapper" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

# Smart xdg-open wrapper for Termux on Android 17+:
# Android drops TermuxOpenReceiver broadcasts triggered by termux-open for URLs,
# so route http(s):// links through termux-open-url (which uses `am start`).

target="${1:-}"
if [ -z "$target" ]; then
  echo "Usage: xdg-open <url-or-path>" >&2
  exit 2
fi

case "$target" in
  http://*|https://*)
    if [ -x /data/data/com.termux/files/usr/bin/termux-open-url ]; then
      exec /data/data/com.termux/files/usr/bin/termux-open-url "$target"
    elif command -v termux-open-url >/dev/null 2>&1; then
      exec termux-open-url "$target"
    elif command -v am >/dev/null 2>&1; then
      exec am start --user "${TERMUX__USER_ID:-0}" -a android.intent.action.VIEW -d "$target"
    elif [ "$(uname -s)" = "Darwin" ]; then
      exec open "$target"
    fi
    ;;
esac

if [ -x /data/data/com.termux/files/usr/bin/termux-open ]; then
  exec /data/data/com.termux/files/usr/bin/termux-open "$@"
elif command -v termux-open >/dev/null 2>&1; then
  exec termux-open "$@"
elif [ "$(uname -s)" = "Darwin" ]; then
  exec open "$@"
elif [ -x /usr/bin/xdg-open ]; then
  exec /usr/bin/xdg-open "$@"
fi

echo "Error: no opener available for $target" >&2
exit 1
EOF
  chmod 755 "$wrapper"
  if command -v termux-fix-shebang >/dev/null 2>&1; then
    termux-fix-shebang "$wrapper" >/dev/null 2>&1 || true
  fi
  log "Installed smart xdg-open wrapper at $wrapper"
}

ensure_shell_rc_block() {
  local rc_file="$1"
  local begin_marker="# >>> antigravity-android >>>"
  local end_marker="# <<< antigravity-android <<<"

  touch "$rc_file"
  local tmp_rc
  tmp_rc=$(mktemp)

  awk -v begin="$begin_marker" -v end="$end_marker" '
    $0 == begin { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip { print }
  ' "$rc_file" > "$tmp_rc"

  if [ -s "$tmp_rc" ] && [ -n "$(tail -c 1 "$tmp_rc" 2>/dev/null || true)" ]; then
    printf '\n' >> "$tmp_rc"
  fi

  cat >> "$tmp_rc" <<'EOF'
# >>> antigravity-android >>>
export PATH="$HOME/.local/bin:$PATH"
export GOMEMLIMIT="${GOMEMLIMIT:-1536MiB}"
export NODE_OPTIONS="${NODE_OPTIONS:---dns-result-order=ipv4first}"
export AGY_CLI_DISABLE_AUTO_UPDATE="${AGY_CLI_DISABLE_AUTO_UPDATE:-true}"
# <<< antigravity-android <<<
EOF

  mv -f "$tmp_rc" "$rc_file"
  log "Updated PATH block in $rc_file"
}

ensure_termux_properties() {
  mkdir -p "$TERMUX_DIR"
  if [ ! -f "$TERMUX_PROPS" ]; then
    printf 'allow-external-apps = true\n' > "$TERMUX_PROPS"
    log "Created $TERMUX_PROPS with allow-external-apps = true"
    return 0
  fi

  local tmp_props
  tmp_props=$(mktemp)
  awk '
    BEGIN { found = 0 }
    /^[[:space:]]*#?[[:space:]]*allow-external-apps[[:space:]]*=/ {
      if (!found) {
        print "allow-external-apps = true"
        found = 1
      }
      next
    }
    { print }
    END {
      if (!found) {
        print "allow-external-apps = true"
      }
    }
  ' "$TERMUX_PROPS" > "$tmp_props"

  mv -f "$tmp_props" "$TERMUX_PROPS"
  log "Ensured allow-external-apps = true in $TERMUX_PROPS"
}

install_runtime_files() {
  mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/public" "$INSTALL_DIR/run" "$INSTALL_DIR/logs" "$LOCAL_BIN"

  local src_real dst_real
  src_real=$(cd "$SCRIPT_DIR" && pwd -P)
  dst_real=$(cd "$INSTALL_DIR" && pwd -P)

  if [ "$src_real" != "$dst_real" ]; then
    cp -f "$SCRIPT_DIR/bin/agy-android" "$INSTALL_DIR/bin/agy-android"
    cp -f "$SCRIPT_DIR/bridge-server.mjs" "$INSTALL_DIR/bridge-server.mjs"
    cp -f "$SCRIPT_DIR/pty_helper.py" "$INSTALL_DIR/pty_helper.py"
    [ -f "$SCRIPT_DIR/proot-antigravity.sh" ] && cp -f "$SCRIPT_DIR/proot-antigravity.sh" "$INSTALL_DIR/proot-antigravity.sh"
    [ -f "$SCRIPT_DIR/test-bridge.mjs" ] && cp -f "$SCRIPT_DIR/test-bridge.mjs" "$INSTALL_DIR/test-bridge.mjs"

    if [ -d "$SCRIPT_DIR/public" ]; then
      cp -Rf "$SCRIPT_DIR/public/." "$INSTALL_DIR/public/"
    fi
    log "Copied runtime files to $INSTALL_DIR"
  else
    log "Runtime source already resides at $INSTALL_DIR"
  fi

  chmod 755 "$INSTALL_DIR/bin/agy-android" "$INSTALL_DIR/pty_helper.py"
  chmod 644 "$INSTALL_DIR/bridge-server.mjs"
  [ -f "$INSTALL_DIR/proot-antigravity.sh" ] && chmod 755 "$INSTALL_DIR/proot-antigravity.sh"

  if command -v termux-fix-shebang >/dev/null 2>&1; then
    termux-fix-shebang "$INSTALL_DIR/bin/agy-android" >/dev/null 2>&1 || true
    termux-fix-shebang "$INSTALL_DIR/pty_helper.py" >/dev/null 2>&1 || true
    [ -f "$INSTALL_DIR/proot-antigravity.sh" ] && termux-fix-shebang "$INSTALL_DIR/proot-antigravity.sh" >/dev/null 2>&1 || true
  fi

  ln -sfn "$INSTALL_DIR/bin/agy-android" "$LOCAL_BIN/agy-android"
  log "Linked $LOCAL_BIN/agy-android -> $INSTALL_DIR/bin/agy-android"
}

main() {
  install_termux_packages
  install_agy_binary
  install_xdg_open_wrapper
  ensure_shell_rc_block "$HOME/.zshrc"
  ensure_shell_rc_block "$HOME/.bashrc"
  ensure_termux_properties
  install_runtime_files

  if command -v termux-reload-settings >/dev/null 2>&1; then
    termux-reload-settings >/dev/null 2>&1 || true
  fi

  echo ""
  echo "Antigravity Android runtime installed successfully."
  echo "  Runtime dir: $INSTALL_DIR"
  echo "  CLI link:    $LOCAL_BIN/agy-android"
  if [ -x "$AGY_BIN" ]; then
    echo "  agy version: $("$AGY_BIN" --version 2>/dev/null || echo unknown)"
  fi
  echo ""
  echo "Next steps:"
  echo "  source ~/.zshrc   # or restart Termux"
  echo "  agy-android start"
  echo "  agy-android status"
}

main
