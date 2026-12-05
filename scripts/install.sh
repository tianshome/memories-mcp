#!/usr/bin/env bash
set -euo pipefail

# One-line installer for the distributed agent-memory MCP plugin and
# systemd user-level nightly "dream" consolidation timer for Google Antigravity (agy).

MEMORY_REPO="${MEMORY_REPO:-tianshome/memories-mcp}"
MEMORY_REF="${MEMORY_REF:-main}"
LOCAL_DIR="${LOCAL_DIR:-}"
SECRETS_FILE="${SECRETS_FILE:-}"

DREAM_TZ="${DREAM_TZ:-}"
DREAM_ON_CALENDAR="${DREAM_ON_CALENDAR:-}"
DREAM_RANDOMIZED_DELAY="${DREAM_RANDOMIZED_DELAY:-10m}"
DREAM_SINCE="${DREAM_SINCE:-24h}"
DREAM_TIMEOUT="${DREAM_TIMEOUT:-25m}"
DREAM_MODEL="${DREAM_MODEL:-}"
DREAM_WORKDIR="${DREAM_WORKDIR:-$HOME}"
DREAM_OUT_DIR="${DREAM_OUT_DIR:-/dev/shm/agy-dream}"

VERIFY=1
RUN_NOW=0
UNINSTALL=0
PURGE=0

ARG_URL=""
ARG_MCP_API_KEY=""
ARG_SYNC_SECRET=""

ENV_URL="${MEMORY_BASE_URL:-}"
ENV_MCP_API_KEY="${MCP_API_KEY:-}"
ENV_SYNC_SECRET="${INTERNAL_SYNC_SECRET:-}"

log() {
  printf '[install] %s\n' "$*"
}

warn() {
  printf '[install] WARNING: %s\n' "$*" >&2
}

die() {
  printf '[install] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Install agent-memory MCP plugin + user-level systemd nightly agy-dream timer.

Usage:
  curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | bash -s -- [options]

Options:
  --url <url>              Memory worker base URL (env: MEMORY_BASE_URL)
  --mcp-api-key <key>      MCP Bearer API key (env: MCP_API_KEY)
  --sync-secret <secret>   Internal sync secret for dream-sync (env: INTERNAL_SYNC_SECRET)
  --secrets-file <path>    Read missing values from an existing .env.secrets file
  --tz <IANA_TZ>           Optional timezone for 03:00 timer & run-dream (e.g. America/Toronto)
  --schedule <OnCalendar>  Custom systemd OnCalendar expression (default: *-*-* 03:00:00)
  --jitter <duration>      Timer RandomizedDelaySec (default: 10m)
  --since <duration>       Session lookback window (default: 24h)
  --timeout <duration>     agy --print-timeout value (default: 25m)
  --model <model>          Optional agy --model override
  --workdir <dir>          Working directory for dream service (default: $HOME)
  --out-dir <dir>          Temp workspace directory (default: /dev/shm/agy-dream)
  --repo <owner/repo>      GitHub repository (default: tianshome/memories-mcp)
  --ref <branch-or-tag>    Git ref for raw GitHub downloads (default: main)
  --local-dir <path>       Copy files from a local repo checkout instead of GitHub
  --no-verify              Skip post-install health/export/plugin verification
  --run-now                Start agy-dream.service immediately after install
  --uninstall              Remove systemd units, agy-dream binary, and plugin
  --purge                  With --uninstall, also remove ~/.config/agy-memory
  -h, --help               Show this help
EOF
}

require_arg() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    die "Option $1 requires a non-empty value"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url)
      require_arg "$@"
      ARG_URL="$2"
      shift 2
      ;;
    --mcp-api-key)
      require_arg "$@"
      ARG_MCP_API_KEY="$2"
      shift 2
      ;;
    --sync-secret)
      require_arg "$@"
      ARG_SYNC_SECRET="$2"
      shift 2
      ;;
    --secrets-file)
      require_arg "$@"
      SECRETS_FILE="$2"
      shift 2
      ;;
    --tz)
      require_arg "$@"
      DREAM_TZ="$2"
      shift 2
      ;;
    --schedule)
      require_arg "$@"
      DREAM_ON_CALENDAR="$2"
      shift 2
      ;;
    --jitter)
      require_arg "$@"
      DREAM_RANDOMIZED_DELAY="$2"
      shift 2
      ;;
    --since)
      require_arg "$@"
      DREAM_SINCE="$2"
      shift 2
      ;;
    --timeout)
      require_arg "$@"
      DREAM_TIMEOUT="$2"
      shift 2
      ;;
    --model)
      require_arg "$@"
      DREAM_MODEL="$2"
      shift 2
      ;;
    --workdir)
      require_arg "$@"
      DREAM_WORKDIR="$2"
      shift 2
      ;;
    --out-dir)
      require_arg "$@"
      DREAM_OUT_DIR="$2"
      shift 2
      ;;
    --repo)
      require_arg "$@"
      MEMORY_REPO="$2"
      shift 2
      ;;
    --ref)
      require_arg "$@"
      MEMORY_REF="$2"
      shift 2
      ;;
    --local-dir)
      require_arg "$@"
      LOCAL_DIR="$2"
      shift 2
      ;;
    --no-verify)
      VERIFY=0
      shift
      ;;
    --run-now)
      RUN_NOW=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

