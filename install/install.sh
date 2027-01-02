#!/usr/bin/env bash
# Install outpost as two launchd LaunchAgents — the daemon and the session host
# that keeps sessions alive across daemon restarts — so both start at login and
# restart if they crash. Run from anywhere; the script resolves paths via $0.
#
#   install/install.sh [--restart-host]
#
# The host is restarted only when its HOST_VERSION changed, and never while it
# has live sessions unless --restart-host is given (which ends them).
set -euo pipefail

if [[ "$(uname)" != "Darwin" ]]; then
  exec "$(dirname "$0")/install-systemd.sh" "$@"
fi

# Run from an Outpost session, this script is a descendant of the daemon or the host, and
# unloading either kills it halfway: both agents stopped, neither reloaded. So the real run
# happens in its own process session, and this copy only streams its output. setsid alone
# isn't enough: a killed session's tool shell is killed with its whole process tree, so the
# run double-forks to leave the tree, and reports its exit status through a file.
if [[ -z "${OUTPOST_INSTALL_DETACHED:-}" ]]; then
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  log="${TMPDIR:-/tmp}/outpost-install.$$.log"
  done_file="$log.status"
  : > "$log"
  rm -f "$done_file"
  OUTPOST_INSTALL_DETACHED=1 OUTPOST_INSTALL_STATUS="$done_file" nohup perl -MPOSIX -e \
    'exit 0 if fork; POSIX::setsid(); exit 0 if fork; exec @ARGV' \
    /bin/bash "$self" "$@" > "$log" 2>&1 < /dev/null
  tail -n +1 -f "$log" &
  tailer=$!
  # The run writes its pid first, so a run killed before its EXIT trap doesn't leave this waiting
  while [[ ! -s "$done_file" ]]; do
    sleep 0.2
    pid="$(cat "$done_file.pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null && [[ ! -s "$done_file" ]]; then echo 1 > "$done_file"; fi
  done
  sleep 0.2
  kill "$tailer" 2>/dev/null || true
  wait "$tailer" 2>/dev/null || true
  rm -f "$done_file.pid"
  status="$(cat "$done_file")"
  rm -f "$done_file"
  exit "$status"
fi
if [[ -n "${OUTPOST_INSTALL_STATUS:-}" ]]; then
  echo $$ > "$OUTPOST_INSTALL_STATUS.pid"
  trap 'echo $? > "$OUTPOST_INSTALL_STATUS"' EXIT
fi

RESTART_HOST=""
for arg in "$@"; do
  case "$arg" in
    --restart-host) RESTART_HOST=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Label is per-user so multiple installs on a shared box don't collide. Override
# with OUTPOST_PLIST_LABEL if you want something specific (e.g. an org prefix).
PLIST_LABEL="${OUTPOST_PLIST_LABEL:-local.outpost.$USER}"
PLIST_PATH="$HOME/Library/LaunchAgents/$PLIST_LABEL.plist"
HOST_LABEL="${OUTPOST_HOST_PLIST_LABEL:-local.outpost.host.$USER}"
HOST_PLIST_PATH="$HOME/Library/LaunchAgents/$HOST_LABEL.plist"
TEMPLATE_PATH="$PROJECT_ROOT/install/outpost.plist.template"

# Resolve absolute paths to node and tsx. launchd doesn't go through your shell,
# so anything PATH-based will fail unless we hardcode.
NODE_PATH="$(command -v node || true)"
TSX_PATH="$PROJECT_ROOT/node_modules/.bin/tsx"
if [[ ! -x "$NODE_PATH" ]]; then
  echo "node not found on PATH. Install Node.js or set PATH to include it before running this script." >&2
  exit 1
fi
# npm rewrites node_modules/.package-lock.json on every install, so a lockfile newer than it
# means a pull added a dependency the daemon would crash-loop on.
if [[ ! -f "$TSX_PATH" || "$PROJECT_ROOT/package-lock.json" -nt "$PROJECT_ROOT/node_modules/.package-lock.json" ]]; then
  echo "Installing dependencies..."
  npm install --prefix "$PROJECT_ROOT"
fi

# Build a PATH that launchd-spawned subprocesses (claude, tailscale, etc.) can use.
# Reuse the current shell's PATH and prepend a few well-known locations in case the
# user's interactive shell PATH is itself missing them when this script runs.
PATH_FOR_LAUNCHD="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH}"

# No additional environment variables needed; multi-project discovery
# now happens automatically via ~/.claude/projects/ traversal.
EXTRA_ENV=""

is_loaded() {
  launchctl list "$1" >/dev/null 2>&1
}

