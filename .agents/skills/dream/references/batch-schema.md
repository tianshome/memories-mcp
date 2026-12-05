# Dream Batch Plan Reference & AGY Scheduling

## 1. Exported Markdown Frontmatter Format

Each file under `/dev/shm/agy-dream/memories/<scope>/<memory_type>/<id>.md`
contains YAML frontmatter with the fields needed for conflict-safe updates:

```markdown
---
id: "01JABCDEF0123456789ABCDEFG"
sync_seq: 42
tenant_id: "default"
scope: "project:memory-distributed"
memory_type: "decision"
status: "active"
importance: 0.85
confidence: 0.95
tags: ["cloudflare", "d1"]
keywords: ["fts5", "sync_seq"]
enriched_terms: "sqlite lexical failover backup"
superseded_by: null
created_at: 1764960000000
updated_at: 1764960000000
updated_iso: "2026-12-05T18:40:00.000Z"
expires_at: null
links:
  - "derived_from (0.9) -> 01J00000000000000000000001"
---

# Decision Title

Canonical atomic memory body text.
```

Always copy `sync_seq` from the frontmatter into `expected_sync_seq` when
planning an `update` operation.

---

## 2. Batch Plan JSON Schema (`POST /internal/batch`)

`dream-sync.mjs apply <plan.json>` splits `operations` into chunks of up to 50
and sends each chunk to `POST ${MEMORY_BASE_URL}/internal/batch`.

```json
{
  "tenant_id": "default",
  "operations": [
    {
      "op": "store",
      "input": {
        "title": "Homelab Docker GPU runtime workaround",
        "content": "Set runtime: runc alongside deploy.resources.reservations.devices in docker-compose.yml on Ubuntu 20.04 host so llama.cpp:server-cuda avoids clone3 EPERM.",
        "scope": "project:memory-distributed",
        "memory_type": "procedural",
        "tags": ["homelab", "docker", "gpu"],
        "keywords": ["runc", "clone3", "llama.cpp"],
        "importance": 0.85,
        "confidence": 0.95
      }
    },
    {
      "op": "update",
      "input": {
        "id": "01JABCDEF0123456789ABCDEFG",
        "mode": "supersede",
        "expected_sync_seq": 42,
        "title": "Updated decision title",
        "content": "Refined decision text superseding the older belief.",
        "importance": 0.9
      }
    },
    {
      "op": "enrich",
      "memory_id": "01JABCDEF0123456789ABCDEFG",
      "enriched_terms": "nvidia-container-runtime glibc container startup crash"
    },
    {
      "op": "link",
      "input": {
        "src_id": "01JNEWID000000000000000001",
        "dst_id": "01JOLDRAW00000000000000002",
        "relation": "derived_from",
        "weight": 0.9
      }
    },
    {
      "op": "forget",
      "input": {
        "id": "01JOLDRAW00000000000000002",
        "hard": false,
        "reason": "Consolidated into procedural memory during nightly dream cycle"
      }
    }
  ]
}
```

### Handling Conflicts

If another agent updated a memory between `export` and `apply`, `/internal/batch`
skips only that conflicting operation (other operations in the batch still
commit) and returns:

```json
{
  "index": 1,
  "op": "update",
  "ok": false,
  "conflict": true,
  "memory_id": "01JABCDEF0123456789ABCDEFG",
  "expected_sync_seq": 42,
  "actual_sync_seq": 45,
  "error": "Memory 01JABCDEF0123456789ABCDEFG conflict: expected sync_seq 42, actual 45"
}
```

Resolve by fetching the latest record (`memory_get`), reconciling your edit
with the live version, and re-applying with `expected_sync_seq: 45`.

---

## 3. Running & Scheduling in Google Antigravity (AGY)

### Installing Globally vs. Workspace-Only

* **Workspace-scoped (already active here):** `.agents/skills/dream/` is
  auto-discovered by AGY whenever working inside `memory-distributed`.
* **Machine-global across all repos:** Symlink into AGY's global skills folder:
  ```bash
  mkdir -p ~/.gemini/config/skills
  ln -s "$(pwd)/.agents/skills/dream" ~/.gemini/config/skills/dream
  ```

### Scheduling Nightly Runs via AGY `/schedule`

Inside an AGY session, use `/schedule` (standing daemon cron):

* **Cron:** `0 3 * * *` (03:00 daily; jittered by default unless exact timing
  is requested)
* **Daemon:** `IsDaemon: true`
* **Prompt:**
  > Load the `dream` skill and run a nightly memory consolidation cycle over the
  > last 24h of AGY sessions. Export memories to `/dev/shm/agy-dream`, review
  > changes conservatively, dry-run then apply the batch plan, verify `/health`,
  > and clean up `/dev/shm/agy-dream`.

### Notes on Homelab Scheduled GPU Jobs

* Because `POST /internal/batch` commits directly to Cloudflare D1 first, the
  nightly dream run succeeds even if your GPU is busy or `llama-embed` /
  `llama-rerank` are stopped during another scheduled job.
* Once `agent-memory-node` and the GPU containers are running again, the
  homelab pull-sync loop (`GET /internal/sync?after=<last_seq>`) catches up
  automatically within ~30 seconds.
