# memories-mcp

Distributed hybrid agent memory system combining a Cloudflare Workers + D1 edge MCP gateway with a homelab Qdrant + `llama.cpp` GPU semantic embedding and cross-encoder reranking node.

## Architecture Overview

- **Edge Primary & MCP Gateway (`apps/edge-worker`)**: Authoritative Cloudflare D1 store with transactional sync journal (`memory_events`), content-hash deduplication, Streamable HTTP MCP server (`/mcp` with 7 tools, 3 resources, and 2 prompts), and automatic circuit-broken failover to D1 FTS5 + 1-hop graph expansion when the homelab node is unreachable.
- **Homelab Semantic Node (`apps/homelab`)**: Private Workers VPC / Cloudflare Tunnel target running Qdrant (scalar `int8` quantized dense HNSW + IDF sparse BM25 with RRF fusion), `llama.cpp` CUDA inference (`Qwen3-Embedding-0.6B` + `bge-reranker-v2-m3`), and a Node 22 `node:sqlite` sync mirror that stays synchronized via live push (`/internal/ingest`) and periodic delta pulls (`/internal/sync`).
- **Nightly Consolidation (`dream` skill)**: Exports active memories into `/dev/shm/agy-dream` for fast local `rg`/`grep` auditing and applies optimistic-concurrency batch updates (`POST /internal/batch`).

## Workspace Structure

- `packages/shared` (`@memory/shared`): Shared Zod v4 schemas, TypeScript DTOs, content normalization/hashing, RRF fusion, salience decay scoring, and FTS5 query sanitization utilities.
- `apps/edge-worker` (`@memory/edge-worker`): Cloudflare Worker exposing `/mcp`, `/health`, keyset snapshot export (`/internal/export`), optimistic-locking batch mutations (`/internal/batch`), and sync/enrichment endpoints.
- `apps/homelab` (`@memory/homelab`): Homelab memory node (`Qdrant` + `llama.cpp` embedder/reranker + SQLite sync mirror) and `docker-compose.yml`.
- `.agents/skills/dream`: Google Antigravity (AGY) `dream` skill (`SKILL.md`, `scripts/dream-sync.mjs`, `references/batch-schema.md`) for nightly local-grep consolidation of daily sessions into memory.
- `plugins/agent-memory`: Agent Memory plugin manifest, guidelines (`rules/AGENTS.md`), and MCP client configuration template (`mcp_config.template.json`).
- `scripts/install.sh`: One-line installer for deploying the global `agent-memory` AGY plugin and user-level `systemd` nightly dream timer (`agy-dream.timer`).
- `scripts/run-dream.sh`: Non-interactive wrapper script for scheduled nightly `dream` consolidation runs.
- `benchmarks`: Homelab CPU vs GPU (`Q8_0` / `FP16`) embedding and reranking benchmark scripts and reports.
- `test/e2e-failover.mjs`: Live end-to-end MCP, semantic recall, and failover/recovery chaos verification suite.

## Configuration & Secrets Setup

All real secrets, tokens, hostnames, and Cloudflare resource identifiers are excluded from version control via `.gitignore`.

### 1. Edge Worker (`apps/edge-worker`)

1. Copy `apps/edge-worker/wrangler.example.jsonc` to `apps/edge-worker/wrangler.jsonc` (gitignored) and fill in your Cloudflare `account_id`, custom domain `pattern`, D1 `database_id`, and Workers VPC `service_id`.
2. Apply the D1 schema migration inside `apps/edge-worker`:
   ```bash
   npx wrangler d1 migrations apply agent-memory-db --remote
   ```
3. Provision Worker secrets:
   ```bash
   npx wrangler secret put MCP_API_KEY
   npx wrangler secret put INTERNAL_SYNC_SECRET
   ```
4. Deploy the Worker (`npm run deploy --workspace=@memory/edge-worker`).

### 2. Homelab Node (`apps/homelab`)

1. Copy `apps/homelab/.env.example` to `apps/homelab/.env` (gitignored, `chmod 600`) and set `INTERNAL_SYNC_SECRET` (matching the Worker secret), `CLOUDFLARE_SYNC_URL`, and `MEMORY_DATA_DIR`.
2. Download `Qwen3-Embedding-0.6B-Q8_0.gguf` and `bge-reranker-v2-m3-Q8_0.gguf` into `${MEMORY_DATA_DIR}/models` and ensure `${MEMORY_DATA_DIR}/{qdrant,sqlite}` exist.
3. Launch the homelab stack:
   ```bash
   docker compose --env-file apps/homelab/.env -f apps/homelab/docker-compose.yml up -d
   ```

### 3. Local Scripts, Dream Sync & E2E Verification

1. Copy `.env.example` to `.env.secrets` (gitignored, `chmod 600`) and configure `MCP_API_KEY`, `INTERNAL_SYNC_SECRET`, and `MEMORY_BASE_URL` (plus `MCP_BASE_URL` and `HOMELAB_SSH_TARGET` if running `test/e2e-failover.mjs`).
2. Configure your MCP client using `plugins/agent-memory/mcp_config.template.json` as a reference (if writing a concrete file locally inside `plugins/agent-memory/`, name it `mcp_config.json`, which is gitignored).

## Quick Client Install (User-level systemd + AGY)

Install the global `agent-memory` AGY plugin (`~/.gemini/config/plugins/agent-memory`), standalone runner (`~/.local/bin/agy-dream`), XDG secrets (`~/.config/agy-memory/.env.secrets`), and nightly 03:00 `systemd --user` timer (`agy-dream.timer`) in one command:

```bash
curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | bash
```

Non-interactive deployment from an existing `.env.secrets` file (with explicit timezone):

```bash
curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | bash -s -- --secrets-file /path/to/.env.secrets --tz America/Toronto
```

Non-interactive deployment via environment variables:

```bash
curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | \
  MEMORY_BASE_URL=https://memory.example.com \
  MCP_API_KEY=your-mcp-key \
  INTERNAL_SYNC_SECRET=your-sync-secret \
  DREAM_TZ=America/Toronto \
  bash
```

Operations & cleanup:

```bash
systemctl --user status agy-dream.timer
systemctl --user start agy-dream.service   # trigger immediately (or run: agy-dream)
journalctl --user -u agy-dream.service -f
curl -fsSL https://raw.githubusercontent.com/tianshome/memories-mcp/main/scripts/install.sh | bash -s -- --uninstall
```

## Commands

```bash
npm install
npm run build
npm run typecheck
npm test
```