# Enrich PATH so node, agy, etc. are found in minimal or non-interactive shells
NVM_NODE_DIR="$(ls -d "$HOME/.nvm/versions/node/"* 2>/dev/null | sort -V | tail -n 1 || true)"
EXTRA_PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:$HOME/.volta/bin:$HOME/.bun/bin"
if [ -n "$NVM_NODE_DIR" ] && [ -d "$NVM_NODE_DIR/bin" ]; then
  EXTRA_PATH="$NVM_NODE_DIR/bin:$EXTRA_PATH"
fi
export PATH="$EXTRA_PATH:$PATH"

# Ensure user systemd D-Bus environment is available in SSH/non-login sessions
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
fi

if [ -n "${XDG_CONFIG_HOME:-}" ]; then
  CONFIG_ROOT="$XDG_CONFIG_HOME"
  UNIT_ENV_FILE="$XDG_CONFIG_HOME/agy-memory/.env.secrets"
else
  CONFIG_ROOT="$HOME/.config"
  UNIT_ENV_FILE="%h/.config/agy-memory/.env.secrets"
fi

XDG_SECRETS_DIR="$CONFIG_ROOT/agy-memory"
XDG_SECRETS_FILE="$XDG_SECRETS_DIR/.env.secrets"
SYSTEMD_USER_DIR="$CONFIG_ROOT/systemd/user"
PLUGIN_DIR="$HOME/.gemini/config/plugins/agent-memory"
RUNNER_BIN="$HOME/.local/bin/agy-dream"

do_uninstall() {
  log "Uninstalling agent-memory plugin and agy-dream systemd units..."
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user disable --now agy-dream.timer >/dev/null 2>&1 || true
    systemctl --user stop agy-dream.service >/dev/null 2>&1 || true
  fi
  rm -f "$SYSTEMD_USER_DIR/agy-dream.timer" "$SYSTEMD_USER_DIR/agy-dream.service"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -f "$RUNNER_BIN"
  rm -rf "$PLUGIN_DIR"
  if [ "$PURGE" -eq 1 ]; then
    rm -rf "$XDG_SECRETS_DIR"
    log "Purged $XDG_SECRETS_DIR"
  fi
  log "Uninstall complete."
}

if [ "$UNINSTALL" -eq 1 ]; then
  do_uninstall
  exit 0
fi

# Verify prerequisites
command -v node >/dev/null 2>&1 || die "node is required (Node >= 18) but was not found in PATH ($PATH)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 18 ]; then
  die "Node >= 18 is required (found $(node -v))"
fi

command -v agy >/dev/null 2>&1 || die "agy CLI is required but was not found in PATH ($PATH)"
command -v flock >/dev/null 2>&1 || die "flock is required (util-linux) but was not found in PATH"
command -v systemctl >/dev/null 2>&1 || die "systemctl is required for user-level systemd deployment"
if [ -z "$LOCAL_DIR" ] || [ "$VERIFY" -eq 1 ]; then
  command -v curl >/dev/null 2>&1 || die "curl is required but was not found in PATH"
fi

if ! systemctl --user show-environment >/dev/null 2>&1; then
  die "systemd --user session bus is not reachable (check XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS / lingering)."
fi

read_env_key() {
  local file_path="$1"
  local key_name="$2"
  [ -f "$file_path" ] || return 0
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key_name}[[:space:]]*=" "$file_path" | tail -n 1 || true)"
  if [ -z "$line" ]; then
    return 0
  fi
  local val="${line#*=}"
  val="$(printf '%s' "$val" | sed -E "s/^[[:space:]]+//; s/[[:space:]]+$//; s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/")"
  printf '%s' "$val"
}

if [ -n "$SECRETS_FILE" ] && [ ! -f "$SECRETS_FILE" ]; then
  die "--secrets-file not found: $SECRETS_FILE"
