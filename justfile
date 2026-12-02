# mira-panel service control — production restart tooling.
#
# The server serves the bundle built by `npm run build`; `restart` only
# re-launches the process. After merging code into main, `deploy` is the
# recipe you want. The heavy lifting lives in scripts/restart-service.sh
# (port lookup -> stop -> detached Node start -> PID + healthz verification).
#
# Preview deploy from a git worktree: `just restart force` (or pass --force
# to the script) — stop that server before deleting the worktree.

log := env_var_or_default("XDG_STATE_HOME", env_var("HOME") + "/.local/state") + "/mira-panel/server.log"

default:
    @just --list

# Listener + health of the running service
status:
    @./scripts/restart-service.sh --status

# Kill the running server and start a fresh one (no rebuild).
# Append `force` to allow a preview deploy from a git worktree.
restart force="":
    ./scripts/restart-service.sh {{ if force == "" { "" } else { "--force" } }}

# Rebuild the web bundle, then restart — the post-merge deploy
deploy:
    npm run build
    ./scripts/restart-service.sh

# Follow the service log
logs:
    @tail -f "{{log}}"
