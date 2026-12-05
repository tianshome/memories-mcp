import { ulid } from "ulid";
import {
  buildTieredFts5Queries,
  computeSalienceMultiplier,
  normalizeContent,
  rrfFuse,
  sha256Hex,
  type ExportStatusFilter,
  type InternalExportResponse,
  type LinkRelation,
  type MemoryForgetInput,
  type MemoryLink,
  type MemoryLinkInput,
  type MemoryListInput,
  type MemoryRecallInput,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryStoreInput,
  type MemorySyncEvent,
  type MemoryType,
  type MemoryUpdateInput,
  type RecallResultItem,
} from "@memory/shared";

interface RawMemoryRow {
  id: string;
  tenant_id: string;
  scope: string;
  memory_type: MemoryType;
  title: string;
  content: string;
  content_hash: string;
  tags_json: string;
  keywords_json: string;
  enriched_terms: string;
  metadata_json: string;
  importance: number;
  confidence: number;
  status: MemoryStatus;
  superseded_by: string | null;
  access_count: number;
  last_accessed_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  sync_seq: number;
}

interface RawMemoryWithRankRow extends RawMemoryRow {
  fts_rank: number;
}

interface RawEventRow {
  seq: number;
  op: "upsert" | "delete";
  memory_id: string;
  tenant_id: string;
  payload_json: string | null;
  created_at: number;
}

interface RawLinkRow {
  tenant_id: string;
  src_id: string;
  dst_id: string;
  relation: LinkRelation;
  weight: number;
  created_at: number;
}

export interface ScopeSummary {
  scope: string;
  count: number;
  last_updated_at: number;
}

export interface StoreMemoryResult {
  memory: MemoryRecord;
  created: boolean;
  deduped: boolean;
  event: MemorySyncEvent | null;
}

export interface UpdateMemoryResult {
  memory: MemoryRecord;
  superseded_memory: MemoryRecord | null;
  link: MemoryLink | null;
  events: MemorySyncEvent[];
}

export interface ForgetMemoryResult {
  ok: boolean;
  found: boolean;
  hard: boolean;
  event: MemorySyncEvent | null;
}

export class MemoryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryNotFoundError";
  }
}

export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryValidationError";
  }
}

export class MemoryConflictError extends Error {
  constructor(
    public readonly memoryId: string,
    public readonly expectedSyncSeq: number,
    public readonly actualSyncSeq: number,
  ) {
    super(
      `Memory ${memoryId} conflict: expected sync_seq ${expectedSyncSeq}, actual ${actualSyncSeq}`,
    );
    this.name = "MemoryConflictError";
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function rowToMemoryRecord(row: RawMemoryRow): MemoryRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    scope: row.scope,
    memory_type: row.memory_type,
    title: row.title ?? "",
    content: row.content,
    content_hash: row.content_hash,
    tags: safeJsonParse<string[]>(row.tags_json, []),
    keywords: safeJsonParse<string[]>(row.keywords_json, []),
    enriched_terms: row.enriched_terms ?? "",
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    status: row.status,
    superseded_by: row.superseded_by ?? null,
    access_count: Number(row.access_count),
    last_accessed_at:
      row.last_accessed_at === null || row.last_accessed_at === undefined
        ? null
        : Number(row.last_accessed_at),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    expires_at:
      row.expires_at === null || row.expires_at === undefined
        ? null
        : Number(row.expires_at),
    sync_seq: Number(row.sync_seq),
  };
}

function rowToMemoryLink(row: RawLinkRow): MemoryLink {
  return {
    tenant_id: row.tenant_id,
    src_id: row.src_id,
    dst_id: row.dst_id,
    relation: row.relation,
    weight: Number(row.weight),
    created_at: Number(row.created_at),
  };
}

