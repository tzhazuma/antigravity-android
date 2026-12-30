#!/usr/bin/env bash
set -euo pipefail

# Helper for running the official Linux ARM64 Antigravity 2.0 Electron desktop app
# inside Termux proot-distro (Debian/Ubuntu) + Termux-X11.
#
# Tailored to Termux desktops using ~/start-termux-desktop.sh (Termux-X11,
# optional virglrenderer-android, dbus-launch, gnome-keyring-daemon, and
# xdg-open forwarding to Android Chrome/Edge).
#
# Note: For daily Android mobile/tablet use, the native Termux engine
# (`agy-android` + Antigravity Android APK) is faster, lighter, and touch-native.
# Use this proot path only when you explicitly want the full Electron desktop app
# or glibc Python SDK (`google-antigravity`) inside Linux.

DISTRO="${DISTRO:-${PROOT_DISTRO:-}}"
PROOT_USER="${PROOT_USER:-root}"
ANTIGRAVITY_LINUX_ARM_URL="https://storage.googleapis.com/antigravity-public/antigravity-hub/2.32.0-6141816156848128/linux-arm/Antigravity.tar.gz"
INSTALL_ROOT="/opt/antigravity"
USE_VIRGL="${ANTIGRAVITY_VIRGL:-0}"
DISABLE_GPU="${ANTIGRAVITY_DISABLE_GPU:-1}"
X11_DISPLAY="${DISPLAY:-:0}"
BRIDGE_PORT="${AGY_BRIDGE_PORT:-4410}"

log() {
  printf '[proot-antigravity] %s\n' "$*"
}

proot_base_dir() {
  printf '%s\n' "${PROOT_DISTRO_DIR:-${PREFIX:-/data/data/com.termux/files/usr}/var/lib/proot-distro}"
}

is_distro_installed() {
  local name="$1"
  local base
  base="$(proot_base_dir)"
  if [ -d "$base/installed-rootfs/$name" ] || [ -d "$base/containers/$name" ]; then
    return 0
  fi
  if command -v proot-distro >/dev/null 2>&1; then
    if proot-distro list --installed 2>/dev/null | grep -qx "$name"; then
      return 0
    fi
    if proot-distro list 2>/dev/null | grep -E "^\s*\*?\s*${name}\b.*installed" >/dev/null 2>&1; then
      return 0
    fi
  fi
  return 1
}

