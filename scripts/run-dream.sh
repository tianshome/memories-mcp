#!/usr/bin/env bash
set -euo pipefail

if [ -n "${DREAM_TZ:-}" ]; then
  export TZ="$DREAM_TZ"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

NVM_NODE_DIR="$(ls -d "$HOME/.nvm/versions/node/"* 2>/dev/null | sort -V | tail -n 1 || true)"
EXTRA_PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:$HOME/.volta/bin:$HOME/.bun/bin"
if [ -n "$NVM_NODE_DIR" ] && [ -d "$NVM_NODE_DIR/bin" ]; then
  EXTRA_PATH="$NVM_NODE_DIR/bin:$EXTRA_PATH"
fi
export PATH="$EXTRA_PATH:$PATH"

if ! command -v agy >/dev/null 2>&1; then
  echo "[run-dream] ERROR: agy CLI not found in PATH ($PATH)" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[run-dream] ERROR: node not found in PATH ($PATH)" >&2
  exit 1
fi

STATE_DIR="$HOME/.local/state/agy-dream"
LOG_DIR="$STATE_DIR/logs"
LOCK_FILE="$STATE_DIR/dream.lock"
mkdir -p "$LOG_DIR"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')] [run-dream] Another dream run is already in progress; exiting."
  exit 0
fi

STAMP="$(date '+%Y%m%d-%H%M%S')"
LOG_FILE="$LOG_DIR/dream-${STAMP}.log"
ln -sfn "$LOG_FILE" "$LOG_DIR/latest.log"
find "$LOG_DIR" -maxdepth 1 -type f -name 'dream-*.log' -mtime +30 -delete 2>/dev/null || true

DREAM_SINCE="${DREAM_SINCE:-24h}"
DREAM_TIMEOUT="${DREAM_TIMEOUT:-25m}"
DREAM_MODEL="${DREAM_MODEL:-}"
if [ -z "${DREAM_WORKDIR:-}" ]; then
  if [ -f "$REPO_ROOT/.agents/skills/dream/SKILL.md" ]; then
    DREAM_WORKDIR="$REPO_ROOT"
  else
    DREAM_WORKDIR="$HOME"
  fi
fi
export DREAM_OUT_DIR="${DREAM_OUT_DIR:-/dev/shm/agy-dream}"

XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
if [ -z "${MEMORY_BASE_URL:-}" ]; then
  for env_file in \
    "$XDG_CONFIG_DIR/agy-memory/.env.secrets" \
    "$REPO_ROOT/.env.secrets" \
    "$HOME/.gemini/config/plugins/agent-memory/.env.secrets" \
    "$HOME/memories-mcp/.env.secrets" \
    "$HOME/memory-distributed/.env.secrets"; do
    if [ -f "$env_file" ]; then
      line="$(grep -E '^[[:space:]]*MEMORY_BASE_URL[[:space:]]*=' "$env_file" | head -n 1 || true)"
      if [ -n "$line" ]; then
        val="${line#*=}"
        val="$(printf '%s' "$val" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/')"
        if [ -n "$val" ]; then
          export MEMORY_BASE_URL="$val"
          break
        fi
      fi
    fi
  done
fi

if [ -z "${MEMORY_BASE_URL:-}" ]; then
  echo "[run-dream] ERROR: MEMORY_BASE_URL is not set and was not found in .env.secrets." >&2
  exit 1
fi
while [[ "$MEMORY_BASE_URL" == */ ]]; do
  MEMORY_BASE_URL="${MEMORY_BASE_URL%/}"
done
export MEMORY_BASE_URL

if [ -f "$HOME/.gemini/config/plugins/agent-memory/skills/dream/scripts/dream-sync.mjs" ]; then
  DREAM_SCRIPT="$HOME/.gemini/config/plugins/agent-memory/skills/dream/scripts/dream-sync.mjs"
