---
name: dream
description: >-
  Run a nightly or on-demand memory consolidation ("dream") cycle in Google
  Antigravity (AGY). Use when asked to dream, consolidate daily AGY sessions
  into long-term agent memory, audit/deduplicate/supersede memories locally
  with grep/rg, or enrich Cloudflare FTS5 failover keywords.
---

# Nightly Dream Memory Consolidation (AGY)

Consolidates recent Google Antigravity (AGY) session transcripts into the
distributed agent memory store (`$MEMORY_BASE_URL`, e.g. `https://memory.example.com`) by exporting
active memories locally into RAM tmpfs, auditing them with `rg`/`grep`, and
applying conflict-safe batch updates back to Cloudflare D1 (which replicates
automatically to the homelab Qdrant + GPU stack).

## Core Rules

1. **Never mutate `mirror.db` or Qdrant directly.** All writes go through
   Cloudflare D1 via `apply` (`POST /internal/batch`) or MCP tools
   (`memory_store`, `memory_update`, `memory_link`, `memory_forget`) so D1 stays
   canonical and avoids split-brain.
2. **Never materialize small files directly on NFS, Lustre, or archival spinning-disk arrays.**
   Always use `/dev/shm/agy-dream` (RAM tmpfs, default) or a dedicated local
   compressed volume (e.g., `/mnt/agent-memory-data/dream-cache`).
3. **Always pass `expected_sync_seq` on updates** (read from each exported
   Markdown file's YAML frontmatter). Never silently clobber edits made by a
   concurrent live session.
4. **Prefer `mode: "supersede"` over `in_place`** whenever a fact or decision
   changes, preserving belief history via a `supersedes` edge.
5. **Keep mutations concise** (~10–200 operations per nightly run) to respect
   D1 Free-tier write budgets and avoid polluting memory with ephemeral chatter.
6. **Never store secrets.** Do not save API keys, tokens, passwords, private
   SSH keys, or credential file contents in memories or links.

## Workflow

When installed globally as the `agent-memory` plugin, `dream-sync.mjs` is
available at `~/.gemini/config/plugins/agent-memory/skills/dream/scripts/dream-sync.mjs`
(in addition to `.agents/skills/dream/scripts/dream-sync.mjs` inside the
`memory-distributed` repository). Set `DREAM_SCRIPT` or use whichever path
exists in your environment.

### Step 1: Export Active Memories Locally

Materialize memories and graph links as YAML-frontmatter Markdown files +
`index.jsonl` into `/dev/shm/agy-dream`:

```bash
node .agents/skills/dream/scripts/dream-sync.mjs export --clean
# Or when invoked from the global plugin installation:
# node ~/.gemini/config/plugins/agent-memory/skills/dream/scripts/dream-sync.mjs export --clean
```

* When running directly on the homelab with Node 22+, you can read the local
  SQLite mirror with zero Cloudflare D1 reads:
  `node .agents/skills/dream/scripts/dream-sync.mjs export --source mirror --clean`
* To inspect only records changed in the last 24h, add `--updated-after 24h`.

### Step 2: Distill Today's AGY Session Transcripts

Extract user prompts and assistant conclusions from recent AGY transcripts
(`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`),
excluding your own current conversation ID:

```bash
node .agents/skills/dream/scripts/dream-sync.mjs sessions --since 24h --clean --exclude-id <current-conversation-id>
```

Check `/dev/shm/agy-dream/sessions-index.json`. If `session_count` is `0` and
no memory hygiene is requested, skip to Step 5.

### Step 3: Local Grep, Cross-Check & Consolidation

Use `rg` (or `grep -rn` / `grep -rni` when `rg` is not installed, e.g., on
compute clusters) across `/dev/shm/agy-dream/memories/` and
`/dev/shm/agy-dream/sessions/` to identify:

1. **New durable knowledge** (`store`): reusable `fact`, `preference`,
   `decision`, or `procedural` lessons from today's sessions. Skip transient
   debugging noise unless it revealed a lasting root cause or guardrail.
2. **Changed facts / contradictions** (`update`, `mode: "supersede"`): grep
   `/dev/shm/agy-dream/memories/` for related topics before storing. Supersede
   outdated records with `expected_sync_seq` copied from their frontmatter.
3. **Episodic consolidation** (`store` + `link` + `forget`): merge multiple
   related `episodic` entries into one concise `fact` or `procedural` memory,
   link with `relation: "derived_from"`, and soft-delete (`hard: false`) or
   archive the noisy raw entries.
4. **Failover keyword enrichment** (`enrich`): for high-importance memories
   whose `enriched_terms` is empty, add 5–10 synonyms/acronyms/domain terms so
   Cloudflare D1 FTS5 backup search finds them even if the homelab is offline.

### Step 4: Dry-Run & Apply Batch Plan

Write your planned operations to `/dev/shm/agy-dream/plan.json` following
[references/batch-schema.md](./references/batch-schema.md), validate with
`--dry-run`, then apply:

```bash
node .agents/skills/dream/scripts/dream-sync.mjs apply /dev/shm/agy-dream/plan.json --dry-run
node .agents/skills/dream/scripts/dream-sync.mjs apply /dev/shm/agy-dream/plan.json
```

* **If `conflicts > 0`:** A live agent modified those memories since Step 1.
  Fetch the latest version via `memory_get` (or re-run `export`), merge your
  change against the new `sync_seq`, and re-apply only the conflicted items.
* Alternatively, for small runs (<10 edits), you may invoke the MCP tools
  (`memory_store`, `memory_update`, `memory_link`, `memory_forget`) directly.

### Step 5: Verify & Clean Up

1. Check edge + homelab health:
   ```bash
   curl -fsS "${MEMORY_BASE_URL}/health"
   ```
   Confirm `d1.ok === true`. If `homelab.reachable === true`, confirm
   `homelab.last_seq` catches up to `d1.latest_seq` within ~30s. (If a
   scheduled GPU job paused the inference containers, D1 durability is still
   intact and Qdrant will auto-sync on restart.)
2. Remove the temporary workspace:
   ```bash
   node .agents/skills/dream/scripts/dream-sync.mjs cleanup
   ```
3. Report a concise summary: sessions reviewed, memories added/superseded/
   consolidated/enriched, any conflicts resolved, and final `d1.latest_seq`.

## Scheduling in AGY

For nightly autonomous runs in AGY (e.g., `/schedule` daemon cron at 03:00
local time or global installation under `~/.gemini/config/skills/dream/`), see
[references/batch-schema.md](./references/batch-schema.md).