export function getD1Session(
  db: D1Database,
  mode: "write" | "read" = "read",
): D1DatabaseSession {
  if (typeof db.withSession === "function") {
    return db.withSession(mode === "write" ? "first-primary" : undefined);
  }
  return db as unknown as D1DatabaseSession;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function buildFilterClauses(params: {
  alias: string;
  tenantId: string;
  scope?: string;
  memoryTypes?: MemoryType[];
  tags?: string[];
  minImportance?: number;
  includeSuperseded?: boolean;
  now: number;
}): { sql: string; bindings: unknown[] } {
  const { alias, tenantId, scope, memoryTypes, tags, minImportance, includeSuperseded, now } =
    params;
  const clauses: string[] = [`${alias}.tenant_id = ?`];
  const bindings: unknown[] = [tenantId];

  if (includeSuperseded) {
    clauses.push(`${alias}.status IN ('active', 'superseded')`);
  } else {
    clauses.push(`${alias}.status = 'active'`);
  }

  clauses.push(`(${alias}.expires_at IS NULL OR ${alias}.expires_at > ?)`);
  bindings.push(now);

  if (scope) {
    clauses.push(`${alias}.scope = ?`);
    bindings.push(scope);
  }

  if (memoryTypes && memoryTypes.length > 0) {
    clauses.push(`${alias}.memory_type IN (${placeholders(memoryTypes.length)})`);
    bindings.push(...memoryTypes);
  }

  if (minImportance !== undefined) {
    clauses.push(`${alias}.importance >= ?`);
    bindings.push(minImportance);
  }

  if (tags && tags.length > 0) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_each(${alias}.tags_json) WHERE value IN (${placeholders(tags.length)}))`,
    );
    bindings.push(...tags);
  }

  return {
    sql: clauses.join(" AND "),
    bindings,
  };
}

export async function storeMemory(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryStoreInput,
): Promise<StoreMemoryResult> {
  const scope = input.scope ?? "global";
  const memoryType = input.memory_type ?? "fact";
  const title = input.title ?? "";
  const tags = input.tags ?? [];
  const keywords = input.keywords ?? [];
  const metadata = input.metadata ?? {};
  const importance = input.importance ?? 0.5;
  const confidence = input.confidence ?? 0.9;
  const expiresAt = input.expires_at ?? null;

  const contentHash = await sha256Hex(normalizeContent(input.content));

  const existing = await session
    .prepare(
      `SELECT * FROM memories WHERE tenant_id = ? AND scope = ? AND content_hash = ? AND status = 'active' LIMIT 1`,
    )
    .bind(tenantId, scope, contentHash)
    .first<RawMemoryRow>();

  if (existing) {
    return {
      memory: rowToMemoryRecord(existing),
      created: false,
      deduped: true,
      event: null,
    };
  }

  const id = ulid();
  const now = Date.now();
  const draftRecord: MemoryRecord = {
    id,
    tenant_id: tenantId,
    scope,
    memory_type: memoryType,
    title,
    content: input.content,
    content_hash: contentHash,
    tags,
    keywords,
    enriched_terms: "",
    metadata,
    importance,
    confidence,
    status: "active",
    superseded_by: null,
    access_count: 0,
    last_accessed_at: null,
    created_at: now,
    updated_at: now,
    expires_at: expiresAt,
    sync_seq: 0,
  };

  try {
    const results = await session.batch<RawMemoryRow>([
      session
        .prepare(
          `INSERT INTO memories (
            id, tenant_id, scope, memory_type, title, content, content_hash,
            tags_json, keywords_json, enriched_terms, metadata_json,
            importance, confidence, status, superseded_by,
            access_count, last_accessed_at, created_at, updated_at, expires_at, sync_seq
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 'active', NULL, 0, NULL, ?, ?, ?, 0)`,
        )
        .bind(
          id,
          tenantId,
          scope,
          memoryType,
          title,
          input.content,
          contentHash,
          JSON.stringify(tags),
          JSON.stringify(keywords),
          JSON.stringify(metadata),
          importance,
          confidence,
          now,
          now,
          expiresAt,
        ),
      session
        .prepare(
          `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES ('upsert', ?, ?, ?, ?)`,
        )
        .bind(id, tenantId, JSON.stringify(draftRecord), now),
      session
        .prepare(`UPDATE memories SET sync_seq = last_insert_rowid() WHERE id = ?`)
        .bind(id),
      session
        .prepare(
          `UPDATE memory_events SET payload_json = json_set(payload_json, '$.sync_seq', seq) WHERE seq = (SELECT sync_seq FROM memories WHERE id = ?) AND payload_json IS NOT NULL`,
        )
        .bind(id),
      session.prepare(`SELECT * FROM memories WHERE id = ? LIMIT 1`).bind(id),
    ]);

    const committedRow = results[4]?.results?.[0];
    if (!committedRow) {
      throw new Error(`Failed to read committed memory ${id}`);
    }
    const memory = rowToMemoryRecord(committedRow);
    return {
      memory,
      created: true,
      deduped: false,
      event: {
        seq: memory.sync_seq,
        op: "upsert",
        memory_id: memory.id,
        tenant_id: memory.tenant_id,
        memory,
        created_at: now,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE constraint")) {
      const raced = await session
        .prepare(
          `SELECT * FROM memories WHERE tenant_id = ? AND scope = ? AND content_hash = ? AND status = 'active' LIMIT 1`,
        )
        .bind(tenantId, scope, contentHash)
        .first<RawMemoryRow>();
      if (raced) {
        return {
          memory: rowToMemoryRecord(raced),
          created: false,
          deduped: true,
          event: null,
        };
      }
    }
    throw err;
  }
}

export async function getMemory(
  session: D1DatabaseSession,
  tenantId: string,
  id: string,
  includeLinks: boolean = true,
): Promise<{ memory: MemoryRecord; links: MemoryLink[] } | null> {
  const row = await session
    .prepare(
      `SELECT * FROM memories WHERE id = ? AND tenant_id = ? AND status != 'deleted' LIMIT 1`,
    )
    .bind(id, tenantId)
    .first<RawMemoryRow>();

  if (!row) {
    return null;
  }

  const memory = rowToMemoryRecord(row);
  const links = includeLinks ? await getLinksForMemoryIds(session, tenantId, [id]) : [];
  return { memory, links };
}

export async function touchMemories(
  session: D1DatabaseSession,
  tenantId: string,
  ids: string[],
  now: number = Date.now(),
): Promise<void> {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  if (uniqueIds.length === 0) {
    return;
  }

  // Updates ONLY access_count and last_accessed_at so column-scoped memories_au FTS trigger never fires.
  await session
    .prepare(
      `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE tenant_id = ? AND id IN (${placeholders(uniqueIds.length)})`,
    )
    .bind(now, tenantId, ...uniqueIds)
    .run();
}

function parseListCursor(cursor: string): { updatedAt: number; id: string } {
  const sepIdx = cursor.indexOf(":");
  if (sepIdx <= 0 || sepIdx === cursor.length - 1) {
    throw new MemoryValidationError(`Invalid list cursor: ${cursor}`);
  }
  const updatedAt = Number.parseInt(cursor.slice(0, sepIdx), 10);
  const id = cursor.slice(sepIdx + 1);
  if (!Number.isFinite(updatedAt) || updatedAt < 0 || !id) {
    throw new MemoryValidationError(`Invalid list cursor: ${cursor}`);
  }
  return { updatedAt, id };
}

export async function listMemories(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryListInput,
): Promise<{
  memories: MemoryRecord[];
  total: number;
  has_more: boolean;
  next_cursor: string | null;
}> {
  const now = Date.now();
  const status = input.status ?? "active";
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;

  const clauses: string[] = ["tenant_id = ?", "status = ?"];
  const bindings: unknown[] = [tenantId, status];

  if (status === "active") {
    clauses.push("(expires_at IS NULL OR expires_at > ?)");
    bindings.push(now);
  }
  if (input.scope) {
    clauses.push("scope = ?");
    bindings.push(input.scope);
  }
  if (input.memory_type) {
    clauses.push("memory_type = ?");
    bindings.push(input.memory_type);
  }
  if (input.created_after !== undefined) {
    clauses.push("created_at >= ?");
    bindings.push(input.created_after);
  }
  if (input.updated_after !== undefined) {
    clauses.push("updated_at >= ?");
    bindings.push(input.updated_after);
  }
  if (input.tags && input.tags.length > 0) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value IN (${placeholders(input.tags.length)}))`,
    );
    bindings.push(...input.tags);
  }

  const whereSql = clauses.join(" AND ");

  if (input.cursor) {
    const parsed = parseListCursor(input.cursor);
    const [countRes, rowsRes] = await session.batch<{ total: number } | RawMemoryRow>([
      session
        .prepare(`SELECT COUNT(*) AS total FROM memories WHERE ${whereSql}`)
        .bind(...bindings),
      session
        .prepare(
          `SELECT * FROM memories
           WHERE ${whereSql}
             AND (updated_at < ? OR (updated_at = ? AND id < ?))
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`,
        )
        .bind(...bindings, parsed.updatedAt, parsed.updatedAt, parsed.id, limit + 1),
    ]);

    const totalRow = countRes?.results?.[0] as { total: number } | undefined;
    const total = Number(totalRow?.total ?? 0);
    const rawRows = (rowsRes?.results ?? []) as RawMemoryRow[];
    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const memories = pageRows.map(rowToMemoryRecord);
    const last = memories[memories.length - 1];

    return {
      memories,
      total,
      has_more: hasMore,
      next_cursor: hasMore && last ? `${last.updated_at}:${last.id}` : null,
    };
  }

  const [countRes, rowsRes] = await session.batch<{ total: number } | RawMemoryRow>([
    session
      .prepare(`SELECT COUNT(*) AS total FROM memories WHERE ${whereSql}`)
      .bind(...bindings),
    session
      .prepare(
        `SELECT * FROM memories WHERE ${whereSql} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...bindings, limit, offset),
  ]);

  const totalRow = countRes?.results?.[0] as { total: number } | undefined;
  const total = Number(totalRow?.total ?? 0);
  const rawRows = (rowsRes?.results ?? []) as RawMemoryRow[];
  const memories = rawRows.map(rowToMemoryRecord);
  const hasMore = offset + memories.length < total;
  const last = memories[memories.length - 1];

  return {
    memories,
    total,
    has_more: hasMore,
    next_cursor: hasMore && last ? `${last.updated_at}:${last.id}` : null,
  };
}

export async function updateMemory(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryUpdateInput,
): Promise<UpdateMemoryResult> {
  const existingRow = await session
    .prepare(
      `SELECT * FROM memories WHERE id = ? AND tenant_id = ? AND status != 'deleted' LIMIT 1`,
    )
    .bind(input.id, tenantId)
    .first<RawMemoryRow>();

  if (!existingRow) {
    throw new MemoryNotFoundError(`Memory not found: ${input.id}`);
  }

  const existing = rowToMemoryRecord(existingRow);
  if (
    input.expected_sync_seq !== undefined &&
    existing.sync_seq !== input.expected_sync_seq
  ) {
    throw new MemoryConflictError(
      existing.id,
      input.expected_sync_seq,
      existing.sync_seq,
    );
  }

  const mode = input.mode ?? "in_place";
  const now = Date.now();

  const nextTitle = input.title ?? existing.title;
  const nextContent = input.content ?? existing.content;
  const nextScope = input.scope ?? existing.scope;
  const nextType = input.memory_type ?? existing.memory_type;
  const nextTags = input.tags ?? existing.tags;
  const nextKeywords = input.keywords ?? existing.keywords;
  const nextMetadata = input.metadata ?? existing.metadata;
  const nextImportance = input.importance ?? existing.importance;
  const nextConfidence = input.confidence ?? existing.confidence;
  const nextExpiresAt =
    input.expires_at !== undefined ? input.expires_at : existing.expires_at;
  const nextHash =
    input.content !== undefined
      ? await sha256Hex(normalizeContent(nextContent))
      : existing.content_hash;

  if (mode === "in_place") {
    const nextStatus = input.status ?? existing.status;
    const op: "upsert" | "delete" = nextStatus === "deleted" ? "delete" : "upsert";
    const draftRecord: MemoryRecord = {
      ...existing,
      scope: nextScope,
      memory_type: nextType,
      title: nextTitle,
      content: nextContent,
      content_hash: nextHash,
      tags: nextTags,
      keywords: nextKeywords,
      metadata: nextMetadata,
      importance: nextImportance,
      confidence: nextConfidence,
      status: nextStatus,
      expires_at: nextExpiresAt,
      updated_at: now,
    };

    const statements: D1PreparedStatement[] = [
      session
        .prepare(
          `UPDATE memories
           SET scope = ?, memory_type = ?, title = ?, content = ?, content_hash = ?,
               tags_json = ?, keywords_json = ?, metadata_json = ?,
               importance = ?, confidence = ?, status = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .bind(
          nextScope,
          nextType,
          nextTitle,
          nextContent,
          nextHash,
          JSON.stringify(nextTags),
          JSON.stringify(nextKeywords),
          JSON.stringify(nextMetadata),
          nextImportance,
          nextConfidence,
          nextStatus,
          nextExpiresAt,
          now,
          existing.id,
          tenantId,
        ),
      session
        .prepare(
          `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          op,
          existing.id,
          tenantId,
          op === "delete" ? null : JSON.stringify(draftRecord),
          now,
        ),
      session
        .prepare(`UPDATE memories SET sync_seq = last_insert_rowid() WHERE id = ?`)
        .bind(existing.id),
    ];

    if (op === "upsert") {
      statements.push(
        session
          .prepare(
            `UPDATE memory_events SET payload_json = json_set(payload_json, '$.sync_seq', seq) WHERE seq = (SELECT sync_seq FROM memories WHERE id = ?) AND payload_json IS NOT NULL`,
          )
          .bind(existing.id),
      );
    }

    statements.push(
      session.prepare(`SELECT * FROM memories WHERE id = ? LIMIT 1`).bind(existing.id),
    );

    const results = await session.batch<RawMemoryRow>(statements);
    const committedRow = results[results.length - 1]?.results?.[0];
    if (!committedRow) {
      throw new Error(`Failed to read updated memory ${existing.id}`);
    }
    const committed = rowToMemoryRecord(committedRow);
    return {
      memory: committed,
      superseded_memory: null,
      link: null,
      events: [
        {
          seq: committed.sync_seq,
          op,
          memory_id: committed.id,
          tenant_id: committed.tenant_id,
          memory: op === "delete" ? null : committed,
          created_at: now,
        },
      ],
    };
  }

  // mode === 'supersede'
  if (existing.status === "superseded") {
    throw new MemoryValidationError(
      `Memory ${existing.id} is already superseded by ${existing.superseded_by ?? "another record"}`,
    );
  }

  const newId = ulid();
  const oldSupersededDraft: MemoryRecord = {
    ...existing,
    status: "superseded",
    superseded_by: newId,
    updated_at: now,
  };
  const newDraft: MemoryRecord = {
    id: newId,
    tenant_id: tenantId,
    scope: nextScope,
    memory_type: nextType,
    title: nextTitle,
    content: nextContent,
    content_hash: nextHash,
    tags: nextTags,
    keywords: nextKeywords,
    enriched_terms: existing.enriched_terms,
    metadata: nextMetadata,
    importance: nextImportance,
    confidence: nextConfidence,
    status: "active",
    superseded_by: null,
    access_count: 0,
    last_accessed_at: null,
    created_at: now,
    updated_at: now,
    expires_at: nextExpiresAt,
    sync_seq: 0,
  };

  // Update old status BEFORE inserting new record so partial unique index on active records permits identical content.
  const results = await session.batch<RawMemoryRow>([
    session
      .prepare(
        `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
      )
      .bind(newId, now, existing.id, tenantId),
    session
      .prepare(
        `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES ('upsert', ?, ?, ?, ?)`,
      )
      .bind(existing.id, tenantId, JSON.stringify(oldSupersededDraft), now),
    session
      .prepare(`UPDATE memories SET sync_seq = last_insert_rowid() WHERE id = ?`)
      .bind(existing.id),
    session
      .prepare(
        `UPDATE memory_events SET payload_json = json_set(payload_json, '$.sync_seq', seq) WHERE seq = (SELECT sync_seq FROM memories WHERE id = ?) AND payload_json IS NOT NULL`,
      )
      .bind(existing.id),
    session
      .prepare(
        `INSERT INTO memories (
          id, tenant_id, scope, memory_type, title, content, content_hash,
          tags_json, keywords_json, enriched_terms, metadata_json,
          importance, confidence, status, superseded_by,
          access_count, last_accessed_at, created_at, updated_at, expires_at, sync_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, 0, NULL, ?, ?, ?, 0)`,
      )
      .bind(
        newId,
        tenantId,
        nextScope,
        nextType,
        nextTitle,
        nextContent,
        nextHash,
        JSON.stringify(nextTags),
        JSON.stringify(nextKeywords),
        existing.enriched_terms,
        JSON.stringify(nextMetadata),
        nextImportance,
        nextConfidence,
        now,
        now,
        nextExpiresAt,
      ),
    session
      .prepare(
        `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES ('upsert', ?, ?, ?, ?)`,
      )
      .bind(newId, tenantId, JSON.stringify(newDraft), now),
    session
      .prepare(`UPDATE memories SET sync_seq = last_insert_rowid() WHERE id = ?`)
      .bind(newId),
    session
      .prepare(
        `UPDATE memory_events SET payload_json = json_set(payload_json, '$.sync_seq', seq) WHERE seq = (SELECT sync_seq FROM memories WHERE id = ?) AND payload_json IS NOT NULL`,
      )
      .bind(newId),
    session
      .prepare(
        `INSERT OR IGNORE INTO memory_links (tenant_id, src_id, dst_id, relation, weight, created_at) VALUES (?, ?, ?, 'supersedes', 1.0, ?)`,
      )
      .bind(tenantId, newId, existing.id, now),
    session.prepare(`SELECT * FROM memories WHERE id = ? LIMIT 1`).bind(existing.id),
    session.prepare(`SELECT * FROM memories WHERE id = ? LIMIT 1`).bind(newId),
  ]);

  const oldCommittedRow = results[9]?.results?.[0];
  const newCommittedRow = results[10]?.results?.[0];
  if (!oldCommittedRow || !newCommittedRow) {
    throw new Error(`Failed to read superseded records (${existing.id} -> ${newId})`);
  }

  const oldCommitted = rowToMemoryRecord(oldCommittedRow);
  const newCommitted = rowToMemoryRecord(newCommittedRow);
  const link: MemoryLink = {
    tenant_id: tenantId,
    src_id: newId,
    dst_id: existing.id,
    relation: "supersedes",
    weight: 1.0,
    created_at: now,
  };

  return {
    memory: newCommitted,
    superseded_memory: oldCommitted,
    link,
    events: [
      {
        seq: oldCommitted.sync_seq,
        op: "upsert",
        memory_id: oldCommitted.id,
        tenant_id: oldCommitted.tenant_id,
        memory: oldCommitted,
        created_at: now,
      },
      {
        seq: newCommitted.sync_seq,
        op: "upsert",
        memory_id: newCommitted.id,
        tenant_id: newCommitted.tenant_id,
        memory: newCommitted,
        created_at: now,
      },
    ],
  };
}

