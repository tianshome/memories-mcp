import type { MemoryRecord, MemorySyncEvent } from '@memory/shared';
import { describe, expect, it } from 'vitest';
import type { MirrorMemoryRow, MirrorStore } from '../src/mirror-db.js';
import { SyncEngine, type SyncEmbedder, type SyncVectorStore } from '../src/sync.js';

class InMemoryMirrorStore implements MirrorStore {
  private lastSeq = 0;
  private readonly rows = new Map<string, MirrorMemoryRow>();

  getLastSeq(): number {
    return this.lastSeq;
  }

  setLastSeq(seq: number): void {
    this.lastSeq = seq;
  }

  getMemory(memoryId: string): MirrorMemoryRow | null {
    return this.rows.get(memoryId) ?? null;
  }

  applyUpsert(row: MirrorMemoryRow, advanceSeqTo?: number): void {
    this.rows.set(row.id, { ...row });
    if (advanceSeqTo !== undefined && advanceSeqTo > this.lastSeq) {
      this.lastSeq = advanceSeqTo;
    }
  }

  applyDelete(memoryId: string, advanceSeqTo?: number): void {
    this.rows.delete(memoryId);
    if (advanceSeqTo !== undefined && advanceSeqTo > this.lastSeq) {
      this.lastSeq = advanceSeqTo;
    }
  }

  listMemories(): MirrorMemoryRow[] {
    return [...this.rows.values()];
  }

  close(): void {}
}

function makeMemory(id: string, seq: number, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const now = 1700000000000 + seq * 1000;
  return {
    id,
    tenant_id: 'default',
    scope: 'global',
    memory_type: 'fact',
    title: `Memory ${seq}`,
    content: `Content for memory ${seq}`,
    content_hash: `hash-${seq}`,
    tags: ['test'],
    keywords: ['memory'],
    enriched_terms: '',
    metadata: {},
    importance: 0.7,
    confidence: 0.9,
    status: 'active',
    superseded_by: null,
    access_count: 0,
    last_accessed_at: null,
    created_at: now,
    updated_at: now,
    expires_at: null,
    sync_seq: seq,
    ...overrides,
  };
}

function makeUpsertEvent(id: string, seq: number, overrides: Partial<MemoryRecord> = {}): MemorySyncEvent {
  const memory = makeMemory(id, seq, overrides);
  return {
    seq,
    op: 'upsert',
    memory_id: id,
    tenant_id: memory.tenant_id,
    memory,
    created_at: memory.updated_at,
  };
}

function makeDeleteEvent(id: string, seq: number): MemorySyncEvent {
  return {
    seq,
    op: 'delete',
    memory_id: id,
    tenant_id: 'default',
    memory: null,
    created_at: 1700000000000 + seq * 1000,
  };
}