fi

resolve_setting() {
  local key_name="$1"
  local cli_val="$2"
  local env_val="$3"
  local val=""

  if [ -n "$cli_val" ]; then
    val="$cli_val"
  elif [ -n "$env_val" ]; then
    val="$env_val"
  elif [ -n "$SECRETS_FILE" ]; then
    val="$(read_env_key "$SECRETS_FILE" "$key_name")"
  fi

  if [ -z "$val" ] && [ -f "$XDG_SECRETS_FILE" ]; then
    val="$(read_env_key "$XDG_SECRETS_FILE" "$key_name")"
  fi

  printf '%s' "$val"
}

MEMORY_BASE_URL="$(resolve_setting "MEMORY_BASE_URL" "$ARG_URL" "$ENV_URL")"
MCP_API_KEY="$(resolve_setting "MCP_API_KEY" "$ARG_MCP_API_KEY" "$ENV_MCP_API_KEY")"
INTERNAL_SYNC_SECRET="$(resolve_setting "INTERNAL_SYNC_SECRET" "$ARG_SYNC_SECRET" "$ENV_SYNC_SECRET")"

if [ -z "$MEMORY_BASE_URL" ] || [ -z "$MCP_API_KEY" ] || [ -z "$INTERNAL_SYNC_SECRET" ]; then
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then
    if [ -z "$MEMORY_BASE_URL" ]; then
      printf 'Enter MEMORY_BASE_URL (e.g. https://memory.example.com): ' > /dev/tty
      IFS= read -r MEMORY_BASE_URL < /dev/tty
    fi
    if [ -z "$MCP_API_KEY" ]; then
      printf 'Enter MCP_API_KEY: ' > /dev/tty
      IFS= read -rs MCP_API_KEY < /dev/tty
      printf '\n' > /dev/tty
    fi
    if [ -z "$INTERNAL_SYNC_SECRET" ]; then
      printf 'Enter INTERNAL_SYNC_SECRET: ' > /dev/tty
      IFS= read -rs INTERNAL_SYNC_SECRET < /dev/tty
      printf '\n' > /dev/tty
    fi
  fi
fi

# Strip accidental CR/LF and validate inputs
MEMORY_BASE_URL="$(printf '%s' "$MEMORY_BASE_URL" | tr -d '\r\n' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
MCP_API_KEY="$(printf '%s' "$MCP_API_KEY" | tr -d '\r\n')"
INTERNAL_SYNC_SECRET="$(printf '%s' "$INTERNAL_SYNC_SECRET" | tr -d '\r\n')"

while [[ "$MEMORY_BASE_URL" == */ ]]; do
  MEMORY_BASE_URL="${MEMORY_BASE_URL%/}"
done

case "$MEMORY_BASE_URL" in
  http://*|https://*) ;;
  *)
    die "MEMORY_BASE_URL must start with http:// or https:// (got '${MEMORY_BASE_URL:-<empty>}'). Pass --url, --secrets-file, or set MEMORY_BASE_URL."
    ;;
esac

[ -n "$MCP_API_KEY" ] || die "MCP_API_KEY is required. Pass --mcp-api-key, --secrets-file, or set MCP_API_KEY."
[ -n "$INTERNAL_SYNC_SECRET" ] || die "INTERNAL_SYNC_SECRET is required. Pass --sync-secret, --secrets-file, or set INTERNAL_SYNC_SECRET."

# Stage files into temporary workspace
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fetch_file() {
  local rel_path="$1"
  local dest="$TMP_DIR/src/$rel_path"
  mkdir -p "$(dirname "$dest")"
  if [ -n "$LOCAL_DIR" ]; then
    local src_path="$LOCAL_DIR/$rel_path"
    [ -f "$src_path" ] || die "Missing local source file: $src_path"
    cp "$src_path" "$dest"
  else
    local url="https://raw.githubusercontent.com/${MEMORY_REPO}/${MEMORY_REF}/${rel_path}"
    curl -fsSL "$url" -o "$dest" || die "Failed to download $url"
  fi
}

log "Fetching client files (${LOCAL_DIR:-https://github.com/$MEMORY_REPO @ $MEMORY_REF})..."
fetch_file "plugins/agent-memory/plugin.json"
fetch_file "plugins/agent-memory/mcp_config.template.json"
fetch_file "plugins/agent-memory/rules/AGENTS.md"
fetch_file ".agents/skills/dream/SKILL.md"
fetch_file ".agents/skills/dream/references/batch-schema.md"
fetch_file ".agents/skills/dream/scripts/dream-sync.mjs"
fetch_file "scripts/run-dream.sh"