# render_plist <label> <script relative to the project root> <log basename> <out path>
# sed with | as delimiter so file paths with / don't have to be escaped.
# awk handles the multiline __EXTRA_ENV__ replacement that sed can't do cleanly.
render_plist() {
  sed \
    -e "s|__PLIST_LABEL__|$1|g" \
    -e "s|__SCRIPT__|$2|g" \
    -e "s|__LOG_NAME__|$3|g" \
    -e "s|__NODE_PATH__|$NODE_PATH|g" \
    -e "s|__TSX_PATH__|$TSX_PATH|g" \
    -e "s|__PROJECT_ROOT__|$PROJECT_ROOT|g" \
    -e "s|__PATH__|$PATH_FOR_LAUNCHD|g" \
    -e "s|__HOME__|$HOME|g" \
    "$TEMPLATE_PATH" | awk -v env="$EXTRA_ENV" '
      /__EXTRA_ENV__/ { if (env != "") print env; next }
      { print }
    ' > "$4"
}

# check_alive <label> <log basename>: check that the process is alive.
check_alive() {
  if ! is_loaded "$1"; then
    echo "Failed to load $1"
    exit 1
  fi
  local pid
  pid=$(launchctl list | awk -v label="$1" '$3 == label { print $1 }')
  if [[ "$pid" == "-" || -z "$pid" ]]; then
    echo "Loaded $1 but no PID — check logs:"
    echo "  tail -50 $HOME/Library/Logs/$2.err.log"
    exit 1
  fi
  echo "✓ $1 loaded (pid $pid)"
}

# Prints start, keep, restart or refuse. The launchd host gets no OUTPOST_RUNTIME_DIR, so the probe mustn't take the shell's.
host_action() {
  local loaded=""
  is_loaded "$HOST_LABEL" && loaded=1
  env -u OUTPOST_RUNTIME_DIR "$NODE_PATH" "$TSX_PATH" "$PROJECT_ROOT/src/host/upgrade-check.ts" \
    ${loaded:+--loaded} ${RESTART_HOST:+--restart-host} || true
}

# refuse_unless_ok <action>: exits 1 unless the action is one install can carry out.
refuse_unless_ok() {
  case "$1" in
    start|keep|restart) return 0 ;;
    refuse) echo "Not installing: the session host can't be changed safely (see above)." >&2 ;;
    *) echo "Not installing: the session host version check failed." >&2 ;;
  esac
  return 1
}

# Decided before anything is stopped, so a refusal leaves both agents as they were.
refuse_unless_ok "$(host_action)" || exit 1

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

# Stop any running instance so the new plist takes over cleanly. Stopped before the host is
# touched, so no spawn lands on a host between the check below and its restart.
DAEMON_WAS_LOADED=""
is_loaded "$PLIST_LABEL" && DAEMON_WAS_LOADED=1
launchctl unload "$PLIST_PATH" 2>/dev/null || true
pkill -f "tsx src/daemon.ts" 2>/dev/null || true
sleep 1

HOST_ACTION="$(host_action)"
if ! refuse_unless_ok "$HOST_ACTION"; then
  if [[ -n "$DAEMON_WAS_LOADED" ]]; then launchctl load "$PLIST_PATH"; fi
  exit 1
fi

# A kept host picks up its rewritten plist on its next start.
render_plist "$HOST_LABEL" src/host/main.ts outpost-host "$HOST_PLIST_PATH"
case "$HOST_ACTION" in
  start) launchctl load "$HOST_PLIST_PATH" ;;
  restart)
    launchctl unload "$HOST_PLIST_PATH" 2>/dev/null || true
    sleep 1
    launchctl load "$HOST_PLIST_PATH"
    ;;
  keep) echo "✓ $HOST_LABEL kept running (HOST_VERSION unchanged)" ;;
esac

# shellcheck source=ports.sh
source "$PROJECT_ROOT/install/ports.sh"
persist_port_overrides
check_ports_free

render_plist "$PLIST_LABEL" src/daemon.ts outpost "$PLIST_PATH"
launchctl load "$PLIST_PATH"

sleep 2
check_alive "$HOST_LABEL" outpost-host
check_alive "$PLIST_LABEL" outpost
print_open_url
echo "  logs:  $HOME/Library/Logs/outpost.{log,err.log}, $HOME/Library/Logs/outpost-host.{log,err.log}"
echo "  stop:  launchctl unload $PLIST_PATH"
echo "  start: launchctl load $PLIST_PATH"
echo "  restart host: install/install.sh --restart-host  (ends its sessions; only with none running)"
