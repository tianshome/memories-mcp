import { z } from 'zod';

/**
 * Canonical memory classification categories.
 */
export const MemoryTypeSchema = z.enum([
  'fact',
  'preference',
  'decision',
  'procedural',
  'episodic',
]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

/**
 * Lifecycle state of a memory record.
 */
export const MemoryStatusSchema = z.enum([
  'active',
  'superseded',
  'archived',
  'deleted',
]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

/**
 * Directed typed relationship between two memory records.
 */
export const LinkRelationSchema = z.enum([
  'relates_to',
  'contradicts',
  'supersedes',
  'derived_from',
  'part_of',
]);
export type LinkRelation = z.infer<typeof LinkRelationSchema>;

/**
 * Sync journal operation type.
 */
export const SyncOpSchema = z.enum(['upsert', 'delete']);
export type SyncOp = z.infer<typeof SyncOpSchema>;

/**
 * Search backend reported in recall metadata.
 */
export const RecallBackendSchema = z.enum([
  'homelab_hybrid',
  'cloudflare_fts_backup',
]);
export type RecallBackend = z.infer<typeof RecallBackendSchema>;

/**
 * Homelab search execution mode.
 */
export const SearchModeSchema = z.enum(['hybrid_rerank', 'hybrid', 'dense']);
export type SearchMode = z.infer<typeof SearchModeSchema>;

/**
 * Canonical memory record persisted at the edge (D1) and mirrored to homelab.
 * All timestamps are Unix epoch milliseconds.
 */
export const MemoryRecordSchema = z.object({
  id: z.string().min(1),
  tenant_id: z.string().min(1),
  scope: z.string().min(1),
  memory_type: MemoryTypeSchema,
  title: z.string(),
  content: z.string().min(1),
  content_hash: z.string().min(1),
  tags: z.array(z.string()),
  keywords: z.array(z.string()),
  enriched_terms: z.string().default(''),
  metadata: z.record(z.string(), z.unknown()),
  importance: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  status: MemoryStatusSchema,
  superseded_by: z.string().nullable(),
  access_count: z.number().int().nonnegative(),
  last_accessed_at: z.number().int().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  expires_at: z.number().int().nullable(),
  sync_seq: z.number().int().nonnegative(),
});
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>;

/**
 * Directed graph edge connecting two memories within a tenant.
 */
export const MemoryLinkSchema = z.object({
  tenant_id: z.string().min(1),
  src_id: z.string().min(1),
  dst_id: z.string().min(1),
  relation: LinkRelationSchema,
  weight: z.number().min(0).max(1),
  created_at: z.number().int(),
});
export type MemoryLink = z.infer<typeof MemoryLinkSchema>;

/**
 * Sequential mutation event emitted by D1 and consumed by the homelab mirror.
 */
export const MemorySyncEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  op: SyncOpSchema,
  memory_id: z.string().min(1),
  tenant_id: z.string().min(1),
  memory: MemoryRecordSchema.nullable(),
  created_at: z.number().int(),
});
export type MemorySyncEvent = z.infer<typeof MemorySyncEventSchema>;

// ---------------------------------------------------------------------------
// MCP Tool Input Schemas (7 tools)
// ---------------------------------------------------------------------------

/**
 * Input schema for the `memory_store` MCP tool.
 */
