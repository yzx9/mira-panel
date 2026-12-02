#!/usr/bin/env bash
# Restart the panel from this checkout. Success requires the new Node PID
# to own the listening socket and serve /healthz. --status never signals it.
#
# Refuses to run from a git worktree: a server started there keeps serving
# from a cwd inside .git/wt/... even after the worktree is deleted — the
# 2026-10-15 ghost-process incident. Run from the main checkout, usually
# via `just restart` / `just deploy`.
#
# --force (or FORCE=1) overrides the worktree refusal for preview deploys:
# serve an unmerged branch from its worktree to eyeball it on the kiosk.
# Stop that server before deleting the worktree, or it turns into the ghost
# above — after merging, `just deploy` from the main checkout replaces it.
# A preview also gets the main checkout's .env handed over via
# PANEL_ENV_FILE — worktrees carry no secrets of their own (git-ignored).
#
# Env overrides: PORT (default 15932).
set -euo pipefail

FORCE="${FORCE:-0}"
status_only=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --status) status_only=1 ;;
    *) echo "restart-service: unknown option: $arg" >&2; exit 2 ;;
  esac
done

PORT="${PORT:-15932}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/mira-panel"
LOG_FILE="$LOG_DIR/server.log"

die() { printf 'restart-service: %s\n' "$*" >&2; exit 1; }
[[ $PORT =~ ^[1-9][0-9]{0,4}$ ]] && (( PORT <= 65535 )) || die "invalid TCP port"
command -v lsof >/dev/null || die "lsof is required; enter the project dev shell"
command -v curl >/dev/null || die "curl is required"

listener() {
  local pids rc
  # lsof reports no matches with exit 1 and no output. Never treat a
  # diagnostic or multiple owners as permission to start or signal a PID.
  pids=$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>&1) || {
    rc=$?; [[ $rc == 1 && -z $pids ]] && return 0
    die "could not inspect listeners on :$PORT"
  }
  pids=$(printf '%s\n' "$pids" | sort -u)
  [[ $pids =~ ^[1-9][0-9]*$ ]] || die "ambiguous listener on :$PORT"
  printf '%s\n' "$pids"
}
healthy() { curl --noproxy '*' -fsS -m 2 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; }

if (( status_only )); then
  pid=$(listener)
  [[ -n $pid ]] || die "not listening on :$PORT"
  echo "listener on :$PORT: pid $pid"
  healthy || die "healthz failed"
  echo "healthz: ok"
  exit 0
fi

# A worktree's .git is a file pointing into the main repo's .git/worktrees/.
if [ -f "$ROOT/.git" ]; then
  if [ "$FORCE" != "1" ]; then
    echo "restart-service: refusing to run from a git worktree ($ROOT)" >&2
    echo "restart-service: the production server must start from the main checkout" >&2
    echo "restart-service: pass --force (or FORCE=1) for a preview deploy anyway" >&2
    exit 1
  fi
  echo "restart-service: WARNING: preview deploy from a git worktree ($ROOT)" >&2
  echo "restart-service: stop this server before deleting the worktree — it would ghost" >&2

  # The preview needs the real secrets: resolve the main checkout from the
  # worktree pointer and point the server at its .env explicitly. Secrets
  # never move — the server just reads the file where it lives.
  gitdir="$(sed -n 's/^gitdir: //p' "$ROOT/.git" | head -n1)"
  case "$gitdir" in /*) ;; *) gitdir="$ROOT/$gitdir" ;; esac
  main_root="$(cd "$(dirname "$(dirname "$gitdir")")/.." && pwd)"
  if [ -n "${main_root:-}" ] && [ -f "$main_root/.env" ]; then
    export PANEL_ENV_FILE="$main_root/.env"
    echo "restart-service: secrets from the main checkout: $PANEL_ENV_FILE" >&2
  else
    echo "restart-service: WARNING: no .env in the main checkout — this preview runs without a PIN/upstream keys" >&2
  fi
fi

# Preflight before stopping a working server. Open the log in append mode.
command -v node >/dev/null || die "node is required"
cd "$ROOT/packages/server"
mkdir -p "$LOG_DIR"
: >>"$LOG_FILE"
old=$(listener)
if [[ -n $old ]]; then
  # Accept a preview of the same repo, but never stop an unrelated server
  # (or its launch manager) merely because it owns the configured port.
  cwd=$(lsof -a -p "$old" -d cwd -Fn | sed -n 's/^n//p')
  args=$(ps -p "$old" -o args=)
  [[ $cwd == */packages/server && $args =~ (^|/)node[[:space:]]+src/index\.ts$ ]] || die "pid $old is not the checkout panel server"
  repo=$(git rev-parse --path-format=absolute --git-common-dir)
  other=$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir)
  [[ $repo -ef $other ]] || die "pid $old belongs to a different repository"
  echo "stopping panel pid $old"
  kill -TERM "$old"
  for ((i=0; i<20; i++)); do
    current=$(listener)
    [[ -n $current ]] || break
    [[ $current == "$old" ]] || die "another process took :$PORT"
    sleep 0.5
  done
  [[ -z $current ]] || die "pid $old still listening; not escalating"
fi

# Spawn Node directly so the returned PID is the server, not npm or a
# launcher. detached creates a new session on both Darwin and Linux.
pid=$(node --input-type=module -e '
  import { spawn } from "node:child_process";
  import { openSync } from "node:fs";
  const log = openSync(process.argv[1], "a");
  const child = spawn(process.execPath, ["src/index.ts"], {
    detached: true, stdio: ["ignore", log, log],
  });
  child.once("spawn", () => { console.log(child.pid); child.unref(); });
' "$LOG_FILE")
for ((i=0; i<20; i++)); do
  kill -0 "$pid" 2>/dev/null || die "pid $pid exited during startup; check $LOG_FILE"
  current=$(listener)
  if [[ -n $current ]]; then
    [[ $current == "$pid" ]] || die "pid $current owns :$PORT, expected new pid $pid"
    if healthy; then
      current=$(listener)
      [[ $current == "$pid" ]] || die "listener changed during health check"
      echo "panel pid $pid listening on :$PORT; healthz: ok"
      exit 0
    fi
  fi
  sleep 0.5
done
die "pid $pid did not become healthy; check $LOG_FILE"
