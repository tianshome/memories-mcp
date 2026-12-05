import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exportMemories,
  getD1Session,
  linkMemories,
  listMemories,
  MemoryConflictError,
  storeMemory,
  updateMemory,
} from "../src/db.js";
import type { EdgeWorkerEnv } from "../src/env.js";
import { resetCircuitBreaker } from "../src/homelab-client.js";
import worker from "../src/index.js";
import { createTestD1, type TestD1Context } from "./d1-mock.js";

function makeExecCtx(): {
  ctx: ExecutionContext;
  flush: () => Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.allSettled(pending);
      pending.length = 0;
    },
  };
}

async function parseMcpResponse(res: Response): Promise<any> {
  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(dataLines[dataLines.length - 1] ?? "{}");
  }
  return JSON.parse(text);
}

describe("Dream worker features: export, batch, optimistic concurrency, and cursor/time filters", () => {
  let d1Ctx: TestD1Context;
  let env: EdgeWorkerEnv;
  let ingestCalls: Array<{ events: Array<{ seq: number; op: string; memory_id: string }> }>;
  const MCP_KEY = "test-mcp-key-dream-0123456789abcdef";
  const SYNC_SECRET = "test-sync-secret-dream-0123456789abcdef";

  beforeEach(() => {
    d1Ctx = createTestD1();
    resetCircuitBreaker();
    ingestCalls = [];
    env = {
      DB: d1Ctx.db,
      MCP_API_KEY: MCP_KEY,
      INTERNAL_SYNC_SECRET: SYNC_SECRET,
      DEFAULT_TENANT_ID: "default",
      HOMELAB_TIMEOUT_MS: "1000",
      HOMELAB_VPC: {
        fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/internal/ingest")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              events: Array<{ seq: number; op: string; memory_id: string }>;
            };
            ingestCalls.push(parsed);
            const lastSeq = parsed.events[parsed.events.length - 1]?.seq ?? 0;
            return Response.json({
              ok: true,
              processed: parsed.events.length,
              last_seq: lastSeq,
            });
          }
          return new Response("Not Found", { status: 404 });
        }),
      } as unknown as Fetcher,
    };
  });

  afterEach(() => {
    resetCircuitBreaker();
    d1Ctx.close();
  });

  it("supports keyset cursor pagination and created_after/updated_after filters in listMemories", async () => {
    const session = getD1Session(d1Ctx.db, "write");

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await storeMemory(session, "default", {
        title: `Memory ${i}`,
        content: `Distinct memory body number ${i}`,
        scope: "dream-list",
        memory_type: "episodic",
        tags: ["daily"],
        keywords: [],
        metadata: {},
        importance: 0.5,
        confidence: 0.9,
      });
      ids.push(res.memory.id);
    }

    // Set deterministic distinct timestamps so ordering and time-range filters are exact
    const baseTs = 1_700_000_000_000;
    for (let i = 0; i < ids.length; i++) {
      const ts = baseTs + i * 1_000;
      await session
        .prepare(`UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?`)
        .bind(ts, ts, ids[i])
        .run();
    }

    // Walk all 5 records via cursor pagination (limit 2 -> 2 + 2 + 1)
    const walked: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listMemories(session, "default", {
        scope: "dream-list",
        status: "active",
        limit: 2,
        offset: 0,
        cursor,
      });
      pages++;
      expect(page.total).toBe(5);
      walked.push(...page.memories.map((m) => m.id));
      cursor = page.next_cursor ?? undefined;
      if (pages < 3) {
        expect(page.has_more).toBe(true);
        expect(page.next_cursor).toBeTruthy();
      } else {
        expect(page.has_more).toBe(false);
        expect(page.next_cursor).toBeNull();
      }
    } while (cursor);

    expect(pages).toBe(3);
    expect(walked).toEqual([...ids].reverse());

    // Filter by updated_after / created_after (should return last 2 entries)
    const filtered = await listMemories(session, "default", {
      scope: "dream-list",
      status: "active",
      created_after: baseTs + 3_000,
      updated_after: baseTs + 3_000,
      limit: 20,
      offset: 0,
    });
    expect(filtered.total).toBe(2);
    expect(filtered.memories.map((m) => m.id)).toEqual([ids[4], ids[3]]);
  });

  it("enforces expected_sync_seq optimistic concurrency control in DB and MCP memory_update", async () => {
    const session = getD1Session(d1Ctx.db, "write");

    const created = await storeMemory(session, "default", {
      title: "Original Fact",
      content: "Initial claim before live edit.",
      scope: "concurrency",
      memory_type: "fact",
      tags: [],
      keywords: [],
      metadata: {},
      importance: 0.6,
      confidence: 0.9,
    });
    const staleSeq = created.memory.sync_seq;

    // Simulate a live agent editing the memory first
    const liveEdit = await updateMemory(session, "default", {
      id: created.memory.id,
      mode: "in_place",
      expected_sync_seq: staleSeq,
      content: "Live agent updated this fact at 02:05.",
    });
    expect(liveEdit.memory.sync_seq).toBeGreaterThan(staleSeq);

    // Stale in_place update throws MemoryConflictError
    await expect(
      updateMemory(session, "default", {
        id: created.memory.id,
        mode: "in_place",
        expected_sync_seq: staleSeq,
        content: "Dream worker stale overwrite attempt.",
      }),
    ).rejects.toBeInstanceOf(MemoryConflictError);

    // Stale supersede also throws MemoryConflictError
    await expect(
      updateMemory(session, "default", {
        id: created.memory.id,
        mode: "supersede",
        expected_sync_seq: staleSeq,
        content: "Dream worker stale supersede attempt.",
      }),
    ).rejects.toBeInstanceOf(MemoryConflictError);

    // Via MCP endpoint: returns isError: true with structured conflict metadata
    const { ctx, flush } = makeExecCtx();
    const mcpRes = await worker.fetch(
      new Request("https://memory.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${MCP_KEY}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "memory_update",
            arguments: {
              id: created.memory.id,
              mode: "in_place",
              expected_sync_seq: staleSeq,
              content: "Stale MCP overwrite",
            },
          },
        }),
      }),
      env,
      ctx,
    );
    await flush();

    const parsed = await parseMcpResponse(mcpRes);
    expect(parsed.result?.isError).toBe(true);
    const payload = JSON.parse(parsed.result.content[0].text);
    expect(payload.ok).toBe(false);
    expect(payload.conflict).toBe(true);
    expect(payload.expected_sync_seq).toBe(staleSeq);
    expect(payload.actual_sync_seq).toBe(liveEdit.memory.sync_seq);
  });

  it("exports snapshots via GET /internal/export with keyset cursor, links, status=all, and auth", async () => {
    const { ctx } = makeExecCtx();

    // Unauthenticated export must be rejected
    const unauth = await worker.fetch(
      new Request("https://memory.example.com/internal/export"),
      env,
      ctx,
    );
    expect(unauth.status).toBe(401);

    const session = getD1Session(d1Ctx.db, "write");
    const m1 = await storeMemory(session, "default", {
      title: "Node A",
      content: "Alpha record for export.",
      scope: "export-scope",
      memory_type: "fact",
      tags: ["a"],
      keywords: [],
      metadata: {},
      importance: 0.7,
      confidence: 0.9,
    });
    const m2 = await storeMemory(session, "default", {
      title: "Node B",
      content: "Beta record for export.",
      scope: "export-scope",
      memory_type: "decision",
      tags: ["b"],
      keywords: [],
      metadata: {},
      importance: 0.8,
      confidence: 0.9,
    });
    const m3 = await storeMemory(session, "default", {
      title: "Node C",
      content: "Gamma record to be superseded.",
      scope: "export-scope",
      memory_type: "episodic",
      tags: ["c"],
      keywords: [],
      metadata: {},
      importance: 0.5,
      confidence: 0.9,
    });

    await linkMemories(session, "default", {
      src_id: m2.memory.id,
      dst_id: m1.memory.id,
      relation: "derived_from",
      weight: 0.95,
    });

    const superseded = await updateMemory(session, "default", {
      id: m3.memory.id,
      mode: "supersede",
      content: "Gamma refined version.",
    });

    // Paginate active export via HTTP with limit=2
    const exportedIds: string[] = [];
    const seenLinks = new Set<string>();
    let cursor: string | null = null;
    let latestSeq = 0;

    do {
      const url = new URL("https://memory.example.com/internal/export");
      url.searchParams.set("scope", "export-scope");
      url.searchParams.set("limit", "2");
      if (cursor) url.searchParams.set("cursor", cursor);

      const res = await worker.fetch(
        new Request(url.toString(), {
          headers: { "X-Internal-Secret": SYNC_SECRET },
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        memories: Array<{ id: string }>;
        links: Array<{ src_id: string; dst_id: string; relation: string }>;
        next_cursor: string | null;
        has_more: boolean;
        latest_seq: number;
      };
      exportedIds.push(...body.memories.map((m) => m.id));
      for (const l of body.links) {
        seenLinks.add(`${l.src_id}->${l.dst_id}:${l.relation}`);
      }
      latestSeq = body.latest_seq;
      cursor = body.next_cursor;
    } while (cursor);

    expect(exportedIds.sort()).toEqual(
      [m1.memory.id, m2.memory.id, superseded.memory.id].sort(),
    );
    expect(seenLinks.has(`${m2.memory.id}->${m1.memory.id}:derived_from`)).toBe(true);
    expect(latestSeq).toBe(superseded.memory.sync_seq);

    // status=all includes superseded m3 too
    const allRes = await exportMemories(session, "default", {
      scope: "export-scope",
      status: "all",
      limit: 50,
    });
    expect(allRes.memories.map((m) => m.id)).toContain(m3.memory.id);
    expect(allRes.memories).toHaveLength(4);
  });

  it("executes mixed POST /internal/batch mutations, surfaces conflicts per item, and pushes one homelab ingest batch", async () => {
    const { ctx, flush } = makeExecCtx();

    // Reject unauth
    const unauth = await worker.fetch(
      new Request("https://memory.example.com/internal/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operations: [] }),
      }),
      env,
      ctx,
    );
    expect(unauth.status).toBe(401);

    const session = getD1Session(d1Ctx.db, "write");
    const seedA = await storeMemory(session, "default", {
      title: "Seed A",
      content: "Raw episodic note from morning session.",
      scope: "dream-batch",
      memory_type: "episodic",
      tags: ["raw"],
      keywords: [],
      metadata: {},
      importance: 0.4,
      confidence: 0.8,
    });
    const seedB = await storeMemory(session, "default", {
      title: "Seed B",
      content: "Existing preference to enrich and test conflict.",
      scope: "dream-batch",
      memory_type: "preference",
      tags: ["style"],
      keywords: [],
      metadata: {},
      importance: 0.8,
      confidence: 0.9,
    });

    const batchRes = await worker.fetch(
      new Request("https://memory.example.com/internal/batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": SYNC_SECRET,
        },
        body: JSON.stringify({
          operations: [
            {
              op: "store",
              input: {
                title: "Consolidated Lesson",
                content: "Synthesized procedural rule from today's sessions.",
                scope: "dream-batch",
                memory_type: "procedural",
                tags: ["dream-consolidated"],
                importance: 0.9,
              },
            },
            {
              op: "update",
              input: {
                id: seedB.memory.id,
                mode: "in_place",
                expected_sync_seq: seedB.memory.sync_seq,
                importance: 0.95,
              },
            },
            {
              // Intentional conflict: uses old sync_seq after op #1 bumped it!
              op: "update",
              input: {
                id: seedB.memory.id,
                mode: "in_place",
                expected_sync_seq: seedB.memory.sync_seq,
                content: "Should conflict and not overwrite",
              },
            },
            {
              op: "enrich",
              memory_id: seedB.memory.id,
              enriched_terms: "coding style formatting preferences",
            },
            {
              op: "link",
              input: {
                src_id: seedB.memory.id,
                dst_id: seedA.memory.id,
                relation: "relates_to",
                weight: 0.8,
              },
            },
            {
              op: "forget",
              input: {
                id: seedA.memory.id,
                hard: false,
              },
            },
          ],
        }),
      }),
      env,
      ctx,
    );
    await flush();

    expect(batchRes.status).toBe(200);
    const body = (await batchRes.json()) as {
      ok: boolean;
      processed: number;
      succeeded: number;
      failed: number;
      conflicts: number;
      pushed_events: number;
      results: Array<{
        index: number;
        op: string;
        ok: boolean;
        conflict?: boolean;
        actual_sync_seq?: number;
      }>;
    };

    expect(body.ok).toBe(false); // 1 conflict item
    expect(body.processed).toBe(6);
    expect(body.succeeded).toBe(5);
    expect(body.failed).toBe(1);
    expect(body.conflicts).toBe(1);
    expect(body.results[2]?.ok).toBe(false);
    expect(body.results[2]?.conflict).toBe(true);
    expect(body.results[2]?.actual_sync_seq).toBeGreaterThan(seedB.memory.sync_seq);

    // 3 emitted sync events (store, update, forget) pushed in ONE single homelabIngest call
    expect(body.pushed_events).toBe(3);
    expect(ingestCalls).toHaveLength(1);
    expect(ingestCalls[0]?.events).toHaveLength(3);
  });
});