export const MemoryStoreInputSchema = z.object({
  content: z
    .string()
    .min(1)
    .max(100_000)
    .describe('The memory text to persist.'),
  title: z
    .string()
    .max(500)
    .optional()
    .describe('Optional concise summary title for the memory.'),
  scope: z
    .string()
    .min(1)
    .max(200)
    .default('global')
    .describe('Logical namespace such as global, project:<id>, or user:<id>.'),
  memory_type: MemoryTypeSchema.default('fact').describe(
    'Category determining retention and recency decay rate.',
  ),
  tags: z
    .array(z.string().min(1).max(100))
    .max(50)
    .default([])
    .describe('Optional categorical tags.'),
  keywords: z
    .array(z.string().min(1).max(100))
    .max(50)
    .default([])
    .describe('Optional explicit search keywords.'),
  metadata: z
    .record(z.string(), z.unknown())
    .default({})
    .describe('Optional structured JSON metadata.'),
  importance: z
    .number()
    .min(0)
    .max(1)
    .default(0.5)
    .describe('Salience weight between 0.0 and 1.0.'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .default(0.9)
    .describe('Confidence weight between 0.0 and 1.0.'),
  expires_at: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe('Optional Unix epoch milliseconds expiration timestamp.'),
  tenant_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional tenant identifier (defaults to worker DEFAULT_TENANT_ID).'),
});
export type MemoryStoreInput = z.infer<typeof MemoryStoreInputSchema>;

/**
 * Input schema for the `memory_recall` MCP tool.
 */
export const MemoryRecallInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(4000)
    .describe('Natural language or keyword search query.'),
  scope: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional scope filter.'),
  memory_type: MemoryTypeSchema.optional().describe(
    'Optional single memory type filter.',
  ),
  memory_types: z
    .array(MemoryTypeSchema)
    .min(1)
    .optional()
    .describe('Optional list of memory types to include.'),
  tags: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe('Optional tag filter (matches memories containing any specified tag).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe('Maximum number of memories to return.'),
  min_importance: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Minimum importance threshold in [0, 1].'),
  include_superseded: z
    .boolean()
    .default(false)
    .describe('Whether to include superseded memories in results.'),
  include_links: z
    .boolean()
    .default(true)
    .describe('Whether to attach or expand 1-hop memory links.'),
  rerank: z
    .boolean()
    .default(true)
    .describe('Whether to apply cross-encoder reranking when homelab backend is available.'),
  tenant_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional tenant identifier.'),
});
export type MemoryRecallInput = z.infer<typeof MemoryRecallInputSchema>;

/**
 * Input schema for the `memory_get` MCP tool.
 */
export const MemoryGetInputSchema = z.object({
  id: z.string().min(1).describe('Memory ULID identifier.'),
  include_links: z
    .boolean()
    .default(true)
    .describe('Whether to return connected memory links.'),
  tenant_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional tenant identifier.'),
});
export type MemoryGetInput = z.infer<typeof MemoryGetInputSchema>;

/**
 * Input schema for the `memory_list` MCP tool.
 */
export const MemoryListInputSchema = z.object({
  scope: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional scope filter.'),
  memory_type: MemoryTypeSchema.optional().describe(
    'Optional memory type filter.',
  ),
  status: MemoryStatusSchema.default('active').describe(
    'Status filter (defaults to active).',
  ),
  tags: z
    .array(z.string().min(1))
    .optional()
    .describe('Optional tag filter.'),
  created_after: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Optional inclusive lower bound on created_at (Unix epoch ms).'),
  updated_after: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Optional inclusive lower bound on updated_at (Unix epoch ms).'),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe('Optional keyset pagination cursor returned as next_cursor from a prior memory_list call (avoids OFFSET scans).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe('Maximum number of records to return.'),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe('Pagination offset (ignored when cursor is provided).'),
  tenant_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional tenant identifier.'),
});
export type MemoryListInput = z.infer<typeof MemoryListInputSchema>;

/**
 * Update mode for `memory_update`.
 */
export const MemoryUpdateModeSchema = z.enum(['in_place', 'supersede']);
export type MemoryUpdateMode = z.infer<typeof MemoryUpdateModeSchema>;

/**
 * Input schema for the `memory_update` MCP tool.
 */
export const MemoryUpdateInputSchema = z.object({
  id: z.string().min(1).describe('Existing memory ID to update or supersede.'),
  mode: MemoryUpdateModeSchema.default('in_place').describe(
    'in_place mutates the record; supersede creates a new version and marks the old record superseded.',
  ),
  expected_sync_seq: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Optional optimistic concurrency guard: fails with a conflict error if the record sync_seq changed since it was read.',
    ),
  title: z.string().max(500).optional(),
  content: z.string().min(1).max(100_000).optional(),
  scope: z.string().min(1).max(200).optional(),
  memory_type: MemoryTypeSchema.optional(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
  keywords: z.array(z.string().min(1).max(100)).max(50).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  status: MemoryStatusSchema.optional(),
  expires_at: z.number().int().positive().nullable().optional(),
  tenant_id: z.string().min(1).max(128).optional(),
});
export type MemoryUpdateInput = z.infer<typeof MemoryUpdateInputSchema>;

/**
 * Input schema for the `memory_forget` MCP tool.
 */
