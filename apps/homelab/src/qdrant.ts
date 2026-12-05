import { createHash } from 'node:crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import type {
  InternalSearchHit,
  InternalSearchRequest,
  MemoryRecord,
  SearchMode,
} from '@memory/shared';
import type { RerankHit } from './inference.js';
import { computeSparseTerms, fnv1a32, STOPWORDS, type SparseVectorData } from './sparse.js';
import { isValidUlid, ulidToUuid, uuidToUlid } from './ulid-uuid.js';

export {
  computeSparseTerms,
  fnv1a32,
  isValidUlid,
  STOPWORDS,
  ulidToUuid,
  uuidToUlid,
  type SparseVectorData,
};

export interface QdrantSearchOutput {
  hits: InternalSearchHit[];
  mode: SearchMode;
}

export interface SearchInferenceProvider {
  embedQuery(query: string): Promise<number[]>;
  rerank(query: string, docs: string[], topN: number): Promise<RerankHit[]>;
}

export interface QdrantStoreOptions {
  qdrantUrl: string;
  collectionName: string;
  embedDim: number;
  inference: SearchInferenceProvider;
  client?: QdrantClientLike;
}

export interface QdrantClientLike {
  collectionExists(collectionName: string): Promise<{ exists: boolean }>;
  getCollection(collectionName: string): Promise<{
    payload_schema?: Record<string, unknown>;
  }>;
  createCollection(collectionName: string, args: unknown): Promise<unknown>;
  createPayloadIndex(collectionName: string, args: unknown): Promise<unknown>;
  getCollections(): Promise<{ collections: Array<{ name: string }> }>;
  upsert(collectionName: string, args: unknown): Promise<unknown>;
  delete(collectionName: string, args: unknown): Promise<unknown>;
  query(
    collectionName: string,
    args: unknown,
  ): Promise<{
    points: Array<{
      id: string | number;
      score: number;
      payload?: Record<string, unknown> | null;
    }>;
  }>;
}

/**
 * Build canonical text sent to the dense embedding model for a memory record.
 */
export function buildEmbedText(record: MemoryRecord): string {
  const parts: string[] = [];
  if (record.title) {
    parts.push(record.title);
  }
  parts.push(record.content);
  if (record.tags.length > 0) {
    parts.push(`Tags: ${record.tags.join(', ')}`);
  }
  if (record.keywords.length > 0) {
    parts.push(`Keywords: ${record.keywords.join(', ')}`);
  }
  if (record.enriched_terms) {
    parts.push(record.enriched_terms);
  }
  return parts.filter(Boolean).join('\n');
}

/**
 * Build canonical text tokenized for Qdrant IDF sparse BM25 vectors.
 */
