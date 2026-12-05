import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EdgeWorkerEnv } from "../src/env.js";
import {
  checkHomelabHealth,
  getCircuitBreakerState,
  resetCircuitBreaker,
} from "../src/homelab-client.js";
import { MemoryService } from "../src/memory-service.js";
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

describe("MemoryService recall, hydration, tail-merge, and circuit breaker failover", () => {
  let d1Ctx: TestD1Context;

  beforeEach(() => {
    d1Ctx = createTestD1();
    resetCircuitBreaker();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetCircuitBreaker();
    d1Ctx.close();
  });

  it("filters deleted/superseded IDs via D1 hydration and merges fresh D1 tail when d1_latest_seq > indexed_up_to_seq", async () => {
    const { ctx, flush } = makeExecCtx();

    const deletedDuringSync = await new MemoryService(
      { DB: d1Ctx.db },
      ctx,
    ).store({
      content: "Obsolete thermal throttling policy",
      scope: "ops",
      memory_type: "fact",
      tags: [],
      keywords: [],
      metadata: {},
      importance: 0.5,
      confidence: 0.9,
    });
    const activeOld = await new MemoryService({ DB: d1Ctx.db }, ctx).store({
      content: "Cryogenic magnetic superconductor zero resistance note",
      scope: "ops",
      memory_type: "fact",
      tags: ["physics"],
      keywords: [],
      metadata: {},
      importance: 0.8,
      confidence: 0.9,
    });
    await new MemoryService({ DB: d1Ctx.db }, ctx).forget({
      id: deletedDuringSync.memory.id,
      hard: false,
    });
    const freshUnindexed = await new MemoryService({ DB: d1Ctx.db }, ctx).store({
      content: "Fresh unindexed quantum magnet protocol",
      scope: "ops",
      memory_type: "decision",
      tags: ["quantum"],
      keywords: ["magnet"],
      metadata: {},
      importance: 0.9,
      confidence: 0.95,
    });
    await flush();
    resetCircuitBreaker();

    // Homelab only indexed up to seq 2 (misses soft-delete seq 3 and fresh write seq 4)
    const vpcFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/internal/search")) {
        return Response.json({
          hits: [
            { id: deletedDuringSync.memory.id, score: 0.95, rerank_score: 0.95 },
            { id: activeOld.memory.id, score: 0.88, rerank_score: 0.88 },
          ],
          indexed_up_to_seq: 2,
          mode: "hybrid_rerank",
        });
      }
      return Response.json({ ok: true, processed: 1, last_seq: 4 });
    });

    const env: EdgeWorkerEnv = {
      DB: d1Ctx.db,
      INTERNAL_SYNC_SECRET: "sync-secret",
      HOMELAB_VPC: { fetch: vpcFetch } as unknown as Fetcher,
    };

    const service = new MemoryService(env, ctx);
    const res = await service.recall({
      query: "quantum magnet",
      scope: "ops",
      limit: 10,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    await flush();

    expect(res.meta.backend).toBe("homelab_hybrid");
    expect(res.meta.degraded).toBe(false);
    expect(res.meta.indexed_up_to_seq).toBe(2);

    const ids = res.results.map((r) => r.memory.id);
    expect(ids).not.toContain(deletedDuringSync.memory.id);
    expect(ids).toContain(activeOld.memory.id);
    expect(ids).toContain(freshUnindexed.memory.id);

    const tailItem = res.results.find((r) => r.memory.id === freshUnindexed.memory.id);
    expect(tailItem?.match_source).toBe("edge_fresh_tail");
  });

  it("opens circuit breaker after 2 consecutive failures for 30s (<30ms fast fallback) and recovers on half-open probe", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));

    const { ctx, flush } = makeExecCtx();
    let homelabUp = false;
    let searchCalls = 0;

    const vpcFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/internal/search")) {
        searchCalls += 1;
        if (!homelabUp) {
          throw new Error("ProxyError: connection_refused");
        }
        return Response.json({
          hits: [],
          indexed_up_to_seq: 1,
          mode: "hybrid_rerank",
        });
      }
      if (url.endsWith("/internal/ingest")) {
        if (!homelabUp) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return Response.json({ ok: true, processed: 1, last_seq: 1 });
      }
      return Response.json({
        ok: homelabUp,
        qdrant: homelabUp,
        embedder: homelabUp,
        reranker: homelabUp,
        last_seq: 1,
        model_embed: "qwen3-embed",
        model_rerank: "qwen3-rerank",
        vector_dim: 1024,
      });
    });

    const env: EdgeWorkerEnv = {
      DB: d1Ctx.db,
      INTERNAL_SYNC_SECRET: "sync-secret",
      HOMELAB_TIMEOUT_MS: "500",
      HOMELAB_VPC: { fetch: vpcFetch } as unknown as Fetcher,
    };

    const service = new MemoryService(env, ctx);
    // Avoid tripping breaker via background ingest before recall test
    const stored = await service.store({
      content: "Outage fallback validation with superconducting turbine metrics",
      scope: "chaos",
      memory_type: "fact",
      tags: ["chaos"],
      keywords: ["turbine"],
      metadata: {},
      importance: 0.9,
      confidence: 0.9,
    });
    await flush();
    resetCircuitBreaker();
    searchCalls = 0;

    // Failure #1
    const r1 = await service.recall({
      query: "superconducting turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(r1.meta.backend).toBe("cloudflare_fts_backup");
    expect(r1.meta.degraded).toBe(true);
    expect(r1.results[0]?.memory.id).toBe(stored.memory.id);
    expect(getCircuitBreakerState().state).toBe("closed");

    // Failure #2 opens circuit for 30s
    const r2 = await service.recall({
      query: "superconducting turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(r2.meta.backend).toBe("cloudflare_fts_backup");
    expect(r2.meta.degraded).toBe(true);
    expect(getCircuitBreakerState().state).toBe("open");
    expect(searchCalls).toBe(2);

    // Call #3 while circuit is open must NOT hit VPC fetch and must finish in <30ms
    const t0 = performance.now();
    const r3 = await service.recall({
      query: "superconducting turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    const elapsedMs = performance.now() - t0;
    expect(searchCalls).toBe(2);
    expect(elapsedMs).toBeLessThan(30);
    expect(r3.meta.backend).toBe("cloudflare_fts_backup");
    expect(r3.meta.degraded).toBe(true);
    expect(r3.meta.fallback_reason).toContain("circuit breaker open");

    // Advance 30s, bring homelab back up -> half-open probe succeeds and closes circuit
    vi.advanceTimersByTime(30_000);
    homelabUp = true;

    const r4 = await service.recall({
      query: "superconducting turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(searchCalls).toBe(3);
    expect(r4.meta.backend).toBe("homelab_hybrid");
    expect(r4.meta.degraded).toBe(false);
    expect(getCircuitBreakerState().state).toBe("closed");

    // Also verify health check resets an open circuit when homelab reports ok:true
    homelabUp = false;
    await service.recall({
      query: "turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    await service.recall({
      query: "turbine",
      limit: 5,
      include_superseded: false,
      include_links: true,
      rerank: true,
    });
    expect(getCircuitBreakerState().state).toBe("open");

    homelabUp = true;
    const health = await checkHomelabHealth(env);
    expect(health.reachable).toBe(true);
    expect(health.health?.ok).toBe(true);
    expect(getCircuitBreakerState().state).toBe("closed");
  });
});