export const MemoryForgetInputSchema = z.object({
  id: z.string().min(1).describe('Memory ID to forget/delete.'),
  hard: z
    .boolean()
    .default(false)
    .describe('If true, permanently removes the row rather than soft-deleting.'),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe('Optional audit reason for forgetting the memory.'),
  tenant_id: z.string().min(1).max(128).optional(),
});
export type MemoryForgetInput = z.infer<typeof MemoryForgetInputSchema>;

/**
 * Input schema for the `memory_link` MCP tool.
 */
export const MemoryLinkInputSchema = z.object({
  src_id: z.string().min(1).describe('Source memory ID.'),
  dst_id: z.string().min(1).describe('Destination memory ID.'),
  relation: LinkRelationSchema.describe('Semantic relationship type.'),
  weight: z
    .number()
    .min(0)
    .max(1)
    .default(1.0)
    .describe('Edge weight between 0.0 and 1.0.'),
  tenant_id: z.string().min(1).max(128).optional(),
});
export type MemoryLinkInput = z.infer<typeof MemoryLinkInputSchema>;

// ---------------------------------------------------------------------------
// Recall Response & Metadata Contracts
// ---------------------------------------------------------------------------

/**
 * Metadata describing which recall backend served the query and whether failover occurred.
 */
export const RecallResponseMetaSchema = z.object({
  backend: RecallBackendSchema,
  degraded: z.boolean(),
  indexed_up_to_seq: z.number().int().nonnegative().optional(),
  fallback_reason: z.string().optional(),
});
export type RecallResponseMeta = z.infer<typeof RecallResponseMetaSchema>;

export const RecallMatchSourceSchema = z.enum([
  'homelab_hybrid',
  'homelab_dense',
  'edge_fresh_tail',
  'edge_fts_backup',
  'edge_graph_expansion',
]);
export type RecallMatchSource = z.infer<typeof RecallMatchSourceSchema>;

export const RecallResultItemSchema = z.object({
  memory: MemoryRecordSchema,
  score: z.number(),
  match_source: RecallMatchSourceSchema.optional(),
  dense_score: z.number().optional(),
  sparse_score: z.number().optional(),
  rerank_score: z.number().optional(),
  links: z.array(MemoryLinkSchema).optional(),
});
export type RecallResultItem = z.infer<typeof RecallResultItemSchema>;

export const RecallResponseSchema = z.object({
  meta: RecallResponseMetaSchema,
  results: z.array(RecallResultItemSchema),
});
export type RecallResponse = z.infer<typeof RecallResponseSchema>;

// ---------------------------------------------------------------------------
// Internal API DTO Schemas (Edge Worker <-> Homelab Node)
// ---------------------------------------------------------------------------

/**
 * Health check response returned by the homelab memory node (`GET /health`).
 */
export const HomelabHealthResponseSchema = z.object({
  ok: z.boolean(),
  qdrant: z.boolean(),
  embedder: z.boolean(),
  reranker: z.boolean(),
  last_seq: z.number().int().nonnegative(),
  model_embed: z.string(),
  model_rerank: z.string(),
  vector_dim: z.number().int().positive(),
});
export type HomelabHealthResponse = z.infer<typeof HomelabHealthResponseSchema>;

/**
 * Push ingestion payload sent from the edge worker to homelab (`POST /internal/ingest`).
 */
export const InternalIngestRequestSchema = z.object({
  events: z.array(MemorySyncEventSchema).min(1),
});
export type InternalIngestRequest = z.infer<typeof InternalIngestRequestSchema>;

export const InternalIngestResponseSchema = z.object({
  ok: z.boolean(),
  processed: z.number().int().nonnegative(),
  last_seq: z.number().int().nonnegative(),
  gap_detected: z.boolean().optional(),
});
export type InternalIngestResponse = z.infer<typeof InternalIngestResponseSchema>;

/**
 * Hybrid search request sent from the edge worker to homelab (`POST /internal/search`).
 */
export const InternalSearchRequestSchema = z.object({
  tenant_id: z.string().min(1),
  query: z.string().min(1),
  scope: z.string().optional(),
  memory_types: z.array(MemoryTypeSchema).optional(),
  tags: z.array(z.string()).optional(),
  min_importance: z.number().min(0).max(1).optional(),
  include_superseded: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(10),
  rerank: z.boolean().default(true),
});
export type InternalSearchRequest = z.infer<typeof InternalSearchRequestSchema>;

