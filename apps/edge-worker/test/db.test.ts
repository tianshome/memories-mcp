import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  forgetMemory,
  getD1Session,
  getMemory,
  linkMemories,
  listEventsAfter,
  listMemories,
  searchD1FtsBackup,
  storeMemory,
  touchMemories,
  updateEnrichedTerms,
  updateMemory,
} from "../src/db.js";
import { createTestD1, type TestD1Context } from "./d1-mock.js";

describe("D1 store, FTS5 triggers, supersede, and graph backup search", () => {
  let ctx: TestD1Context;

  beforeEach(() => {
    ctx = createTestD1();
  });

  afterEach(() => {
    ctx.close();
  });

  it("stores, deduplicates by normalized content hash, lists, and forgets memories", async () => {
    const session = getD1Session(ctx.db, "write");

    const stored = await storeMemory(session, "default", {
      title: "Postgres tuning",
      content: "Set   shared_buffers to 25% of system RAM on dedicated nodes.",
      scope: "infra",
      memory_type: "decision",
      tags: ["postgres", "database"],
      keywords: ["shared_buffers", "ram"],
      metadata: { source: "runbook" },
      importance: 0.9,
      confidence: 0.95,
    });

    expect(stored.created).toBe(true);
    expect(stored.deduped).toBe(false);
    expect(stored.memory.sync_seq).toBe(1);
    expect(stored.event?.seq).toBe(1);
    expect(stored.event?.memory?.sync_seq).toBe(1);

    // Exact hash dedupe with different whitespace/casing in the same scope
    const deduped = await storeMemory(session, "default", {
      content: "  set shared_buffers   to 25% of SYSTEM ram on dedicated nodes. ",
      scope: "infra",
      memory_type: "decision",
      tags: [],
      keywords: [],
      metadata: {},
      importance: 0.5,
      confidence: 0.8,
    });

    expect(deduped.created).toBe(false);
    expect(deduped.deduped).toBe(true);
    expect(deduped.memory.id).toBe(stored.memory.id);
    expect(deduped.event).toBeNull();

    // Same content in a different scope creates a distinct record
    const otherScope = await storeMemory(session, "default", {
      content: "Set shared_buffers to 25% of system RAM on dedicated nodes.",
      scope: "staging",
      memory_type: "decision",
      tags: ["staging"],
      keywords: [],
      metadata: {},
      importance: 0.6,
      confidence: 0.9,
    });
    expect(otherScope.created).toBe(true);
    expect(otherScope.memory.sync_seq).toBe(2);

    const listed = await listMemories(session, "default", {
      scope: "infra",
      status: "active",
      tags: ["postgres"],
      limit: 20,
      offset: 0,
    });
    expect(listed.total).toBe(1);
    expect(listed.memories[0]?.id).toBe(stored.memory.id);

    // Soft delete hides from active list & getMemory and emits delete event
    const forgotten = await forgetMemory(session, "default", {
      id: stored.memory.id,
      hard: false,
    });
    expect(forgotten.ok).toBe(true);
    expect(forgotten.event?.op).toBe("delete");
    expect(forgotten.event?.memory).toBeNull();
    expect(forgotten.event?.seq).toBe(3);

    expect(await getMemory(session, "default", stored.memory.id)).toBeNull();

    const events = await listEventsAfter(session, 0, 10);
    expect(events.latest_seq).toBe(3);
    expect(events.has_more).toBe(false);
    expect(events.events.map((e) => [e.seq, e.op, e.memory_id])).toEqual([
      [1, "upsert", stored.memory.id],
      [2, "upsert", otherScope.memory.id],
      [3, "delete", stored.memory.id],
    ]);
  });

  it("does NOT trigger memories_fts rewrite when bumping access_count/last_accessed_at, but DOES rewrite when updating enriched_terms", async () => {
    const session = getD1Session(ctx.db, "write");
    const stored = await storeMemory(session, "default", {
      title: "Cloudflare D1",
      content: "Use D1 sessions API for sequential read consistency.",
      scope: "edge",
      memory_type: "fact",
      tags: ["cloudflare"],
      keywords: ["d1"],
      metadata: {},
      importance: 0.8,
      confidence: 0.9,
    });

    const snapshotFts = () =>
      ctx.rawDb
        .prepare("SELECT id, hex(block) AS h FROM memories_fts_data ORDER BY id")
        .all();

    const beforeTouch = snapshotFts();

    await touchMemories(session, "default", [stored.memory.id], 1_700_000_000_000);
    await touchMemories(session, "default", [stored.memory.id], 1_700_000_100_000);

    const afterTouch = snapshotFts();
    expect(afterTouch).toEqual(beforeTouch);

    const fetched = await getMemory(session, "default", stored.memory.id, false);
    expect(fetched?.memory.access_count).toBe(2);
    expect(fetched?.memory.last_accessed_at).toBe(1_700_000_100_000);

    // Updating enriched_terms MUST trigger column-scoped memories_au and index the new term
    const enriched = await updateEnrichedTerms(
      session,
      "default",
      stored.memory.id,
      "sqlite read replica linearizability",
    );
    expect(enriched.ok).toBe(true);

    const afterEnrich = snapshotFts();
    expect(afterEnrich).not.toEqual(beforeTouch);

    const backupHits = await searchD1FtsBackup(session, "default", {
      query: "linearizability",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(backupHits).toHaveLength(1);
    expect(backupHits[0]?.memory.id).toBe(stored.memory.id);
  });

  it("handles supersede mode cleanly with link creation, dual events, and same-content replacement", async () => {
    const session = getD1Session(ctx.db, "write");
    const v1 = await storeMemory(session, "default", {
      title: "Embedding model",
      content: "Use Qwen3-Embedding-0.6B with Q8_0 quantization.",
      scope: "arch",
      memory_type: "decision",
      tags: ["ml"],
      keywords: ["qwen3"],
      metadata: {},
      importance: 0.85,
      confidence: 0.9,
    });

    const superseded = await updateMemory(session, "default", {
      id: v1.memory.id,
      mode: "supersede",
      content: "Use Qwen3-Embedding-0.6B with Q8_0 quantization.", // identical content allowed!
      title: "Embedding model v2",
      importance: 0.95,
    });

    expect(superseded.superseded_memory?.status).toBe("superseded");
    expect(superseded.superseded_memory?.superseded_by).toBe(superseded.memory.id);
    expect(superseded.memory.status).toBe("active");
    expect(superseded.link?.relation).toBe("supersedes");
    expect(superseded.link?.src_id).toBe(superseded.memory.id);
    expect(superseded.link?.dst_id).toBe(v1.memory.id);
    expect(superseded.events).toHaveLength(2);
    expect(superseded.events[0]?.memory?.status).toBe("superseded");
    expect(superseded.events[1]?.memory?.status).toBe("active");

    const activeRecall = await searchD1FtsBackup(session, "default", {
      query: "Qwen3 quantization",
      limit: 10,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(activeRecall.map((r) => r.memory.id)).toEqual([superseded.memory.id]);

    const withSuperseded = await searchD1FtsBackup(session, "default", {
      query: "Qwen3 quantization",
      limit: 10,
      include_superseded: true,
      include_links: true,
      rerank: true,
    });
    expect(withSuperseded.map((r) => r.memory.id)).toContain(v1.memory.id);
  });

  it("performs tiered FTS5 search with adversarial punctuation and 1-hop memory_links expansion", async () => {
    const session = getD1Session(ctx.db, "write");

    const seed = await storeMemory(session, "default", {
      title: "Homelab tunnel",
      content: "Cloudflare VPC connects edge worker to 127.0.0.1:8790.",
      scope: "infra",
      memory_type: "fact",
      tags: ["vpc"],
      keywords: ["tunnel"],
      metadata: {},
      importance: 0.8,
      confidence: 0.9,
    });

    // Zero keyword overlap with query "Cloudflare tunnel"
    const neighbor = await storeMemory(session, "default", {
      title: "GPU allocator",
      content: "RTX 3070 hosts llama.cpp CUDA inference containers.",
      scope: "infra",
      memory_type: "procedural",
      tags: ["gpu"],
      keywords: ["cuda"],
      metadata: {},
      importance: 0.9,
      confidence: 0.95,
    });

    await linkMemories(session, "default", {
      src_id: seed.memory.id,
      dst_id: neighbor.memory.id,
      relation: "relates_to",
      weight: 0.9,
    });

    const hits = await searchD1FtsBackup(session, "default", {
      query: 'Cloudflare: "tunnel" OR NOT (nonexistent_token_xyz)',
      limit: 10,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });

    expect(hits.length).toBe(2);
    expect(hits[0]?.memory.id).toBe(seed.memory.id);
    expect(hits[0]?.match_source).toBe("edge_fts_backup");
    expect(hits[1]?.memory.id).toBe(neighbor.memory.id);
    expect(hits[1]?.match_source).toBe("edge_graph_expansion");
    expect(hits[1]?.links?.length).toBeGreaterThanOrEqual(1);
  });
});
