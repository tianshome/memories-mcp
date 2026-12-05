import type { MemoryRecord } from '@memory/shared';
import { describe, expect, it } from 'vitest';
import {
  QdrantMemoryStore,
  computeSparseTerms,
  ulidToUuid,
  type QdrantClientLike,
  type SearchInferenceProvider,
} from '../src/qdrant.js';

function sampleMemory(id: string): MemoryRecord {
  return {
    id,
    tenant_id: 'default',
    scope: 'project:alpha',
    memory_type: 'fact',
    title: 'Cryogenic cavity physics',
    content: 'Ferromagnetic superconductors operate in cryogenic cavities.',
    content_hash: 'abc123',
    tags: ['physics', 'cryogenics'],
    keywords: ['superconductors'],
    enriched_terms: 'cold magnetic zero-resistance',
    metadata: {},
    importance: 0.85,
    confidence: 0.95,
    status: 'active',
    superseded_by: null,
    access_count: 0,
    last_accessed_at: null,
    created_at: 1700000000000,
    updated_at: 1700000000000,
    expires_at: null,
    sync_seq: 10,
  };
}

describe('QdrantMemoryStore', () => {
  it('creates agent_memories collection with dense int8+HNSW, sparse bm25 IDF, and payload indexes', async () => {
    const createdCollections: unknown[] = [];
    const createdIndexes: unknown[] = [];

    const mockClient: QdrantClientLike = {
      async collectionExists() {
        return { exists: false };
      },
      async getCollection() {
        return { payload_schema: {} };
      },
      async createCollection(name, args) {
        createdCollections.push({ name, args });
      },
      async createPayloadIndex(_name, args) {
        createdIndexes.push(args);
      },
      async getCollections() {
        return { collections: [{ name: 'agent_memories' }] };
      },
      async upsert() {},
      async delete() {},
      async query() {
        return { points: [] };
      },
    };

    const mockInference: SearchInferenceProvider = {
      async embedQuery() {
        return [0.1, 0.2];
      },
      async rerank() {
        return [];
      },
    };

    const store = new QdrantMemoryStore({
      qdrantUrl: 'http://qdrant:6333',
      collectionName: 'agent_memories',
      embedDim: 1024,
      inference: mockInference,
      client: mockClient,
    });

    await store.ensureCollection();
    await store.ensureCollection(); // second call must be cached no-op

    expect(createdCollections).toHaveLength(1);
    expect(createdCollections[0]).toEqual({
      name: 'agent_memories',
      args: {
        vectors: {
          dense: {
            size: 1024,
            distance: 'Cosine',
            on_disk: true,
            hnsw_config: { on_disk: false },
            quantization_config: {
              scalar: { type: 'int8', always_ram: true },
            },
          },
        },
        sparse_vectors: {
          bm25: {
            modifier: 'idf',
            index: { on_disk: false },
          },
        },
      },
    });

    const indexedFields = createdIndexes.map(
      (x) => (x as { field_name: string }).field_name,
    );
    expect(indexedFields).toEqual(
      expect.arrayContaining(['tenant_id', 'scope', 'memory_type', 'status', 'importance']),
    );
  });

  it('upserts with bijective UUID point ID + sparse vector and runs RRF + rerank', async () => {
    const id1 = '01J00000000000000000000001';
    const id2 = '01J00000000000000000000002';
    const upserts: unknown[] = [];
    const queries: unknown[] = [];

    const mockClient: QdrantClientLike = {
      async collectionExists() {
        return { exists: true };
      },
      async getCollection() {
        return {
          payload_schema: {
            tenant_id: {},
            scope: {},
            memory_type: {},
            status: {},
            importance: {},
            tags: {},
          },
        };
      },
      async createCollection() {},
      async createPayloadIndex() {},
      async getCollections() {
        return { collections: [{ name: 'agent_memories' }] };
      },
      async upsert(_name, args) {
        upserts.push(args);
      },
      async delete() {},
      async query(_name, args) {
        queries.push(args);
        return {
          points: [
            {
              id: ulidToUuid(id1),
              score: 0.51,
              payload: {
                memory_id: id1,
                document_text: 'Doc one',
                expires_at: null,
              },
            },
            {
              id: ulidToUuid(id2),
              score: 0.49,
              payload: {
                memory_id: id2,
                document_text: 'Doc two',
                expires_at: null,
              },
            },
          ],
        };
      },
    };

    const mockInference: SearchInferenceProvider = {
      async embedQuery() {
        return [0.9, 0.1];
      },
      async rerank(_q, _docs, topN) {
        expect(topN).toBe(2);
        return [
          { index: 1, relevance_score: 0.94 },
          { index: 0, relevance_score: 0.33 },
        ];
      },
    };

    const store = new QdrantMemoryStore({
      qdrantUrl: 'http://qdrant:6333',
      collectionName: 'agent_memories',
      embedDim: 1024,
      inference: mockInference,
      client: mockClient,
    });

    const mem = sampleMemory(id1);
    await store.upsertMemory(mem, [0.1, 0.2]);

    const upsertArg = upserts[0] as {
      points: Array<{
        id: string;
        vector: { dense: number[]; bm25: { indices: number[]; values: number[] } };
        payload: { memory_id: string };
      }>;
    };
    expect(upsertArg.points[0]!.id).toBe(ulidToUuid(id1));
    expect(upsertArg.points[0]!.payload.memory_id).toBe(id1);
    expect(upsertArg.points[0]!.vector.bm25.indices.length).toBeGreaterThan(0);

    const reranked = await store.hybridSearch({
      tenant_id: 'default',
      query: 'cold magnetic physics',
      include_superseded: false,
      limit: 2,
      rerank: true,
    });

    expect(reranked.mode).toBe('hybrid_rerank');
    expect(reranked.hits).toEqual([
      { id: id2, score: 0.94, rerank_score: 0.94 },
      { id: id1, score: 0.33, rerank_score: 0.33 },
    ]);

    const qArgs = queries[0] as {
      prefetch: Array<{ using: string; limit: number; query: unknown }>;
      query: { fusion: string };
      limit: number;
    };
    expect(qArgs.query).toEqual({ fusion: 'rrf' });
    expect(qArgs.limit).toBe(25);
    expect(qArgs.prefetch[0]!.using).toBe('dense');
    expect(qArgs.prefetch[0]!.limit).toBe(40);
    expect(qArgs.prefetch[1]!.using).toBe('bm25');
    expect(qArgs.prefetch[1]!.limit).toBe(40);
    expect(qArgs.prefetch[1]!.query).toEqual(computeSparseTerms('cold magnetic physics'));

    const noRerank = await store.hybridSearch({
      tenant_id: 'default',
      query: 'cold magnetic physics',
      include_superseded: false,
      limit: 2,
      rerank: false,
    });
    expect(noRerank.mode).toBe('hybrid');
    expect(noRerank.hits).toEqual([
      { id: id1, score: 0.51 },
      { id: id2, score: 0.49 },
    ]);
  });
});