# Write XDG secrets file securely without exposing values
mkdir -p "$XDG_SECRETS_DIR"
chmod 700 "$XDG_SECRETS_DIR"
(
  umask 077
  MEMORY_BASE_URL="$MEMORY_BASE_URL" \
  MCP_API_KEY="$MCP_API_KEY" \
  INTERNAL_SYNC_SECRET="$INTERNAL_SYNC_SECRET" \
  TARGET_FILE="$TMP_DIR/env.secrets" \
  node -e '
    const fs = require("node:fs");
    const lines = [
      `MEMORY_BASE_URL=${process.env.MEMORY_BASE_URL}`,
      `MCP_API_KEY=${process.env.MCP_API_KEY}`,
      `INTERNAL_SYNC_SECRET=${process.env.INTERNAL_SYNC_SECRET}`,
      "",
    ];
    fs.writeFileSync(process.env.TARGET_FILE, lines.join("\n"), { mode: 0o600 });
  '
  mv -f "$TMP_DIR/env.secrets" "$XDG_SECRETS_FILE"
  chmod 600 "$XDG_SECRETS_FILE"
)

# Assemble AGY global plugin bundle in staging dir
STAGE_PLUGIN="$TMP_DIR/plugin"
mkdir -p "$STAGE_PLUGIN/rules" "$STAGE_PLUGIN/skills/dream/references" "$STAGE_PLUGIN/skills/dream/scripts"
cp "$TMP_DIR/src/plugins/agent-memory/plugin.json" "$STAGE_PLUGIN/plugin.json"
cp "$TMP_DIR/src/plugins/agent-memory/rules/AGENTS.md" "$STAGE_PLUGIN/rules/AGENTS.md"
cp "$TMP_DIR/src/.agents/skills/dream/SKILL.md" "$STAGE_PLUGIN/skills/dream/SKILL.md"
cp "$TMP_DIR/src/.agents/skills/dream/references/batch-schema.md" "$STAGE_PLUGIN/skills/dream/references/batch-schema.md"
cp "$TMP_DIR/src/.agents/skills/dream/scripts/dream-sync.mjs" "$STAGE_PLUGIN/skills/dream/scripts/dream-sync.mjs"
chmod 755 "$STAGE_PLUGIN/skills/dream/scripts/dream-sync.mjs"