export function buildSparseText(record: MemoryRecord): string {
  return [
    record.title,
    record.content,
    ...record.tags,
    ...record.keywords,
    record.enriched_terms,
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Deterministically derive a Qdrant point UUID for any memory ID.
 * Valid ULIDs use the exact bijective ULID <-> UUID mapping.
 */
export function pointIdForMemoryId(memoryId: string): string {
  if (isValidUlid(memoryId)) {
    return ulidToUuid(memoryId);
  }
  const hex = createHash('sha256').update(memoryId, 'utf8').digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Manages the `agent_memories` Qdrant collection (dense int8+HNSW + sparse BM25 + hybrid RRF search).
 */
export class QdrantMemoryStore {
  private readonly client: QdrantClientLike;
  private readonly collectionName: string;
  private readonly embedDim: number;
  private readonly inference: SearchInferenceProvider;
  private collectionReady = false;
  private ensurePromise: Promise<void> | null = null;

  constructor(options: QdrantStoreOptions) {
    this.collectionName = options.collectionName;
    this.embedDim = options.embedDim;
    this.inference = options.inference;
    this.client =
      options.client ??
      (new QdrantClient({
        url: options.qdrantUrl,
        checkCompatibility: false,
      }) as unknown as QdrantClientLike);
  }

  async ensureCollection(): Promise<void> {
    if (this.collectionReady) {
      return;
    }
    if (this.ensurePromise) {
      return this.ensurePromise;
    }

    this.ensurePromise = this.ensureCollectionInternal().finally(() => {
      this.ensurePromise = null;
    });
    return this.ensurePromise;
  }

  private async ensureCollectionInternal(): Promise<void> {
    const { exists } = await this.client.collectionExists(this.collectionName);
    let existingSchemaKeys = new Set<string>();

    if (!exists) {
      await this.client.createCollection(this.collectionName, {
        vectors: {
          dense: {
            size: this.embedDim,
            distance: 'Cosine',
            on_disk: true,
            hnsw_config: {
              on_disk: false,
            },
            quantization_config: {
              scalar: {
                type: 'int8',
                always_ram: true,
              },
            },
          },
        },
        sparse_vectors: {
          bm25: {
            modifier: 'idf',
            index: {
              on_disk: false,
            },
          },
        },
      });
    } else {
      const info = await this.client.getCollection(this.collectionName);
      existingSchemaKeys = new Set(Object.keys(info.payload_schema ?? {}));
    }

    const indexSpecs: Array<{ field_name: string; field_schema: 'keyword' | 'float' | 'integer' }> =
      [
        { field_name: 'tenant_id', field_schema: 'keyword' },
        { field_name: 'scope', field_schema: 'keyword' },
        { field_name: 'memory_type', field_schema: 'keyword' },
        { field_name: 'status', field_schema: 'keyword' },
        { field_name: 'importance', field_schema: 'float' },
        { field_name: 'tags', field_schema: 'keyword' },
      ];

    for (const spec of indexSpecs) {
      if (existingSchemaKeys.has(spec.field_name)) {
        continue;
      }
      await this.client.createPayloadIndex(this.collectionName, {
        field_name: spec.field_name,
        field_schema: spec.field_schema,
        wait: false,
      });
    }

    this.collectionReady = true;
  }

  async checkHealth(): Promise<boolean> {
    try {
      await Promise.race([
        this.client.getCollections(),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Qdrant health timeout')), 750);
          timer.unref();
        }),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  async upsertMemory(record: MemoryRecord, denseVector: number[]): Promise<void> {
    await this.ensureCollection();

    const pointId = pointIdForMemoryId(record.id);
    const bm25 = computeSparseTerms(buildSparseText(record));
    const documentText = buildEmbedText(record);

    await this.client.upsert(this.collectionName, {
      wait: true,
      points: [
        {
          id: pointId,
          vector: {
            dense: denseVector,
            bm25,
          },
          payload: {
            memory_id: record.id,
            tenant_id: record.tenant_id,
            scope: record.scope,
            memory_type: record.memory_type,
            title: record.title,
            content: record.content,
            tags: record.tags,
            keywords: record.keywords,
            enriched_terms: record.enriched_terms,
            importance: record.importance,
            status: record.status,
            updated_at: record.updated_at,
            expires_at: record.expires_at,
            sync_seq: record.sync_seq,
            document_text: documentText,
          },
        },
      ],
    });
  }

  async deleteMemory(memoryId: string): Promise<void> {
    await this.ensureCollection();

    const pointId = pointIdForMemoryId(memoryId);
    await this.client.delete(this.collectionName, {
      wait: true,
      points: [pointId],
    });
  }

  async hybridSearch(params: InternalSearchRequest): Promise<QdrantSearchOutput> {
    await this.ensureCollection();

    const denseQuery = await this.inference.embedQuery(params.query);
    const sparseQuery = computeSparseTerms(params.query);
    const filter = buildQdrantFilter(params);
    const rrfLimit = Math.max(25, params.limit);
    const hasSparseTerms = sparseQuery.indices.length > 0;

    const queryArgs = hasSparseTerms
      ? {
          prefetch: [
            {
              query: denseQuery,
              using: 'dense',
              limit: 40,
              filter,
            },
            {
              query: sparseQuery,
              using: 'bm25',
              limit: 40,
              filter,
            },
          ],
          query: { fusion: 'rrf' },
          limit: rrfLimit,
          with_payload: true,
        }
      : {
          query: denseQuery,
          using: 'dense',
          filter,
          limit: rrfLimit,
          with_payload: true,
        };

    const response = await this.client.query(this.collectionName, queryArgs);
    const now = Date.now();
    const candidates: Array<{
      memoryId: string;
      rrfScore: number;
      docText: string;
      denseOnly: boolean;
    }> = [];

    for (const point of response.points ?? []) {
      const payload = point.payload ?? {};
      const expiresAt = typeof payload.expires_at === 'number' ? payload.expires_at : null;
      if (expiresAt !== null && expiresAt <= now) {
        continue;
      }

      const memoryId =
        typeof payload.memory_id === 'string' && payload.memory_id.length > 0
          ? payload.memory_id
          : uuidToUlid(String(point.id));

      const docText = extractDocumentText(payload);
      candidates.push({
        memoryId,
        rrfScore: point.score,
        docText,
        denseOnly: !hasSparseTerms,
      });
    }

    const wantRerank = params.rerank !== false;
    if (candidates.length === 0) {
      return {
        hits: [],
        mode: wantRerank ? 'hybrid_rerank' : hasSparseTerms ? 'hybrid' : 'dense',
      };
    }

    if (!wantRerank) {
      const hits: InternalSearchHit[] = candidates.slice(0, params.limit).map((c) => ({
        id: c.memoryId,
        score: c.rrfScore,
        ...(c.denseOnly ? { dense_score: c.rrfScore } : {}),
      }));
      return {
        hits,
        mode: hasSparseTerms ? 'hybrid' : 'dense',
      };
    }

    try {
      const docs = candidates.map((c) => truncateForRerank(c.docText));
      const reranked = await this.inference.rerank(params.query, docs, params.limit);
      const hits: InternalSearchHit[] = reranked.map((item) => {
        const cand = candidates[item.index]!;
        return {
          id: cand.memoryId,
          score: item.relevance_score,
          rerank_score: item.relevance_score,
          ...(cand.denseOnly ? { dense_score: cand.rrfScore } : {}),
        };
      });

      return {
        hits,
        mode: 'hybrid_rerank',
      };
    } catch (err) {
      console.warn('Reranker failed during hybridSearch; degrading to RRF hybrid order:', err);
      const hits: InternalSearchHit[] = candidates.slice(0, params.limit).map((c) => ({
        id: c.memoryId,
        score: c.rrfScore,
        ...(c.denseOnly ? { dense_score: c.rrfScore } : {}),
      }));
      return {
        hits,
        mode: hasSparseTerms ? 'hybrid' : 'dense',
      };
    }
  }
}

function buildQdrantFilter(params: InternalSearchRequest): Record<string, unknown> {
  const must: Array<Record<string, unknown>> = [
    {
      key: 'tenant_id',
      match: { value: params.tenant_id },
    },
    {
      key: 'status',
      match: {
        any: params.include_superseded ? ['active', 'superseded'] : ['active'],
      },
    },
  ];

  if (params.scope) {
    must.push({
      key: 'scope',
      match: { value: params.scope },
    });
  }

  if (params.memory_types && params.memory_types.length > 0) {
    must.push({
      key: 'memory_type',
      match: { any: params.memory_types },
    });
  }

  if (params.tags && params.tags.length > 0) {
    must.push({
      key: 'tags',
      match: { any: params.tags },
    });
  }

  if (typeof params.min_importance === 'number') {
    must.push({
      key: 'importance',
      range: { gte: params.min_importance },
    });
  }

  return { must };
}

function extractDocumentText(payload: Record<string, unknown>): string {
  if (typeof payload.document_text === 'string' && payload.document_text.length > 0) {
    return payload.document_text;
  }
  const title = typeof payload.title === 'string' ? payload.title : '';
  const content = typeof payload.content === 'string' ? payload.content : '';
  return [title, content].filter(Boolean).join('\n');
}

function truncateForRerank(text: string, maxChars = 1500): string {
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, maxChars);
}
