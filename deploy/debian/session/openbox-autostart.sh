#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${DISPLAY:-}" ]]; then
  echo "openbox-autostart: DISPLAY is unset" >&2
  exit 1
fi

export XAUTHORITY="${XAUTHORITY:-${HOME}/.Xauthority}"

probe_x11() {
  if command -v xdpyinfo >/dev/null 2>&1; then
    xdpyinfo >/dev/null 2>&1
    return $?
  fi
  if command -v xset >/dev/null 2>&1; then
    xset q >/dev/null 2>&1
    return $?
  fi
  return 1
}

if ! command -v xdpyinfo >/dev/null 2>&1 && ! command -v xset >/dev/null 2>&1; then
  echo "openbox-autostart: neither xdpyinfo nor xset is installed to verify X11 readiness" >&2
  exit 1
fi

# Verify X11 display genuinely accepts connections before touching display settings or systemd
x_ready=0
for _ in $(seq 1 30); do
  if probe_x11; then
    x_ready=1
    break
  fi
  sleep 0.2
done

if [[ "${x_ready}" -ne 1 ]]; then
  echo "openbox-autostart: X display ${DISPLAY} did not respond to X11 probe" >&2
  exit 1
fi

# Lock 1920x1080 @ 60Hz 1x pixel mapping and verify ONLY the selected connector block
if ! command -v xrandr >/dev/null 2>&1; then
  echo "openbox-autostart: xrandr is required to lock 1920x1080@60 output" >&2
  exit 1
fi

hdmi_output="${LAODOU_HDMI_OUTPUT:-}"
if [[ -z "${hdmi_output}" ]]; then
  hdmi_output="$(xrandr --query | awk '/ connected/{print $1}' | grep -E '^HDMI' | head -n 1 || true)"
fi
if [[ -z "${hdmi_output}" ]]; then
  echo "openbox-autostart: no connected HDMI output found" >&2
  exit 1
fi

if ! xrandr --output "${hdmi_output}" --mode 1920x1080 --rate 60; then
  echo "openbox-autostart: failed to set ${hdmi_output} to 1920x1080@60" >&2
  exit 1
fi

if ! xrandr --query | awk -v target="${hdmi_output}" '
  /^[^[:space:]]/ { in_target = ($1 == target && $2 == "connected") }
  in_target && /^[[:space:]]/ && $1 == "1920x1080" && $0 ~ /[[:space:]]60(\.[0-9]+)?\*/ { found = 1 }
  END { exit(found ? 0 : 1) }
'; then
  echo "openbox-autostart: verified mode on ${hdmi_output} is not 1920x1080@60" >&2
  exit 1
fi

# Prevent X screensaver and DPMS signal-off (never turn off HDMI signal -> avoids MStar blue "No Signal" screen)
if ! command -v xset >/dev/null 2>&1; then
  echo "openbox-autostart: xset is required to disable screensaver and DPMS" >&2
  exit 1
fi

xset s off
xset s noblank
xset -dpms

if ! xset q | grep -q "DPMS is Disabled"; then
  echo "openbox-autostart: failed to verify DPMS is Disabled" >&2
  exit 1
fi

if command -v unclutter >/dev/null 2>&1; then
  unclutter -idle 0.1 -root >/dev/null 2>&1 &
fi

# Serialized session ownership & systemd handover using kernel flock on permanent regular file session.lock
# (waiters never forcibly break or steal a live holder's lock; timeout fails cleanly).
runtime_base="${XDG_RUNTIME_DIR:-/tmp/laodou-tv-$(id -u)}"
token_dir="${runtime_base}/laodou-tv"
mkdir -p "${token_dir}"
chmod 700 "${token_dir}"
token_file="${token_dir}/session.token"
lock_file="${token_dir}/session.lock"