(
  umask 077
  TEMPLATE_PATH="$TMP_DIR/src/plugins/agent-memory/mcp_config.template.json" \
  OUT_PATH="$STAGE_PLUGIN/mcp_config.json" \
  MEMORY_BASE_URL="$MEMORY_BASE_URL" \
  MCP_API_KEY="$MCP_API_KEY" \
  node -e '
    const fs = require("node:fs");
    const cfg = JSON.parse(fs.readFileSync(process.env.TEMPLATE_PATH, "utf8"));
    cfg.mcpServers ??= {};
    cfg.mcpServers.memory ??= {};
    cfg.mcpServers.memory.serverUrl = `${process.env.MEMORY_BASE_URL}/mcp`;
    cfg.mcpServers.memory.headers ??= {};
    cfg.mcpServers.memory.headers.Authorization = `Bearer ${process.env.MCP_API_KEY}`;
    fs.writeFileSync(process.env.OUT_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  '
)

mkdir -p "$(dirname "$PLUGIN_DIR")"
PLUGIN_STAGE_TARGET="${PLUGIN_DIR}.staging.$$"
rm -rf "$PLUGIN_STAGE_TARGET"
cp -R "$STAGE_PLUGIN" "$PLUGIN_STAGE_TARGET"
chmod 700 "$PLUGIN_STAGE_TARGET"
chmod 600 "$PLUGIN_STAGE_TARGET/mcp_config.json"
rm -rf "$PLUGIN_DIR"
mv "$PLUGIN_STAGE_TARGET" "$PLUGIN_DIR"
log "Installed AGY plugin to $PLUGIN_DIR"

# Install standalone dream runner
mkdir -p "$(dirname "$RUNNER_BIN")"
cp "$TMP_DIR/src/scripts/run-dream.sh" "$RUNNER_BIN"
chmod 755 "$RUNNER_BIN"
log "Installed runner to $RUNNER_BIN"

# Resolve systemd OnCalendar schedule
RESOLVED_CALENDAR="*-*-* 03:00:00"
if [ -n "$DREAM_ON_CALENDAR" ]; then
  RESOLVED_CALENDAR="$DREAM_ON_CALENDAR"
elif [ -n "$DREAM_TZ" ]; then
  CANDIDATE_CALENDAR="*-*-* 03:00:00 ${DREAM_TZ}"
  if command -v systemd-analyze >/dev/null 2>&1; then
    if systemd-analyze calendar "$CANDIDATE_CALENDAR" >/dev/null 2>&1; then
      RESOLVED_CALENDAR="$CANDIDATE_CALENDAR"
    else
      warn "systemd-analyze rejected timezone calendar '$CANDIDATE_CALENDAR'; falling back to '$RESOLVED_CALENDAR'."
    fi
  else
    RESOLVED_CALENDAR="$CANDIDATE_CALENDAR"
  fi
fi

# Install user-level systemd service and timer
mkdir -p "$SYSTEMD_USER_DIR"

{
  cat <<EOF
[Unit]
Description=AGY Nightly Memory Consolidation (Dream)
After=network.target

[Service]
Type=oneshot
Nice=10
EnvironmentFile=-${UNIT_ENV_FILE}
Environment="DREAM_WORKDIR=${DREAM_WORKDIR}"
Environment="DREAM_SINCE=${DREAM_SINCE}"
Environment="DREAM_TIMEOUT=${DREAM_TIMEOUT}"
Environment="DREAM_OUT_DIR=${DREAM_OUT_DIR}"
EOF
  if [ -n "$DREAM_TZ" ]; then
    printf 'Environment="DREAM_TZ=%s"\n' "$DREAM_TZ"
  fi
  if [ -n "$DREAM_MODEL" ]; then
    printf 'Environment="DREAM_MODEL=%s"\n' "$DREAM_MODEL"
  fi
  cat <<'EOF'
ExecStart=%h/.local/bin/agy-dream
TimeoutStartSec=30m
StandardOutput=journal
StandardError=journal
EOF
} > "$SYSTEMD_USER_DIR/agy-dream.service"

cat > "$SYSTEMD_USER_DIR/agy-dream.timer" <<EOF
[Unit]
Description=Schedule AGY Nightly Memory Consolidation (Dream)

[Timer]
OnCalendar=${RESOLVED_CALENDAR}
RandomizedDelaySec=${DREAM_RANDOMIZED_DELAY}
Persistent=true
Unit=agy-dream.service

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now agy-dream.timer
log "Enabled user systemd timer agy-dream.timer (OnCalendar=${RESOLVED_CALENDAR}, RandomizedDelaySec=${DREAM_RANDOMIZED_DELAY})"

if command -v loginctl >/dev/null 2>&1; then
  LINGER_VAL="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)"
  if [ "$LINGER_VAL" != "yes" ]; then
    warn "User lingering is not enabled (Linger=${LINGER_VAL:-unknown}). Run 'sudo loginctl enable-linger $USER' so the timer fires even when logged out."
  fi
fi

if [ "$VERIFY" -eq 1 ]; then
  log "Running post-install verification..."
  agy plugin validate "$PLUGIN_DIR"

  if agy plugin list 2>/dev/null | grep -Eq 'agent-memory[[:space:]]*\(disabled'; then
    log "Enabling agent-memory plugin..."
    agy plugin enable agent-memory
  fi

  HEALTH_JSON="$(curl -fsS "${MEMORY_BASE_URL}/health")" || die "Health check failed against ${MEMORY_BASE_URL}/health"
  HEALTH_JSON="$HEALTH_JSON" node -e '
    const h = JSON.parse(process.env.HEALTH_JSON);
    if (!h?.d1?.ok) {
      console.error("Unexpected /health payload:", process.env.HEALTH_JSON);
      process.exit(1);
    }
    console.log(`[install] Edge health OK: d1.latest_seq=${h.d1.latest_seq}, homelab.ok=${h.homelab?.ok ?? false}`);
  '

  (
    cd "$HOME"
    node "$PLUGIN_DIR/skills/dream/scripts/dream-sync.mjs" export --clean >/dev/null
    node "$PLUGIN_DIR/skills/dream/scripts/dream-sync.mjs" cleanup >/dev/null
  )
  log "dream-sync export + cleanup check passed."

  systemctl --user is-active --quiet agy-dream.timer || die "agy-dream.timer is not active"
  systemctl --user list-timers agy-dream.timer --no-pager
fi

if [ "$RUN_NOW" -eq 1 ]; then
  log "Triggering immediate dream run via systemctl --user start agy-dream.service..."
  systemctl --user start agy-dream.service
fi

log "Installation complete. Useful commands:"
log "  systemctl --user status agy-dream.timer"
log "  systemctl --user start agy-dream.service"
log "  journalctl --user -u agy-dream.service -f"