describe('SyncEngine gap detection and idempotency', () => {
  it('detects sequence gap on push and triggers pull before advancing last_seq', async () => {
    const mirror = new InMemoryMirrorStore();
    mirror.setLastSeq(1);

    const upserted: Array<{ id: string; seq: number }> = [];
    const deleted: string[] = [];
    const qdrant: SyncVectorStore = {
      async upsertMemory(record) {
        upserted.push({ id: record.id, seq: record.sync_seq });
      },
      async deleteMemory(memoryId) {
        deleted.push(memoryId);
      },
    };

    const embeddedTexts: string[] = [];
    const inference: SyncEmbedder = {
      async embedDocument(text) {
        embeddedTexts.push(text);
        return [0.1, 0.2, 0.3];
      },
    };

    const syncCalls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      syncCalls.push(url);
      expect((init?.headers as Record<string, string>)['x-internal-secret']).toBe('sec-1');

      if (url.endsWith('/internal/sync?after=1&limit=100')) {
        return new Response(
          JSON.stringify({
            events: [
              makeUpsertEvent('01J00000000000000000000002', 2),
              makeUpsertEvent('01J00000000000000000000003', 3),
              makeUpsertEvent('01J00000000000000000000004', 4),
            ],
            latest_seq: 4,
            has_more: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const engine = new SyncEngine({
      mirror,
      qdrant,
      inference,
      syncUrl: 'https://memory.example.com',
      internalSecret: 'sec-1',
      syncIntervalMs: 30000,
      fetchFn: mockFetch,
    });

    // Push event seq=4 when last_seq=1 -> gap (missing 2 and 3)
    const res = await engine.ingestPushEvents([
      makeUpsertEvent('01J00000000000000000000004', 4),
    ]);

    expect(res.ok).toBe(true);
    expect(res.gap_detected).toBe(true);
    expect(res.last_seq).toBe(4);
    expect(mirror.getLastSeq()).toBe(4);
    expect(syncCalls).toEqual(['https://memory.example.com/internal/sync?after=1&limit=100']);
    expect(upserted).toEqual([
      { id: '01J00000000000000000000002', seq: 2 },
      { id: '01J00000000000000000000003', seq: 3 },
      { id: '01J00000000000000000000004', seq: 4 },
    ]);
    expect(deleted).toEqual([]);
    expect(embeddedTexts).toHaveLength(3);
  });

  it('ignores duplicate and already-applied events idempotently', async () => {
    const mirror = new InMemoryMirrorStore();
    const upserted: number[] = [];
    const qdrant: SyncVectorStore = {
      async upsertMemory(record) {
        upserted.push(record.sync_seq);
      },
      async deleteMemory() {},
    };

    let embedCalls = 0;
    const inference: SyncEmbedder = {
      async embedDocument() {
        embedCalls++;
        return [1, 0];
      },
    };

    const engine = new SyncEngine({
      mirror,
      qdrant,
      inference,
      syncUrl: 'https://memory.example.com',
      internalSecret: 'sec-1',
      syncIntervalMs: 30000,
    });

    const ev1 = makeUpsertEvent('01J00000000000000000000001', 1);
    const ev2 = makeUpsertEvent('01J00000000000000000000002', 2);

    const first = await engine.ingestPushEvents([ev1, ev2]);
    expect(first).toEqual({
      ok: true,
      processed: 2,
      last_seq: 2,
      gap_detected: false,
    });

    // Replay seq=1 and seq=2
    const second = await engine.ingestPushEvents([ev1, ev2]);
    expect(second).toEqual({
      ok: true,
      processed: 0,
      last_seq: 2,
      gap_detected: false,
    });
    expect(upserted).toEqual([1, 2]);
    expect(embedCalls).toBe(2);
  });

  it('handles delete events and paginates multi-page pulls while serializing concurrent push+pull', async () => {
    const mirror = new InMemoryMirrorStore();
    const ops: string[] = [];

    const qdrant: SyncVectorStore = {
      async upsertMemory(record) {
        await new Promise((r) => setTimeout(r, 15));
        ops.push(`upsert:${record.id}:${record.sync_seq}`);
      },
      async deleteMemory(id) {
        ops.push(`delete:${id}`);
      },
    };
    const inference: SyncEmbedder = {
      async embedDocument() {
        return [0.5, 0.5];
      },
    };

    const idA = '01J0000000000000000000000A';
    const idB = '01J0000000000000000000000B';

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('after=0&limit=100')) {
        return new Response(
          JSON.stringify({
            events: [makeUpsertEvent(idA, 1), makeUpsertEvent(idB, 2)],
            latest_seq: 3,
            has_more: true,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('after=2&limit=100')) {
        return new Response(
          JSON.stringify({
            events: [makeDeleteEvent(idA, 3)],
            latest_seq: 3,
            has_more: false,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;

    const engine = new SyncEngine({
      mirror,
      qdrant,
      inference,
      syncUrl: 'https://memory.example.com',
      internalSecret: 'sec-1',
      syncIntervalMs: 30000,
      fetchFn: mockFetch,
    });

    // Launch pull and duplicate push concurrently; sync lock must serialize them cleanly
    const [pullRes, pushRes] = await Promise.all([
      engine.pullNow(),
      engine.ingestPushEvents([makeUpsertEvent(idA, 1), makeUpsertEvent(idB, 2)]),
    ]);

    expect(pullRes.last_seq).toBe(3);
    expect(pushRes.last_seq).toBe(3);
    expect(mirror.getLastSeq()).toBe(3);
    expect(mirror.getMemory(idA)).toBeNull();
    expect(mirror.getMemory(idB)).not.toBeNull();
    expect(ops).toEqual([`upsert:${idA}:1`, `upsert:${idB}:2`, `delete:${idA}`]);
  });

  it('keeps gap watermark intact if pull fails during a gap push', async () => {
    const mirror = new InMemoryMirrorStore();
    mirror.setLastSeq(1);

    const qdrant: SyncVectorStore = {
      async upsertMemory() {},
      async deleteMemory() {},
    };
    const inference: SyncEmbedder = {
      async embedDocument() {
        return [0.2, 0.8];
      },
    };

    const failingFetch = (async () => {
      return new Response('upstream error', { status: 502 });
    }) as typeof fetch;

    const engine = new SyncEngine({
      mirror,
      qdrant,
      inference,
      syncUrl: 'https://memory.example.com',
      internalSecret: 'sec-1',
      syncIntervalMs: 30000,
      fetchFn: failingFetch,
    });

    const id5 = '01J00000000000000000000005';
    const res = await engine.ingestPushEvents([makeUpsertEvent(id5, 5)]);

    expect(res.ok).toBe(true);
    expect(res.gap_detected).toBe(true);
    expect(res.last_seq).toBe(1); // Must NOT jump over gap 2..4!
    expect(mirror.getMemory(id5)?.sync_seq).toBe(5);
  });
});
