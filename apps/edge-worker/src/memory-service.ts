import type {
  InternalBatchItemResult,
  InternalBatchRequest,
  InternalBatchResponse,
  InternalExportResponse,
  MemoryForgetInput,
  MemoryGetInput,
  MemoryLink,
  MemoryLinkInput,
  MemoryListInput,
  MemoryRecallInput,
  MemoryRecord,
  MemoryStoreInput,
  MemorySyncEvent,
  MemoryUpdateInput,
  RecallResponse,
  RecallResultItem,
} from "@memory/shared";
import {
  exportMemories,
  forgetMemory,
  getD1Session,
  getLatestSeq,
  getLinksForMemoryIds,
  getMemory,
  getScopeProfile,
  hydrateMemoriesByIds,
  linkMemories,
  listMemories,
  listScopes,
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
  searchD1FtsBackup,
  searchD1TailAfterSeq,
  storeMemory,
  touchMemories,
  updateEnrichedTerms,
  updateMemory,
  type ExportMemoriesOptions,
  type ForgetMemoryResult,
  type ScopeSummary,
  type StoreMemoryResult,
  type UpdateMemoryResult,
} from "./db.js";
import { resolveTenantId, type EdgeWorkerEnv } from "./env.js";
import { homelabIngest, homelabSearch } from "./homelab-client.js";

