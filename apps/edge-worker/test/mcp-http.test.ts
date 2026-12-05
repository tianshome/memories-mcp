import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("HTTP worker auth, internal sync/enrich, and MCP protocol endpoints", () => {
  let d1Ctx: TestD1Context;
  let env: EdgeWorkerEnv;
  const MCP_KEY = "test-mcp-key-0123456789abcdef";
  const SYNC_SECRET = "test-sync-secret-0123456789abcdef";

  beforeEach(() => {
    d1Ctx = createTestD1();
    resetCircuitBreaker();
    env = {
      DB: d1Ctx.db,
      MCP_API_KEY: MCP_KEY,
      INTERNAL_SYNC_SECRET: SYNC_SECRET,
      DEFAULT_TENANT_ID: "default",
      HOMELAB_TIMEOUT_MS: "1000",
      HOMELAB_VPC: {
        fetch: vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.endsWith("/health")) {
            return Response.json({
              ok: true,
              qdrant: true,
              embedder: true,
              reranker: true,
              last_seq: 0,
              model_embed: "qwen3-embed",
              model_rerank: "qwen3-rerank",
              vector_dim: 1024,
            });
          }
          if (url.endsWith("/internal/ingest")) {
            return Response.json({ ok: true, processed: 1, last_seq: 1 });
          }
          if (url.endsWith("/internal/search")) {
            // Throw to exercise fallback cleanly during MCP test or return empty
            throw new Error("Simulated homelab offline");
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

  async function mcpCall(
    method: string,
    params: Record<string, unknown> = {},
    id: number = 1,
  ) {
    const { ctx, flush } = makeExecCtx();
    const req = new Request("https://memory.example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${MCP_KEY}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    });
    const res = await worker.fetch(req, env, ctx);
    await flush();
    return { status: res.status, body: await parseMcpResponse(res) };
  }

  it("enforces Bearer and internal secret auth and serves /health", async () => {
    const { ctx } = makeExecCtx();

    const healthRes = await worker.fetch(
      new Request("https://memory.example.com/health"),
      env,
      ctx,
    );
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as any;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.d1.ok).toBe(true);
    expect(healthJson.homelab.ok).toBe(true);

    // Unauthenticated /mcp -> 401
    const unauthMcp = await worker.fetch(
      new Request("https://memory.example.com/mcp", { method: "POST" }),
      env,
      ctx,
    );
    expect(unauthMcp.status).toBe(401);

    // Wrong Bearer token -> 401
    const badMcp = await worker.fetch(
      new Request("https://memory.example.com/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-key" },
      }),
      env,
      ctx,
    );
    expect(badMcp.status).toBe(401);

    // Unauthenticated /internal/sync and /internal/enrich -> 401
    const unauthSync = await worker.fetch(
      new Request("https://memory.example.com/internal/sync"),
      env,
      ctx,
    );
    expect(unauthSync.status).toBe(401);

    const unauthEnrich = await worker.fetch(
      new Request("https://memory.example.com/internal/enrich", {
        method: "POST",
      }),
      env,
      ctx,
    );
    expect(unauthEnrich.status).toBe(401);
  });

  it("completes MCP handshake, lists 7 tools / 3 resources / 2 prompts, and executes all 7 tools", async () => {
    const init = await mcpCall(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "vitest-client", version: "1.0.0" },
      },
      1,
    );
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("agent-memory-mcp");

    const toolsRes = await mcpCall("tools/list", {}, 2);
    expect(toolsRes.status).toBe(200);
    const toolNames = toolsRes.body.result.tools.map((t: any) => t.name).sort();
    expect(toolNames).toEqual([
      "memory_forget",
      "memory_get",
      "memory_link",
      "memory_list",
      "memory_recall",
      "memory_store",
      "memory_update",
    ]);

    const resourcesRes = await mcpCall("resources/list", {}, 3);
    expect(resourcesRes.status).toBe(200);
    expect(resourcesRes.body.result.resources).toHaveLength(3);

    const templatesRes = await mcpCall("resources/templates/list", {}, 4);
    expect(templatesRes.status).toBe(200);
    expect(templatesRes.body.result.resourceTemplates).toHaveLength(2);

    const promptsRes = await mcpCall("prompts/list", {}, 5);
    expect(promptsRes.status).toBe(200);
    const promptNames = promptsRes.body.result.prompts.map((p: any) => p.name).sort();
    expect(promptNames).toEqual(["extract_memories", "session_bootstrap"]);

    // 1. memory_store
    const store1 = await mcpCall(
      "tools/call",
      {
        name: "memory_store",
        arguments: {
          title: "Primary database",
          content: "Edge authoritative store runs on Cloudflare D1 with FTS5 backup.",
          scope: "architecture",
          memory_type: "decision",
          tags: ["cloudflare", "d1"],
          keywords: ["fts5"],
          importance: 0.9,
        },
      },
      6,
    );
    const stored1 = JSON.parse(store1.body.result.content[0].text);
    expect(stored1.ok).toBe(true);
    expect(stored1.created).toBe(true);
    const id1 = stored1.memory.id;

    const store2 = await mcpCall(
      "tools/call",
      {
        name: "memory_store",
        arguments: {
          title: "Vector mirror",
          content: "Homelab Qdrant performs dense + sparse RRF fusion with reranking.",
          scope: "architecture",
          memory_type: "fact",
          tags: ["qdrant"],
          keywords: ["rerank"],
          importance: 0.85,
        },
      },
      7,
    );
    const id2 = JSON.parse(store2.body.result.content[0].text).memory.id;

    // 2. memory_link
    const linkRes = await mcpCall(
      "tools/call",
      {
        name: "memory_link",
        arguments: {
          src_id: id1,
          dst_id: id2,
          relation: "relates_to",
          weight: 0.9,
        },
      },
      8,
    );
    expect(JSON.parse(linkRes.body.result.content[0].text).ok).toBe(true);

    // 3. memory_recall returns structured JSON text { meta, results }
    const recallRes = await mcpCall(
      "tools/call",
      {
        name: "memory_recall",
        arguments: {
          query: "Cloudflare D1 FTS5",
          scope: "architecture",
          limit: 5,
        },
      },
      9,
    );
    const recallPayload = JSON.parse(recallRes.body.result.content[0].text);
    expect(recallPayload.meta.backend).toBe("cloudflare_fts_backup");
    expect(recallPayload.meta.degraded).toBe(true);
    expect(recallPayload.results.length).toBeGreaterThanOrEqual(1);
    expect(recallPayload.results[0].memory.id).toBe(id1);

    // 4. memory_get
    const getRes = await mcpCall(
      "tools/call",
      {
        name: "memory_get",
        arguments: { id: id1, include_links: true },
      },
      10,
    );
    const getPayload = JSON.parse(getRes.body.result.content[0].text);
    expect(getPayload.found).toBe(true);
    expect(getPayload.links).toHaveLength(1);

    // 5. memory_list
    const listRes = await mcpCall(
      "tools/call",
      {
        name: "memory_list",
        arguments: { scope: "architecture", limit: 10 },
      },
      11,
    );
    expect(JSON.parse(listRes.body.result.content[0].text).total).toBe(2);

    // 6. memory_update (supersede)
    const updateRes = await mcpCall(
      "tools/call",
      {
        name: "memory_update",
        arguments: {
          id: id1,
          mode: "supersede",
          content: "Edge authoritative store runs on Cloudflare D1 Sessions API with FTS5 backup.",
        },
      },
      12,
    );
    const updatedPayload = JSON.parse(updateRes.body.result.content[0].text);
    expect(updatedPayload.ok).toBe(true);
    expect(updatedPayload.superseded_memory.status).toBe("superseded");
    const newId = updatedPayload.memory.id;

    // 7. resources/read & prompts/get
    const scopeRes = await mcpCall(
      "resources/read",
      { uri: "memory://scopes" },
      13,
    );
    expect(
      JSON.parse(scopeRes.body.result.contents[0].text).scopes[0].scope,
    ).toBe("architecture");

    const promptRes = await mcpCall(
      "prompts/get",
      {
        name: "session_bootstrap",
        arguments: { scope: "architecture", task: "D1 Sessions" },
      },
      14,
    );
    expect(promptRes.body.result.messages[0].content.text).toContain(
      "Memory Session Bootstrap",
    );

    // 8. /internal/sync & /internal/enrich
    const { ctx } = makeExecCtx();
    const syncHttp = await worker.fetch(
      new Request("https://memory.example.com/internal/sync?after=0&limit=10", {
        headers: { "X-Internal-Secret": SYNC_SECRET },
      }),
      env,
      ctx,
    );
    expect(syncHttp.status).toBe(200);
    const syncData = (await syncHttp.json()) as any;
    expect(syncData.events.length).toBeGreaterThanOrEqual(3);
    expect(syncData.latest_seq).toBeGreaterThanOrEqual(3);

    const enrichHttp = await worker.fetch(
      new Request("https://memory.example.com/internal/enrich", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": SYNC_SECRET,
        },
        body: JSON.stringify({
          memory_id: newId,
          tenant_id: "default",
          enriched_terms: "sequential_consistency linearizable_reads",
        }),
      }),
      env,
      ctx,
    );
    expect(enrichHttp.status).toBe(200);

    // 9. memory_forget
    const forgetRes = await mcpCall(
      "tools/call",
      {
        name: "memory_forget",
        arguments: { id: newId, hard: false },
      },
      15,
    );
    expect(JSON.parse(forgetRes.body.result.content[0].text).ok).toBe(true);
  });
});
