# Agent Memory Guidelines

The `agent-memory` MCP tools (`memory_recall`, `memory_store`, `memory_get`, `memory_list`, `memory_update`, `memory_link`, `memory_forget`) connect to the shared distributed memory store at your configured memory MCP endpoint.

- **Recall before assuming:** Use `memory_recall` when cross-session context, user preferences, cluster environment quirks, or prior architectural decisions may be relevant.
- **Store durable knowledge:** Save reusable `fact`, `preference`, `decision`, and `procedural` lessons with an appropriate `scope` (e.g., `global`, `cluster:<name>`, or `project:<name>`).
- **Supersede rather than duplicate:** When an existing belief, configuration, or decision changes, prefer `memory_update` with `mode: "supersede"` to preserve belief history.
- **Never store secrets:** Never write API keys, bearer tokens, passwords, private keys, or `.env.secrets` values into memory entries or links.
- **Nightly / on-demand consolidation:** Use the `dream` skill to consolidate recent AGY sessions into long-term memory. Always materialize temporary files under `/dev/shm/agy-dream` (RAM tmpfs), never under NFS or Lustre home directories.