run_with_session_lock() {
  local callback_script="$1"
  local timeout_sec="${LAODOU_SESSION_LOCK_TIMEOUT_SEC:-10}"
  if [[ -L "${lock_file}" ]] || { [[ -e "${lock_file}" ]] && [[ ! -f "${lock_file}" ]]; }; then
    echo "openbox-autostart: unsafe session lock path ${lock_file}" >&2
    return 1
  fi
  export LAODOU_LOCK_CALLBACK_SCRIPT="${callback_script}"
  if command -v flock >/dev/null 2>&1; then
    (
      exec 9<>"${lock_file}"
      if [[ -L "${lock_file}" ]] || [[ ! -f "${lock_file}" ]]; then
        echo "openbox-autostart: unsafe session lock path ${lock_file}" >&2
        exit 1
      fi
      if ! flock -w "${timeout_sec}" 9; then
        echo "openbox-autostart: session lock timed out after ${timeout_sec}s" >&2
        exit 75
      fi
      bash -euo pipefail -c "${LAODOU_LOCK_CALLBACK_SCRIPT}"
    )
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${lock_file}" "${timeout_sec}" <<'PYEOF'
import errno, fcntl, os, stat, subprocess, sys, time
lock_path = sys.argv[1]
timeout = float(sys.argv[2])
fd = os.open(lock_path, os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        sys.stderr.write(f"openbox-autostart: lock path is not a regular file: {lock_path}\n")
        sys.exit(1)
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.stderr.write(f"openbox-autostart: session lock timed out after {timeout}s\n")
                sys.exit(75)
            time.sleep(0.02)
    proc = subprocess.run(["bash", "-euo", "pipefail", "-c", os.environ["LAODOU_LOCK_CALLBACK_SCRIPT"]])
    sys.exit(proc.returncode)
finally:
    os.close(fd)
PYEOF
    return $?
  fi
  echo "openbox-autostart: neither flock nor python3 is available for session locking" >&2
  return 127
}

if [[ -n "${LAODOU_SESSION_TOKEN:-}" ]]; then
  has_preset_token=1
  session_token="${LAODOU_SESSION_TOKEN}"
else
  has_preset_token=0
  session_token="autostart-${$}-$(date +%s)-${RANDOM}"
fi

export DISPLAY XAUTHORITY
export LAODOU_LOCK_TOKEN_FILE="${token_file}"
export LAODOU_HANDOVER_TOKEN="${session_token}"
export LAODOU_HAS_PRESET_TOKEN="${has_preset_token}"

handover_rc=0
run_with_session_lock '
  current_token="$(cat "${LAODOU_LOCK_TOKEN_FILE}" 2>/dev/null || true)"
  if [[ "${LAODOU_HAS_PRESET_TOKEN}" -eq 1 ]]; then
    if [[ "${current_token}" != "${LAODOU_HANDOVER_TOKEN}" ]]; then
      exit 42
    fi
  else
    printf "%s" "${LAODOU_HANDOVER_TOKEN}" > "${LAODOU_LOCK_TOKEN_FILE}"
  fi

  vars_to_import=(DISPLAY XAUTHORITY)
  if [[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
    vars_to_import+=(DBUS_SESSION_BUS_ADDRESS)
  fi

  systemctl --user import-environment "${vars_to_import[@]}"
  if command -v dbus-update-activation-environment >/dev/null 2>&1; then
    dbus-update-activation-environment --systemd "${vars_to_import[@]}" >/dev/null 2>&1 || true
  fi

  # Restart tv-session.target (PartOf propagates restart to tv-kiosk.service) so any already-active
  # Electron instance restarts immediately with the newly imported DISPLAY/XAUTHORITY.
  systemctl --user restart --no-block tv-session.target
' || handover_rc=$?

if [[ "${handover_rc}" -eq 42 ]]; then
  exit 0
fi
if [[ "${handover_rc}" -ne 0 ]]; then
  exit "${handover_rc}"
fi

# Guard against unexpected Xorg exit without stopping a newer overlapping graphical session
watchdog_interval="${LAODOU_WATCHDOG_INTERVAL_SEC:-1}"
(
  while probe_x11; do
    if [[ ! -f "${token_file}" ]] || [[ "$(cat "${token_file}" 2>/dev/null || true)" != "${session_token}" ]]; then
      exit 0
    fi
    sleep "${watchdog_interval}"
  done
  run_with_session_lock '
    if [[ -f "${LAODOU_LOCK_TOKEN_FILE}" ]] && [[ "$(cat "${LAODOU_LOCK_TOKEN_FILE}" 2>/dev/null || true)" == "${LAODOU_HANDOVER_TOKEN}" ]]; then
      systemctl --user stop --no-block tv-session.target >/dev/null 2>&1 || true
      rm -f "${LAODOU_LOCK_TOKEN_FILE}"
    fi
  ' >/dev/null 2>&1 || true
) >/dev/null 2>&1 &
