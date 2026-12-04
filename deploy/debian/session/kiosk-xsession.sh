#!/usr/bin/env bash
set -euo pipefail

# Actual Debian X11 graphical session entrypoint (~/.xsession).
# Pairs openbox-session lifecycle with session-token-guarded teardown of tv-session.target,
# while leaving edge-daemon.service untouched.

runtime_base="${XDG_RUNTIME_DIR:-/tmp/laodou-tv-$(id -u)}"
token_dir="${runtime_base}/laodou-tv"
mkdir -p "${token_dir}"
chmod 700 "${token_dir}"
token_file="${token_dir}/session.token"
lock_file="${token_dir}/session.lock"
session_claimed=0

# Kernel-enforced non-stealable mutex on permanent regular file session.lock.
# Waiters fail cleanly on timeout without ever deleting or stealing a live holder's lock.
run_with_session_lock() {
  local callback_script="$1"
  local timeout_sec="${LAODOU_SESSION_LOCK_TIMEOUT_SEC:-10}"
  if [[ -L "${lock_file}" ]] || { [[ -e "${lock_file}" ]] && [[ ! -f "${lock_file}" ]]; }; then
    echo "kiosk-xsession: unsafe session lock path ${lock_file}" >&2
    return 1
  fi
  export LAODOU_LOCK_CALLBACK_SCRIPT="${callback_script}"
  if command -v flock >/dev/null 2>&1; then
    (
      exec 9<>"${lock_file}"
      if [[ -L "${lock_file}" ]] || [[ ! -f "${lock_file}" ]]; then
        echo "kiosk-xsession: unsafe session lock path ${lock_file}" >&2
        exit 1
      fi
      if ! flock -w "${timeout_sec}" 9; then
        echo "kiosk-xsession: session lock timed out after ${timeout_sec}s" >&2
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
        sys.stderr.write(f"kiosk-xsession: lock path is not a regular file: {lock_path}\n")
        sys.exit(1)
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.stderr.write(f"kiosk-xsession: session lock timed out after {timeout}s\n")
                sys.exit(75)
            time.sleep(0.02)
    proc = subprocess.run(["bash", "-euo", "pipefail", "-c", os.environ["LAODOU_LOCK_CALLBACK_SCRIPT"]])
    sys.exit(proc.returncode)
finally:
    os.close(fd)
PYEOF
    return $?
  fi
  echo "kiosk-xsession: neither flock nor python3 is available for session locking" >&2
  return 127
}

if [[ -z "${LAODOU_SESSION_TOKEN:-}" ]]; then
  LAODOU_SESSION_TOKEN="xsession-${$}-$(date +%s)-${RANDOM}"
fi
export LAODOU_SESSION_TOKEN
export LAODOU_LOCK_TOKEN_FILE="${token_file}"

cleanup_session() {
  if [[ "${session_claimed:-0}" -ne 1 ]]; then
    return 0
  fi
  run_with_session_lock '
    if [[ -f "${LAODOU_LOCK_TOKEN_FILE}" ]] && [[ "$(cat "${LAODOU_LOCK_TOKEN_FILE}" 2>/dev/null || true)" == "${LAODOU_SESSION_TOKEN}" ]]; then
      systemctl --user stop --no-block tv-session.target >/dev/null 2>&1 || true
      rm -f "${LAODOU_LOCK_TOKEN_FILE}"
    fi
  ' >/dev/null 2>&1 || true
}

trap cleanup_session EXIT INT TERM

run_with_session_lock '
  printf "%s" "${LAODOU_SESSION_TOKEN}" > "${LAODOU_LOCK_TOKEN_FILE}"
'
session_claimed=1

"${LAODOU_OPENBOX_SESSION_BIN:-openbox-session}"