function scheduleBackground(
  ctx: ExecutionContext | undefined,
  promise: Promise<unknown>,
): void {
  const safePromise = promise.catch((err) => {
    console.warn("[edge-worker] background task warning:", err);
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(safePromise);
  }
}

function pushSyncEventsAsync(
  env: EdgeWorkerEnv,
  ctx: ExecutionContext | undefined,
  events: MemorySyncEvent[],
): void {
  if (events.length === 0) {
    return;
  }
  if (!env.HOMELAB_VPC && !env.HOMELAB_ORIGIN_URL?.trim()) {
    return;
  }
  scheduleBackground(ctx, homelabIngest(env, { events }));
}

export class MemoryService {
  constructor(
    private readonly env: EdgeWorkerEnv,
    private readonly ctx?: ExecutionContext,
  ) {}

  async store(input: MemoryStoreInput): Promise<StoreMemoryResult> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "write");
    const result = await storeMemory(session, tenantId, input);
    if (result.created && result.event) {
      pushSyncEventsAsync(this.env, this.ctx, [result.event]);
    }
    return result;
  }

  async recall(input: MemoryRecallInput): Promise<RecallResponse> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "read");
    const limit = input.limit ?? 10;
    const includeLinks = input.include_links !== false;
    const includeSuperseded = input.include_superseded ?? false;
    const effectiveTypes =
      input.memory_types ?? (input.memory_type ? [input.memory_type] : undefined);

    try {
      const [d1LatestSeq, searchRes] = await Promise.all([
        getLatestSeq(session),
        homelabSearch(this.env, {
          tenant_id: tenantId,
          query: input.query,
          scope: input.scope,
          memory_types: effectiveTypes,
          tags: input.tags,
          min_importance: input.min_importance,
          include_superseded: includeSuperseded,
          limit: Math.min(limit * 2, 50),
          rerank: input.rerank ?? true,
        }),
      ]);

      const hitIds = searchRes.hits.map((h) => h.id);
      const hydrated = await hydrateMemoriesByIds(session, tenantId, hitIds, {
        scope: input.scope,
        memoryTypes: effectiveTypes,
        tags: input.tags,
        minImportance: input.min_importance,
        includeSuperseded,
      });

      const mergedById = new Map<string, RecallResultItem>();
      let topHomelabScore = 0;

      for (const hit of searchRes.hits) {
        const memory = hydrated.get(hit.id);
        if (!memory) {
          continue;
        }
        topHomelabScore = Math.max(topHomelabScore, hit.score);
        mergedById.set(hit.id, {
          memory,
          score: hit.score,
          match_source:
            searchRes.mode === "dense" ? "homelab_dense" : "homelab_hybrid",
          dense_score: hit.dense_score,
          sparse_score: hit.sparse_score,
          rerank_score: hit.rerank_score,
        });
      }

      // Freshness tail-merge: if D1 has newer mutations than homelab's indexed_up_to_seq, query D1 FTS for those unindexed items.
      if (d1LatestSeq > searchRes.indexed_up_to_seq) {
        const tailHits = await searchD1TailAfterSeq(
          session,
          tenantId,
          searchRes.indexed_up_to_seq,
          input.query,
          {
            scope: input.scope,
            memoryTypes: effectiveTypes,
            tags: input.tags,
            minImportance: input.min_importance,
            includeSuperseded,
            limit,
          },
        );
        const tailAnchor = topHomelabScore > 0 ? topHomelabScore * 0.95 : 1.0;
        for (const item of tailHits) {
          if (!mergedById.has(item.memory.id)) {
            mergedById.set(item.memory.id, {
              ...item,
              score: Math.max(item.score, tailAnchor),
            });
          }
        }
      }

      let results = [...mergedById.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      if (includeLinks && results.length > 0) {
        const links = await getLinksForMemoryIds(
          session,
          tenantId,
          results.map((r) => r.memory.id),
        );
        results = results.map((item) => ({
          ...item,
          links: links.filter(
            (l) => l.src_id === item.memory.id || l.dst_id === item.memory.id,
          ),
        }));
      }

      if (results.length > 0) {
        scheduleBackground(
          this.ctx,
          touchMemories(
            getD1Session(this.env.DB, "write"),
            tenantId,
            results.map((r) => r.memory.id),
          ),
        );
      }

      return {
        meta: {
          backend: "homelab_hybrid",
          degraded: false,
          indexed_up_to_seq: searchRes.indexed_up_to_seq,
        },
        results,
      };
    } catch (err) {
      const results = await searchD1FtsBackup(session, tenantId, input);
      if (results.length > 0) {
        scheduleBackground(
          this.ctx,
          touchMemories(
            getD1Session(this.env.DB, "write"),
            tenantId,
            results.map((r) => r.memory.id),
          ),
        );
      }
      return {
        meta: {
          backend: "cloudflare_fts_backup",
          degraded: true,
          fallback_reason: err instanceof Error ? err.message : String(err),
        },
        results,
      };
    }
  }

  async get(
    input: MemoryGetInput,
  ): Promise<{ memory: MemoryRecord; links: MemoryLink[] } | null> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "read");
    const found = await getMemory(
      session,
      tenantId,
      input.id,
      input.include_links ?? true,
    );
    if (found) {
      scheduleBackground(
        this.ctx,
        touchMemories(getD1Session(this.env.DB, "write"), tenantId, [found.memory.id]),
      );
    }
    return found;
  }

  async list(
    input: MemoryListInput,
  ): Promise<{
    memories: MemoryRecord[];
    total: number;
    has_more: boolean;
    next_cursor: string | null;
  }> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "read");
    return listMemories(session, tenantId, input);
  }

  async exportSnapshot(
    options: ExportMemoriesOptions & { tenantId?: string } = {},
  ): Promise<InternalExportResponse> {
    const tenantId = resolveTenantId(options.tenantId, this.env);
    const session = getD1Session(this.env.DB, "read");
    return exportMemories(session, tenantId, options);
  }

  async applyBatch(request: InternalBatchRequest): Promise<InternalBatchResponse> {
    const defaultTenant = resolveTenantId(request.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "write");
    const results: InternalBatchItemResult[] = [];
    const emittedEvents: MemorySyncEvent[] = [];
    let succeeded = 0;
    let failed = 0;
    let conflicts = 0;

    for (let index = 0; index < request.operations.length; index++) {
      const operation = request.operations[index]!;
      try {
        if (operation.op === "store") {
          const tenantId = resolveTenantId(
            operation.input.tenant_id ?? defaultTenant,
            this.env,
          );
          const res = await storeMemory(session, tenantId, operation.input);
          if (res.created && res.event) {
            emittedEvents.push(res.event);
          }
          succeeded++;
          results.push({
            index,
            op: "store",
            ok: true,
            memory_id: res.memory.id,
            sync_seq: res.memory.sync_seq,
            created: res.created,
            deduped: res.deduped,
          });
        } else if (operation.op === "update") {
          const tenantId = resolveTenantId(
            operation.input.tenant_id ?? defaultTenant,
            this.env,
          );
          const res = await updateMemory(session, tenantId, operation.input);
          emittedEvents.push(...res.events);
          succeeded++;
          results.push({
            index,
            op: "update",
            ok: true,
            memory_id: res.memory.id,
            superseded_id: res.superseded_memory?.id ?? null,
            sync_seq: res.memory.sync_seq,
          });
        } else if (operation.op === "forget") {
          const tenantId = resolveTenantId(
            operation.input.tenant_id ?? defaultTenant,
            this.env,
          );
          const res = await forgetMemory(session, tenantId, operation.input);
          if (res.event) {
            emittedEvents.push(res.event);
          }
          if (res.ok) {
            succeeded++;
          } else {
            failed++;
          }
          results.push({
            index,
            op: "forget",
            ok: res.ok,
            memory_id: operation.input.id,
            found: res.found,
            sync_seq: res.event?.seq,
            ...(res.ok ? {} : { error: `Memory not found: ${operation.input.id}` }),
          });
        } else if (operation.op === "link") {
          const tenantId = resolveTenantId(
            operation.input.tenant_id ?? defaultTenant,
            this.env,
          );
          await linkMemories(session, tenantId, operation.input);
          succeeded++;
          results.push({
            index,
            op: "link",
            ok: true,
            memory_id: operation.input.src_id,
          });
        } else if (operation.op === "enrich") {
          const tenantId = resolveTenantId(
            operation.tenant_id ?? defaultTenant,
            this.env,
          );
          const res = await updateEnrichedTerms(
            session,
            tenantId,
            operation.memory_id,
            operation.enriched_terms,
          );
          if (res.ok) {
            succeeded++;
            results.push({
              index,
              op: "enrich",
              ok: true,
              memory_id: res.memory_id,
              sync_seq: res.sync_seq,
            });
          } else {
            failed++;
            results.push({
              index,
              op: "enrich",
              ok: false,
              memory_id: operation.memory_id,
              error: `Memory not found: ${operation.memory_id}`,
            });
          }
        }
      } catch (err) {
        failed++;
        if (err instanceof MemoryConflictError) {
          conflicts++;
          results.push({
            index,
            op: operation.op,
            ok: false,
            conflict: true,
            error: err.message,
            memory_id: err.memoryId,
            expected_sync_seq: err.expectedSyncSeq,
            actual_sync_seq: err.actualSyncSeq,
          });
        } else if (
          err instanceof MemoryNotFoundError ||
          err instanceof MemoryValidationError
        ) {
          results.push({
            index,
            op: operation.op,
            ok: false,
            error: err.message,
          });
        } else {
          results.push({
            index,
            op: operation.op,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (emittedEvents.length > 0) {
      pushSyncEventsAsync(this.env, this.ctx, emittedEvents);
    }

    return {
      ok: failed === 0,
      processed: request.operations.length,
      succeeded,
      failed,
      conflicts,
      pushed_events: emittedEvents.length,
      results,
    };
  }

  async update(input: MemoryUpdateInput): Promise<UpdateMemoryResult> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "write");
    const result = await updateMemory(session, tenantId, input);
    pushSyncEventsAsync(this.env, this.ctx, result.events);
    return result;
  }

  async forget(input: MemoryForgetInput): Promise<ForgetMemoryResult> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "write");
    const result = await forgetMemory(session, tenantId, input);
    if (result.event) {
      pushSyncEventsAsync(this.env, this.ctx, [result.event]);
    }
    return result;
  }

  async link(input: MemoryLinkInput): Promise<MemoryLink> {
    const tenantId = resolveTenantId(input.tenant_id, this.env);
    const session = getD1Session(this.env.DB, "write");
    return linkMemories(session, tenantId, input);
  }

  async scopes(tenantId?: string): Promise<ScopeSummary[]> {
    const resolved = resolveTenantId(tenantId, this.env);
    return listScopes(getD1Session(this.env.DB, "read"), resolved);
  }

  async profile(
    scope: string,
    tenantId?: string,
  ): Promise<{ scope: string; total: number; memories: MemoryRecord[] }> {
    const resolved = resolveTenantId(tenantId, this.env);
    return getScopeProfile(getD1Session(this.env.DB, "read"), resolved, scope);
  }
}