export const InternalSearchHitSchema = z.object({
  id: z.string().min(1),
  score: z.number(),
  dense_score: z.number().optional(),
  sparse_score: z.number().optional(),
  rerank_score: z.number().optional(),
});
export type InternalSearchHit = z.infer<typeof InternalSearchHitSchema>;

export const InternalSearchResponseSchema = z.object({
  hits: z.array(InternalSearchHitSchema),
  indexed_up_to_seq: z.number().int().nonnegative(),
  mode: SearchModeSchema,
});
export type InternalSearchResponse = z.infer<typeof InternalSearchResponseSchema>;

/**
 * Incremental event feed returned by edge worker (`GET /internal/sync`).
 */
export const InternalSyncResponseSchema = z.object({
  events: z.array(MemorySyncEventSchema),
  latest_seq: z.number().int().nonnegative(),
  has_more: z.boolean(),
});
export type InternalSyncResponse = z.infer<typeof InternalSyncResponseSchema>;

/**
 * Optional FTS enrichment update pushed from homelab to edge (`POST /internal/enrich`).
 */
export const InternalEnrichRequestSchema = z.object({
  memory_id: z.string().min(1),
  tenant_id: z.string().min(1),
  enriched_terms: z.string(),
});
export type InternalEnrichRequest = z.infer<typeof InternalEnrichRequestSchema>;

export const InternalEnrichResponseSchema = z.object({
  ok: z.boolean(),
  memory_id: z.string().min(1),
  sync_seq: z.number().int().nonnegative().optional(),
});
export type InternalEnrichResponse = z.infer<typeof InternalEnrichResponseSchema>;

/**
 * Keyset-paginated snapshot export returned by `GET /internal/export`.
 */
export const ExportStatusFilterSchema = z.enum([
  'active',
  'superseded',
  'archived',
  'all',
]);
export type ExportStatusFilter = z.infer<typeof ExportStatusFilterSchema>;

export const InternalExportResponseSchema = z.object({
  memories: z.array(MemoryRecordSchema),
  links: z.array(MemoryLinkSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
  latest_seq: z.number().int().nonnegative(),
});
export type InternalExportResponse = z.infer<typeof InternalExportResponseSchema>;

/**
 * Batch mutation operations accepted by `POST /internal/batch`.
 */
export const BatchOperationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('store'),
    input: MemoryStoreInputSchema,
  }),
  z.object({
    op: z.literal('update'),
    input: MemoryUpdateInputSchema,
  }),
  z.object({
    op: z.literal('forget'),
    input: MemoryForgetInputSchema,
  }),
  z.object({
    op: z.literal('link'),
    input: MemoryLinkInputSchema,
  }),
  z.object({
    op: z.literal('enrich'),
    memory_id: z.string().min(1),
    enriched_terms: z.string(),
    tenant_id: z.string().min(1).max(128).optional(),
  }),
]);
export type BatchOperation = z.infer<typeof BatchOperationSchema>;

export const InternalBatchRequestSchema = z.object({
  tenant_id: z.string().min(1).max(128).optional(),
  operations: z.array(BatchOperationSchema).min(1).max(50),
});
export type InternalBatchRequest = z.infer<typeof InternalBatchRequestSchema>;

export const InternalBatchItemResultSchema = z.object({
  index: z.number().int().nonnegative(),
  op: z.enum(['store', 'update', 'forget', 'link', 'enrich']),
  ok: z.boolean(),
  conflict: z.boolean().optional(),
  error: z.string().optional(),
  memory_id: z.string().optional(),
  superseded_id: z.string().nullable().optional(),
  sync_seq: z.number().int().nonnegative().optional(),
  expected_sync_seq: z.number().int().nonnegative().optional(),
  actual_sync_seq: z.number().int().nonnegative().optional(),
  created: z.boolean().optional(),
  deduped: z.boolean().optional(),
  found: z.boolean().optional(),
});
export type InternalBatchItemResult = z.infer<typeof InternalBatchItemResultSchema>;

export const InternalBatchResponseSchema = z.object({
  ok: z.boolean(),
  processed: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  pushed_events: z.number().int().nonnegative(),
  results: z.array(InternalBatchItemResultSchema),
});
export type InternalBatchResponse = z.infer<typeof InternalBatchResponseSchema>;