export async function forgetMemory(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryForgetInput,
): Promise<ForgetMemoryResult> {
  const existing = await session
    .prepare(`SELECT * FROM memories WHERE id = ? AND tenant_id = ? LIMIT 1`)
    .bind(input.id, tenantId)
    .first<RawMemoryRow>();

  if (!existing) {
    return { ok: false, found: false, hard: input.hard ?? false, event: null };
  }

  const now = Date.now();
  const hard = input.hard ?? false;

  if (hard) {
    const results = await session.batch<{ seq: number }>([
      session
        .prepare(`DELETE FROM memory_links WHERE tenant_id = ? AND (src_id = ? OR dst_id = ?)`)
        .bind(tenantId, input.id, input.id),
      session
        .prepare(`DELETE FROM memories WHERE id = ? AND tenant_id = ?`)
        .bind(input.id, tenantId),
      session
        .prepare(
          `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES ('delete', ?, ?, NULL, ?)`,
        )
        .bind(input.id, tenantId, now),
      session.prepare(`SELECT last_insert_rowid() AS seq`),
    ]);

    const seq = Number(results[3]?.results?.[0]?.seq ?? 0);
    return {
      ok: true,
      found: true,
      hard: true,
      event: {
        seq,
        op: "delete",
        memory_id: input.id,
        tenant_id: tenantId,
        memory: null,
        created_at: now,
      },
    };
  }

  if (existing.status === "deleted") {
    return { ok: true, found: true, hard: false, event: null };
  }

  const results = await session.batch<RawMemoryRow>([
    session
      .prepare(`UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .bind(now, input.id, tenantId),
    session
      .prepare(
        `INSERT INTO memory_events (op, memory_id, tenant_id, payload_json, created_at) VALUES ('delete', ?, ?, NULL, ?)`,
      )
      .bind(input.id, tenantId, now),
    session
      .prepare(`UPDATE memories SET sync_seq = last_insert_rowid() WHERE id = ?`)
      .bind(input.id),
    session.prepare(`SELECT * FROM memories WHERE id = ? LIMIT 1`).bind(input.id),
  ]);

  const committed = results[3]?.results?.[0];
  const seq = Number(committed?.sync_seq ?? 0);

  return {
    ok: true,
    found: true,
    hard: false,
    event: {
      seq,
      op: "delete",
      memory_id: input.id,
      tenant_id: tenantId,
      memory: null,
      created_at: now,
    },
  };
}

export async function linkMemories(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryLinkInput,
): Promise<MemoryLink> {
  if (input.src_id === input.dst_id) {
    throw new MemoryValidationError("Cannot link a memory to itself");
  }

  const rows = await session
    .prepare(
      `SELECT id FROM memories WHERE tenant_id = ? AND status != 'deleted' AND id IN (?, ?)`,
    )
    .bind(tenantId, input.src_id, input.dst_id)
    .all<{ id: string }>();

  const foundIds = new Set((rows.results ?? []).map((r) => r.id));
  if (!foundIds.has(input.src_id)) {
    throw new MemoryNotFoundError(`Source memory not found: ${input.src_id}`);
  }
  if (!foundIds.has(input.dst_id)) {
    throw new MemoryNotFoundError(`Destination memory not found: ${input.dst_id}`);
  }

  const now = Date.now();
  const weight = input.weight ?? 1.0;

  await session
    .prepare(
      `INSERT INTO memory_links (tenant_id, src_id, dst_id, relation, weight, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, src_id, dst_id, relation) DO UPDATE SET weight = excluded.weight`,
    )
    .bind(tenantId, input.src_id, input.dst_id, input.relation, weight, now)
    .run();

  return {
    tenant_id: tenantId,
    src_id: input.src_id,
    dst_id: input.dst_id,
    relation: input.relation,
    weight,
    created_at: now,
  };
}

export async function getLinksForMemoryIds(
  session: D1DatabaseSession,
  tenantId: string,
  ids: string[],
): Promise<MemoryLink[]> {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  if (uniqueIds.length === 0) {
    return [];
  }
  const ph = placeholders(uniqueIds.length);
  const res = await session
    .prepare(
      `SELECT tenant_id, src_id, dst_id, relation, weight, created_at
       FROM memory_links
       WHERE tenant_id = ? AND (src_id IN (${ph}) OR dst_id IN (${ph}))`,
    )
    .bind(tenantId, ...uniqueIds, ...uniqueIds)
    .all<RawLinkRow>();

  return (res.results ?? []).map(rowToMemoryLink);
}

export async function hydrateMemoriesByIds(
  session: D1DatabaseSession,
  tenantId: string,
  ids: string[],
  filters: {
    scope?: string;
    memoryTypes?: MemoryType[];
    tags?: string[];
    minImportance?: number;
    includeSuperseded?: boolean;
  },
): Promise<Map<string, MemoryRecord>> {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  const map = new Map<string, MemoryRecord>();
  if (uniqueIds.length === 0) {
    return map;
  }

  const now = Date.now();
  const filter = buildFilterClauses({
    alias: "m",
    tenantId,
    scope: filters.scope,
    memoryTypes: filters.memoryTypes,
    tags: filters.tags,
    minImportance: filters.minImportance,
    includeSuperseded: filters.includeSuperseded,
    now,
  });

  const res = await session
    .prepare(
      `SELECT m.* FROM memories m
       WHERE m.id IN (${placeholders(uniqueIds.length)}) AND ${filter.sql}`,
    )
    .bind(...uniqueIds, ...filter.bindings)
    .all<RawMemoryRow>();

  for (const row of res.results ?? []) {
    map.set(row.id, rowToMemoryRecord(row));
  }
  return map;
}

export async function searchD1TailAfterSeq(
  session: D1DatabaseSession,
  tenantId: string,
  afterSeq: number,
  query: string,
  filters: {
    scope?: string;
    memoryTypes?: MemoryType[];
    tags?: string[];
    minImportance?: number;
    includeSuperseded?: boolean;
    limit: number;
  },
): Promise<RecallResultItem[]> {
  const now = Date.now();
  const { strictAnd, relaxedOrPrefix } = buildTieredFts5Queries(query);
  const matchExpr = relaxedOrPrefix ?? strictAnd;
  if (!matchExpr) {
    return [];
  }

  const filter = buildFilterClauses({
    alias: "m",
    tenantId,
    scope: filters.scope,
    memoryTypes: filters.memoryTypes,
    tags: filters.tags,
    minImportance: filters.minImportance,
    includeSuperseded: filters.includeSuperseded,
    now,
  });

  const res = await session
    .prepare(
      `SELECT m.*, bm25(memories_fts, 3.0, 1.5, 2.0, 2.0, 1.5) AS fts_rank
       FROM memories_fts
       JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.sync_seq > ? AND ${filter.sql}
       ORDER BY fts_rank ASC
       LIMIT ?`,
    )
    .bind(matchExpr, afterSeq, ...filter.bindings, filters.limit)
    .all<RawMemoryWithRankRow>();

  return (res.results ?? []).map((row) => {
    const memory = rowToMemoryRecord(row);
    const salience = computeSalienceMultiplier({
      importance: memory.importance,
      memory_type: memory.memory_type,
      updated_at: memory.updated_at,
      last_accessed_at: memory.last_accessed_at,
      now,
    });
    const bm25Magnitude = Math.max(0.1, -Number(row.fts_rank || -1));
    return {
      memory,
      score: bm25Magnitude * salience,
      match_source: "edge_fresh_tail" as const,
    };
  });
}

export async function searchD1FtsBackup(
  session: D1DatabaseSession,
  tenantId: string,
  input: MemoryRecallInput,
): Promise<RecallResultItem[]> {
  const now = Date.now();
  const limit = input.limit ?? 10;
  const effectiveTypes =
    input.memory_types ?? (input.memory_type ? [input.memory_type] : undefined);

  const { strictAnd, relaxedOrPrefix } = buildTieredFts5Queries(input.query);
  if (!strictAnd && !relaxedOrPrefix) {
    return [];
  }

  const filter = buildFilterClauses({
    alias: "m",
    tenantId,
    scope: input.scope,
    memoryTypes: effectiveTypes,
    tags: input.tags,
    minImportance: input.min_importance,
    includeSuperseded: input.include_superseded,
    now,
  });

  const candidateLimit = Math.min(limit * 3, 60);
  const candidatesById = new Map<string, MemoryRecord>();
  const strictIds: string[] = [];
  const relaxedIds: string[] = [];

  if (strictAnd) {
    const strictRes = await session
      .prepare(
        `SELECT m.*, bm25(memories_fts, 3.0, 1.5, 2.0, 2.0, 1.5) AS fts_rank
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND ${filter.sql}
         ORDER BY fts_rank ASC
         LIMIT ?`,
      )
      .bind(strictAnd, ...filter.bindings, candidateLimit)
      .all<RawMemoryWithRankRow>();

    for (const row of strictRes.results ?? []) {
      const record = rowToMemoryRecord(row);
      candidatesById.set(record.id, record);
      strictIds.push(record.id);
    }
  }

  if (
    relaxedOrPrefix &&
    relaxedOrPrefix !== strictAnd &&
    strictIds.length < limit * 2
  ) {
    const relaxedRes = await session
      .prepare(
        `SELECT m.*, bm25(memories_fts, 3.0, 1.5, 2.0, 2.0, 1.5) AS fts_rank
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ? AND ${filter.sql}
         ORDER BY fts_rank ASC
         LIMIT ?`,
      )
      .bind(relaxedOrPrefix, ...filter.bindings, candidateLimit)
      .all<RawMemoryWithRankRow>();

    for (const row of relaxedRes.results ?? []) {
      const record = rowToMemoryRecord(row);
      candidatesById.set(record.id, record);
      relaxedIds.push(record.id);
    }
  }

  if (candidatesById.size === 0) {
    return [];
  }

  const fusedScores = rrfFuse([
    { ids: strictIds, weight: 2.0 },
    { ids: relaxedIds, weight: 1.0 },
  ]);

  const scored = new Map<
    string,
    {
      memory: MemoryRecord;
      score: number;
      match_source: "edge_fts_backup" | "edge_graph_expansion";
    }
  >();

  for (const [id, baseRrf] of fusedScores.entries()) {
    const memory = candidatesById.get(id);
    if (!memory) {
      continue;
    }
    const salience = computeSalienceMultiplier({
      importance: memory.importance,
      memory_type: memory.memory_type,
      updated_at: memory.updated_at,
      last_accessed_at: memory.last_accessed_at,
      now,
    });
    scored.set(id, {
      memory,
      score: baseRrf * salience,
      match_source: "edge_fts_backup",
    });
  }

  const includeLinks = input.include_links !== false;
  let allLinks: MemoryLink[] = [];

  if (includeLinks) {
    const seedEntries = [...scored.entries()]
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, Math.min(limit, 10));
    const seedIds = seedEntries.map(([id]) => id);
    const seedLinks = await getLinksForMemoryIds(session, tenantId, seedIds);
    allLinks = seedLinks;

    const seedScoreMap = new Map(seedEntries.map(([id, item]) => [id, item.score]));
    const neighborCandidateWeight = new Map<string, number>();

    for (const link of seedLinks) {
      if (link.relation === "supersedes" && !input.include_superseded) {
        continue;
      }
      if (seedScoreMap.has(link.src_id) && !scored.has(link.dst_id)) {
        const nextScore = (seedScoreMap.get(link.src_id) ?? 0) * 0.45 * link.weight;
        neighborCandidateWeight.set(
          link.dst_id,
          Math.max(neighborCandidateWeight.get(link.dst_id) ?? 0, nextScore),
        );
      }
      if (seedScoreMap.has(link.dst_id) && !scored.has(link.src_id)) {
        const nextScore = (seedScoreMap.get(link.dst_id) ?? 0) * 0.45 * link.weight;
        neighborCandidateWeight.set(
          link.src_id,
          Math.max(neighborCandidateWeight.get(link.src_id) ?? 0, nextScore),
        );
      }
    }

    if (neighborCandidateWeight.size > 0) {
      const neighbors = await hydrateMemoriesByIds(
        session,
        tenantId,
        [...neighborCandidateWeight.keys()],
        {
          scope: input.scope,
          memoryTypes: effectiveTypes,
          tags: input.tags,
          minImportance: input.min_importance,
          includeSuperseded: input.include_superseded,
        },
      );

      for (const [neighborId, neighborMemory] of neighbors.entries()) {
        const baseNeighbor = neighborCandidateWeight.get(neighborId) ?? 0;
        const salience = computeSalienceMultiplier({
          importance: neighborMemory.importance,
          memory_type: neighborMemory.memory_type,
          updated_at: neighborMemory.updated_at,
          last_accessed_at: neighborMemory.last_accessed_at,
          now,
        });
        scored.set(neighborId, {
          memory: neighborMemory,
          score: baseNeighbor * salience,
          match_source: "edge_graph_expansion",
        });
      }
    }
  }

  const sorted = [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  if (!includeLinks) {
    return sorted;
  }

  const returnedIds = new Set(sorted.map((item) => item.memory.id));
  const missingLinkIds = [...returnedIds].filter(
    (id) => !allLinks.some((l) => l.src_id === id || l.dst_id === id),
  );
  if (missingLinkIds.length > 0) {
    const extraLinks = await getLinksForMemoryIds(session, tenantId, missingLinkIds);
    const seen = new Set(
      allLinks.map((l) => `${l.src_id}:${l.dst_id}:${l.relation}`),
    );
    for (const l of extraLinks) {
      const k = `${l.src_id}:${l.dst_id}:${l.relation}`;
      if (!seen.has(k)) {
        seen.add(k);
        allLinks.push(l);
      }
    }
  }

  return sorted.map((item) => ({
    ...item,
    links: allLinks.filter(
      (l) => l.src_id === item.memory.id || l.dst_id === item.memory.id,
    ),
  }));
}

export async function getLatestSeq(session: D1DatabaseSession): Promise<number> {
  const row = await session
    .prepare(`SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM memory_events`)
    .first<{ latest_seq: number }>();
  return Number(row?.latest_seq ?? 0);
}

export async function listEventsAfter(
  session: D1DatabaseSession,
  afterSeq: number,
  limit: number = 100,
): Promise<{
  events: MemorySyncEvent[];
  latest_seq: number;
  has_more: boolean;
}> {
  const clampedLimit = Math.min(Math.max(1, limit), 500);
  const [latestRes, eventsRes] = await session.batch<{ latest_seq: number } | RawEventRow>([
    session.prepare(`SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM memory_events`),
    session
      .prepare(
        `SELECT seq, op, memory_id, tenant_id, payload_json, created_at
         FROM memory_events
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .bind(afterSeq, clampedLimit + 1),
  ]);

  const latestSeq = Number(
    (latestRes?.results?.[0] as { latest_seq: number } | undefined)?.latest_seq ?? 0,
  );
  const rawRows = (eventsRes?.results ?? []) as RawEventRow[];
  const hasMore = rawRows.length > clampedLimit;
  const pageRows = hasMore ? rawRows.slice(0, clampedLimit) : rawRows;

  const events: MemorySyncEvent[] = pageRows.map((row) => {
    const parsedMemory =
      row.op === "upsert" && row.payload_json
        ? safeJsonParse<MemoryRecord | null>(row.payload_json, null)
        : null;
    if (parsedMemory) {
      parsedMemory.sync_seq = Number(row.seq);
    }
    return {
      seq: Number(row.seq),
      op: row.op,
      memory_id: row.memory_id,
      tenant_id: row.tenant_id,
      memory: parsedMemory,
      created_at: Number(row.created_at),
    };
  });

  return {
    events,
    latest_seq: latestSeq,
    has_more: hasMore,
  };
}

export async function updateEnrichedTerms(
  session: D1DatabaseSession,
  tenantId: string,
  memoryId: string,
  enrichedTerms: string,
): Promise<{ ok: boolean; memory_id: string; sync_seq?: number }> {
  const existing = await session
    .prepare(
      `SELECT id, sync_seq FROM memories WHERE id = ? AND tenant_id = ? AND status != 'deleted' LIMIT 1`,
    )
    .bind(memoryId, tenantId)
    .first<{ id: string; sync_seq: number }>();

  if (!existing) {
    return { ok: false, memory_id: memoryId };
  }

  await session
    .prepare(
      `UPDATE memories SET enriched_terms = ? WHERE id = ? AND tenant_id = ?`,
    )
    .bind(enrichedTerms, memoryId, tenantId)
    .run();

  return {
    ok: true,
    memory_id: memoryId,
    sync_seq: Number(existing.sync_seq),
  };
}

export interface ExportMemoriesOptions {
  scope?: string;
  status?: ExportStatusFilter;
  createdAfter?: number;
  updatedAfter?: number;
  cursor?: string;
  limit?: number;
  includeLinks?: boolean;
}

/**
 * Keyset-paginated snapshot export (O(N) total reads across the table; no OFFSET scans).
 */
export async function exportMemories(
  session: D1DatabaseSession,
  tenantId: string,
  options: ExportMemoriesOptions = {},
): Promise<InternalExportResponse> {
  const now = Date.now();
  const status = options.status ?? "active";
  const clampedLimit = Math.min(Math.max(1, options.limit ?? 200), 500);
  const includeLinks = options.includeLinks !== false;

  const clauses: string[] = ["tenant_id = ?"];
  const bindings: unknown[] = [tenantId];

  if (status === "all") {
    clauses.push("status != 'deleted'");
  } else {
    clauses.push("status = ?");
    bindings.push(status);
    if (status === "active") {
      clauses.push("(expires_at IS NULL OR expires_at > ?)");
      bindings.push(now);
    }
  }

  if (options.scope) {
    clauses.push("scope = ?");
    bindings.push(options.scope);
  }
  if (options.createdAfter !== undefined) {
    clauses.push("created_at >= ?");
    bindings.push(options.createdAfter);
  }
  if (options.updatedAfter !== undefined) {
    clauses.push("updated_at >= ?");
    bindings.push(options.updatedAfter);
  }
  if (options.cursor) {
    clauses.push("id > ?");
    bindings.push(options.cursor);
  }

  const whereSql = clauses.join(" AND ");

  const [latestRes, rowsRes] = await session.batch<{ latest_seq: number } | RawMemoryRow>([
    session.prepare(`SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM memory_events`),
    session
      .prepare(
        `SELECT * FROM memories WHERE ${whereSql} ORDER BY id ASC LIMIT ?`,
      )
      .bind(...bindings, clampedLimit + 1),
  ]);

  const latestSeq = Number(
    (latestRes?.results?.[0] as { latest_seq: number } | undefined)?.latest_seq ?? 0,
  );
  const rawRows = (rowsRes?.results ?? []) as RawMemoryRow[];
  const hasMore = rawRows.length > clampedLimit;
  const pageRows = hasMore ? rawRows.slice(0, clampedLimit) : rawRows;
  const memories = pageRows.map(rowToMemoryRecord);
  const last = memories[memories.length - 1];

  const links =
    includeLinks && memories.length > 0
      ? await getLinksForMemoryIds(
          session,
          tenantId,
          memories.map((m) => m.id),
        )
      : [];

  return {
    memories,
    links,
    next_cursor: hasMore && last ? last.id : null,
    has_more: hasMore,
    latest_seq: latestSeq,
  };
}

export async function listScopes(
  session: D1DatabaseSession,
  tenantId: string,
): Promise<ScopeSummary[]> {
  const now = Date.now();
  const res = await session
    .prepare(
      `SELECT scope, COUNT(*) AS count, MAX(updated_at) AS last_updated_at
       FROM memories
       WHERE tenant_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
       GROUP BY scope
       ORDER BY count DESC, last_updated_at DESC`,
    )
    .bind(tenantId, now)
    .all<{ scope: string; count: number; last_updated_at: number }>();

  return (res.results ?? []).map((row) => ({
    scope: row.scope,
    count: Number(row.count),
    last_updated_at: Number(row.last_updated_at),
  }));
}

export async function getScopeProfile(
  session: D1DatabaseSession,
  tenantId: string,
  scope: string,
): Promise<{ scope: string; total: number; memories: MemoryRecord[] }> {
  const now = Date.now();
  const [countRes, rowsRes] = await session.batch<{ total: number } | RawMemoryRow>([
    session
      .prepare(
        `SELECT COUNT(*) AS total
         FROM memories
         WHERE tenant_id = ? AND scope = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(tenantId, scope, now),
    session
      .prepare(
        `SELECT *
         FROM memories
         WHERE tenant_id = ? AND scope = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY
           CASE memory_type
             WHEN 'preference' THEN 1
             WHEN 'decision' THEN 2
             WHEN 'procedural' THEN 3
             WHEN 'fact' THEN 4
             ELSE 5
           END ASC,
           importance DESC,
           updated_at DESC
         LIMIT 30`,
      )
      .bind(tenantId, scope, now),
  ]);

  const total = Number(
    (countRes?.results?.[0] as { total: number } | undefined)?.total ?? 0,
  );
  const memories = ((rowsRes?.results ?? []) as RawMemoryRow[]).map(
    rowToMemoryRecord,
  );

  return { scope, total, memories };
}