resolve_default_distro() {
  if [ -n "$DISTRO" ]; then
    return 0
  fi
  local candidate
  for candidate in debian ubuntu; do
    if is_distro_installed "$candidate"; then
      DISTRO="$candidate"
      return 0
    fi
  done
  local base
  base="$(proot_base_dir)"
  local d
  for d in "$base/containers"/* "$base/installed-rootfs"/*; do
    if [ -d "$d" ]; then
      DISTRO="$(basename "$d")"
      return 0
    fi
  done
  DISTRO="debian"
}

require_termux_tools() {
  if ! command -v proot-distro >/dev/null 2>&1; then
    if command -v pkg >/dev/null 2>&1; then
      log "Installing Termux proot-distro and x11-repo..."
      pkg update -y || true
      pkg install -y x11-repo || true
      pkg install -y proot-distro termux-x11-nightly virglrenderer-android || true
    else
      echo "Error: proot-distro is not installed." >&2
      return 1
    fi
  fi
}

ensure_distro_installed() {
  if is_distro_installed "$DISTRO"; then
    log "proot-distro container '$DISTRO' is already installed."
    return 0
  fi
  log "Installing proot-distro '$DISTRO' (this downloads the rootfs)..."
  proot-distro install "$DISTRO"
}

install_desktop_inside_proot() {
  require_termux_tools
  ensure_distro_installed

  log "Provisioning Debian/Ubuntu dependencies and Antigravity.tar.gz inside '$DISTRO'..."
  proot-distro login "$DISTRO" --shared-tmp -- env \
    ANTIGRAVITY_URL="$ANTIGRAVITY_LINUX_ARM_URL" \
    INSTALL_ROOT="$INSTALL_ROOT" \
    BRIDGE_PORT="$BRIDGE_PORT" \
    bash -euo pipefail -c '
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y
      apt-get install -y --no-install-recommends \
        ca-certificates curl tar xz-utils \
        libnss3 libsecret-1-0 libx11-xcb1 libgbm1 libgtk-3-0 \
        libnotify4 libxss1 libxtst6 libatk-bridge2.0-0 libdrm2 \
        xdg-utils dbus-x11 gnome-keyring fonts-noto-core
      apt-get install -y --no-install-recommends libasound2t64 || \
        apt-get install -y --no-install-recommends libasound2 || true

      mkdir -p "$INSTALL_ROOT"
      if [ ! -x "$INSTALL_ROOT/antigravity" ] || [ "${FORCE_INSTALL:-0}" = "1" ]; then
        tmp_tgz=$(mktemp /tmp/antigravity-linux-arm.XXXXXX.tar.gz)
        tmp_dir=$(mktemp -d /tmp/antigravity-extract.XXXXXX)
        trap "rm -rf \"$tmp_tgz\" \"$tmp_dir\"" EXIT
        curl -fL --retry 3 "$ANTIGRAVITY_URL" -o "$tmp_tgz"
        tar -xzf "$tmp_tgz" -C "$tmp_dir"
        # Handle either top-level files or single nested folder inside Antigravity.tar.gz
        src_dir="$tmp_dir"
        if [ ! -x "$tmp_dir/antigravity" ]; then
          nested=$(find "$tmp_dir" -maxdepth 2 -type f -name "antigravity" | head -n 1 || true)
          if [ -n "$nested" ]; then
            src_dir=$(dirname "$nested")
          fi
        fi
        rm -rf "$INSTALL_ROOT"
        mkdir -p "$INSTALL_ROOT"
        cp -a "$src_dir/." "$INSTALL_ROOT/"
      fi

      # Forward OAuth and external URLs out of proot to Android Chrome/Edge:
      # 1. Try native Termux bridge API (works without Android /system/bin inside proot).
      # 2. Fallback to Termux termux-open-url if host paths are visible.
      cat > /usr/local/bin/xdg-open <<XDG
#!/usr/bin/env bash
set -euo pipefail
url="\${1:-}"
[ -z "\$url" ] && exit 2
case "\$url" in
  http://*|https://*)
    if command -v curl >/dev/null 2>&1; then
      json_url=$(printf '%s' "\$url" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')
      if curl -fsS --max-time 2 \
        -X POST "http://127.0.0.1:${BRIDGE_PORT}/api/open-url" \
        -H "Content-Type: application/json" \
        -d "{\"url\":\"\$json_url\",\"browser\":\"default\"}" >/dev/null 2>&1; then
        exit 0
      fi
    fi
    if [ -x /data/data/com.termux/files/usr/bin/termux-open-url ]; then
      exec env -u LD_LIBRARY_PATH -u LD_PRELOAD /data/data/com.termux/files/usr/bin/termux-open-url "\$url"
    fi
    ;;
esac
exec /usr/bin/xdg-open "\$@"
XDG
      chmod 755 /usr/local/bin/xdg-open
    '

  log "Install complete inside '$DISTRO' ($INSTALL_ROOT)."
}

start_termux_x11_if_needed() {
  if ! pgrep -f "termux-x11" >/dev/null 2>&1; then
    if command -v termux-x11 >/dev/null 2>&1; then
      log "Starting Termux-X11 on $X11_DISPLAY..."
      termux-x11 "$X11_DISPLAY" >/dev/null 2>&1 &
      sleep 1
    else
      log "Warning: termux-x11 binary not found; assuming X11 server is already running on $X11_DISPLAY."
    fi
  fi

  if [ "$USE_VIRGL" = "1" ] && command -v virgl_test_server_android >/dev/null 2>&1; then
    if ! pgrep -f "virgl_test_server_android" >/dev/null 2>&1; then
      log "Starting virgl_test_server_android..."
      virgl_test_server_android >/dev/null 2>&1 &
      sleep 0.5
    fi
  fi

  if command -v am >/dev/null 2>&1; then
    am start --user 0 -n com.termux.x11/.MainActivity >/dev/null 2>&1 || true
  fi
}

launch_desktop() {
  require_termux_tools
  ensure_distro_installed
  start_termux_x11_if_needed

  local electron_flags=(
    "--no-sandbox"
    "--disable-dev-shm-usage"
    "--enable-features=UseOzonePlatform"
    "--ozone-platform=x11"
  )
  if [ "$DISABLE_GPU" = "1" ]; then
    electron_flags+=("--disable-gpu")
  fi

  local proot_args=(login "$DISTRO" --shared-tmp --termux-home)
  if [ "$PROOT_USER" != "root" ]; then
    proot_args+=(--user "$PROOT_USER")
  fi

  log "Launching Antigravity Desktop inside '$DISTRO' on DISPLAY=$X11_DISPLAY..."
  exec proot-distro "${proot_args[@]}" -- env \
    DISPLAY="$X11_DISPLAY" \
    PATH="/usr/local/bin:/usr/bin:/bin" \
    ELECTRON_FLAGS="${electron_flags[*]}" \
    INSTALL_ROOT="$INSTALL_ROOT" \
    USE_VIRGL="$USE_VIRGL" \
    bash -c '
      set -euo pipefail
      if [ ! -x "$INSTALL_ROOT/antigravity" ]; then
        echo "Error: $INSTALL_ROOT/antigravity not found. Run: proot-antigravity.sh install" >&2
        exit 1
      fi
      export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-$(id -u)}"
      mkdir -p "$XDG_RUNTIME_DIR"
      chmod 700 "$XDG_RUNTIME_DIR"

      # Start D-Bus session + gnome-keyring-daemon for Electron libsecret persistence
      if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && command -v dbus-launch >/dev/null 2>&1; then
        eval "$(dbus-launch --sh-syntax)"
        export DBUS_SESSION_BUS_ADDRESS
      fi
      if command -v gnome-keyring-daemon >/dev/null 2>&1; then
        eval "$(printf "" | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null || gnome-keyring-daemon --start --components=secrets 2>/dev/null || true)"
        export GNOME_KEYRING_CONTROL SSH_AUTH_SOCK
      fi
      if [ "$USE_VIRGL" = "1" ]; then
        export GALLIUM_DRIVER=virpipe
        export MESA_GL_VERSION_OVERRIDE=4.0
      fi

      # shellcheck disable=SC2086
      exec "$INSTALL_ROOT/antigravity" $ELECTRON_FLAGS "$@"
    ' -- "$@"
}

show_status() {
  echo "Distro:       $DISTRO"
  echo "Proot user:   $PROOT_USER"
  echo "Display:      $X11_DISPLAY"
  echo "Install root: $INSTALL_ROOT"
  if command -v proot-distro >/dev/null 2>&1; then
    proot-distro list 2>/dev/null || true
  else
    echo "proot-distro: not installed"
  fi
}

usage() {
  cat <<EOF
Usage: proot-antigravity.sh [--distro debian|ubuntu] [--user <name>] <command>

Commands:
  install   Provision proot-distro rootfs + Electron deps + Antigravity.tar.gz + xdg-open bridge
  launch    Start Termux-X11, D-Bus, gnome-keyring-daemon, and Antigravity Desktop
  status    Show proot-distro and configuration status
  help      Show this help message

Environment variables:
  PROOT_DISTRO=debian|ubuntu       Target container (default: debian)
  PROOT_USER=root|<username>       User inside container (default: root; match ~/start-termux-desktop.sh if set)
  ANTIGRAVITY_DISABLE_GPU=1|0      Pass --disable-gpu for MediaTek/non-Turnip devices (default: 1)
  ANTIGRAVITY_VIRGL=0|1            Use virgl_test_server_android + virpipe (default: 0)
EOF
}

POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --distro)
      DISTRO="${2:?Missing distro name}"
      shift 2
      ;;
    --user)
      PROOT_USER="${2:?Missing username}"
      shift 2
      ;;
    --virgl)
      USE_VIRGL=1
      shift
      ;;
    --gpu)
      DISABLE_GPU=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

resolve_default_distro

cmd="${POSITIONAL[0]:-help}"
if [ "${#POSITIONAL[@]}" -gt 0 ]; then
  rest=("${POSITIONAL[@]:1}")
else
  rest=()
fi

case "$cmd" in
  install)
    install_desktop_inside_proot
    ;;
  launch)
    launch_desktop ${rest[@]+"${rest[@]}"}
    ;;
  status)
    show_status
    ;;
  help)
    usage
    ;;
  *)
    echo "Unknown command: $cmd" >&2
    usage >&2
    exit 2
    ;;
esac