else
  DREAM_SCRIPT="$REPO_ROOT/.agents/skills/dream/scripts/dream-sync.mjs"
fi

if [ ! -f "$DREAM_SCRIPT" ]; then
  echo "[run-dream] ERROR: dream-sync.mjs not found at $DREAM_SCRIPT" >&2
  exit 1
fi

if [ ! -d "$DREAM_WORKDIR" ]; then
  DREAM_WORKDIR="$HOME"
fi

cleanup_tmp() {
  if [ -e "$DREAM_OUT_DIR" ]; then
    node "$DREAM_SCRIPT" cleanup >/dev/null 2>&1 || true
  fi
}
trap cleanup_tmp EXIT

DREAM_PROMPT="Load and follow the \`dream\` skill (at \`~/.gemini/config/plugins/agent-memory/skills/dream/SKILL.md\` or \`.agents/skills/dream/SKILL.md\`) to run a nightly memory consolidation cycle over the last ${DREAM_SINCE} of AGY sessions on this host.

Execute these steps precisely:
1. Run \`node \"${DREAM_SCRIPT}\" export --clean\` to materialize active memories into \`${DREAM_OUT_DIR}\`.
2. Run \`node \"${DREAM_SCRIPT}\" sessions --since \"${DREAM_SINCE}\" --clean --exclude-id <your-current-conversation-id>\` (substituting your own conversation ID from \`<user_information>\`).
3. Inspect \`${DREAM_OUT_DIR}/sessions-index.json\`. If \`session_count\` is 0 and no memory hygiene is needed, skip to Step 5. Otherwise, read or grep \`${DREAM_OUT_DIR}/sessions/\` and \`${DREAM_OUT_DIR}/memories/\` (use \`grep -rn\` / \`grep -rni\` or file-reading tools if \`rg\` is not installed) to identify durable \`fact\`, \`preference\`, \`decision\`, or \`procedural\` knowledge worth storing, superseding (\`mode: \"supersede\"\` with \`expected_sync_seq\` from frontmatter), consolidating, or enriching (\`enriched_terms\`). Skip transient debugging chatter and NEVER store secrets, API keys, tokens, or passwords. Use clear scopes such as \`cluster:<name>\`, \`project:<name>\`, or \`global\`.
4. If any operations are warranted, write \`${DREAM_OUT_DIR}/plan.json\` matching \`references/batch-schema.md\`, run \`node \"${DREAM_SCRIPT}\" apply \"${DREAM_OUT_DIR}/plan.json\" --dry-run\`, then run \`node \"${DREAM_SCRIPT}\" apply \"${DREAM_OUT_DIR}/plan.json\"\` (resolving any \`expected_sync_seq\` conflicts if reported). If zero durable updates are warranted, skip \`apply\`.
5. Verify \`curl -fsS ${MEMORY_BASE_URL}/health\` confirms \`d1.ok === true\`, run \`node \"${DREAM_SCRIPT}\" cleanup\`, and output a concise summary of sessions reviewed, operation counts (store/supersede/enrich/link/forget), any conflicts, and final \`d1.latest_seq\` / \`homelab.last_seq\`."

cd "$DREAM_WORKDIR"

AGY_CMD=(
  agy
  -p "$DREAM_PROMPT"
  --dangerously-skip-permissions
  --print-timeout "$DREAM_TIMEOUT"
  --output-format text
)
if [ -n "$DREAM_MODEL" ]; then
  AGY_CMD+=(--model "$DREAM_MODEL")
fi

{
  echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')] [run-dream] Starting dream cycle (host=$(hostname), since=${DREAM_SINCE}, timeout=${DREAM_TIMEOUT}, script=${DREAM_SCRIPT})"
  rc=0
  "${AGY_CMD[@]}" || rc=$?
  echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')] [run-dream] Completed with exit code ${rc}"
  exit "$rc"
} 2>&1 | tee -a "$LOG_FILE"
