import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { MirrorStore } from '../src/mirror-db.js';
import { createHomelabRequestHandler, type ServerDependencies } from '../src/server.js';

function makeMockDeps(overrides: Partial<ServerDependencies> = {}): ServerDependencies {
  const config = loadConfig({
    INTERNAL_SYNC_SECRET: 'test-secret-xyz',
    EMBED_DIM: '1024',
  });
  const mirror: MirrorStore = {
    getLastSeq: () => 42,
    setLastSeq: () => {},
    getMemory: () => null,
    applyUpsert: () => {},
    applyDelete: () => {},
    listMemories: () => [],
    close: () => {},
  };

  return {
    config,
    mirror,
    qdrant: {
      checkHealth: async () => true,
      ensureCollection: async () => {},
      hybridSearch: async () => ({
        hits: [{ id: '01J00000000000000000000001', score: 0.88, rerank_score: 0.88 }],
        mode: 'hybrid_rerank',
      }),
    },
    inference: {
      checkEmbedderHealth: async () => true,
      checkRerankerHealth: async () => true,
    },
    sync: {
      start: () => {},
      stop: () => {},
      ingestPushEvents: async (events) => ({
        ok: true,
        processed: events.length,
        last_seq: 43,
        gap_detected: false,
      }),
    },
    ...overrides,
  };
}

async function invokeHandler(
  handler: ReturnType<typeof createHomelabRequestHandler>,
  opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ statusCode: number; json: unknown }> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers ?? {};

  if (opts.body !== undefined) {
    req.push(JSON.stringify(opts.body));
  }
  req.push(null);

  const res = new ServerResponse(req);
  const chunks: Buffer[] = [];
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof res.write;

  await new Promise<void>((resolve) => {
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const out = (origEnd as (...args: unknown[]) => ServerResponse)(chunk, ...rest);
      resolve();
      return out;
    }) as typeof res.end;

    void handler(req, res);
  });

  const text = Buffer.concat(chunks).toString('utf8');
  return {
    statusCode: res.statusCode,
    json: text ? JSON.parse(text) : null,
  };
}

describe('Homelab HTTP server routes', () => {
  it('GET /health returns 200 when all backends are healthy and 503 when any is down', async () => {
    const healthyHandler = createHomelabRequestHandler(makeMockDeps());
    const okRes = await invokeHandler(healthyHandler, { method: 'GET', url: '/health' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json).toEqual({
      ok: true,
      qdrant: true,
      embedder: true,
      reranker: true,
      last_seq: 42,
      model_embed: 'Qwen3-Embedding-0.6B',
      model_rerank: 'bge-reranker-v2-m3',
      vector_dim: 1024,
    });

    const degradedHandler = createHomelabRequestHandler(
      makeMockDeps({
        inference: {
          checkEmbedderHealth: async () => true,
          checkRerankerHealth: async () => false,
        },
      }),
    );
    const badRes = await invokeHandler(degradedHandler, { method: 'GET', url: '/health' });
    expect(badRes.statusCode).toBe(503);
    expect((badRes.json as { ok: boolean; reranker: boolean }).ok).toBe(false);
    expect((badRes.json as { reranker: boolean }).reranker).toBe(false);
  });

  it('rejects unauthenticated /internal/search and /internal/ingest with 401', async () => {
    const handler = createHomelabRequestHandler(makeMockDeps());

    const r1 = await invokeHandler(handler, {
      method: 'POST',
      url: '/internal/search',
      body: { tenant_id: 'default', query: 'hello' },
    });
    expect(r1.statusCode).toBe(401);

    const r2 = await invokeHandler(handler, {
      method: 'POST',
      url: '/internal/ingest',
      headers: { 'x-internal-secret': 'wrong-secret' },
      body: { events: [] },
    });
    expect(r2.statusCode).toBe(401);
  });

  it('handles authenticated /internal/search and /internal/ingest', async () => {
    const handler = createHomelabRequestHandler(makeMockDeps());

    const searchRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/internal/search',
      headers: { 'x-internal-secret': 'test-secret-xyz' },
      body: { tenant_id: 'default', query: 'cryogenic physics', limit: 5 },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json).toEqual({
      hits: [{ id: '01J00000000000000000000001', score: 0.88, rerank_score: 0.88 }],
      indexed_up_to_seq: 42,
      mode: 'hybrid_rerank',
    });

    const ingestRes = await invokeHandler(handler, {
      method: 'POST',
      url: '/internal/ingest',
      headers: { 'x-internal-secret': 'test-secret-xyz' },
      body: {
        events: [
          {
            seq: 43,
            op: 'delete',
            memory_id: '01J00000000000000000000001',
            tenant_id: 'default',
            memory: null,
            created_at: 1700000000000,
          },
        ],
      },
    });
    expect(ingestRes.statusCode).toBe(200);
    expect(ingestRes.json).toEqual({
      ok: true,
      processed: 1,
      last_seq: 43,
      gap_detected: false,
    });
  });
});
