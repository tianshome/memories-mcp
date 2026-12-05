import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as NodeDatabaseSync, StatementSync as NodeStatementSync } from 'node:sqlite';

export interface MirrorMemoryRow {
  id: string;
  tenant_id: string;
  scope: string;
  memory_type: string;
  title: string;
  content: string;
  status: string;
  importance: number;
  updated_at: number;
  sync_seq: number;
  payload_json: string;
}

export interface MirrorStore {
  getLastSeq(): number;
  setLastSeq(seq: number): void;
  getMemory(memoryId: string): MirrorMemoryRow | null;
  applyUpsert(row: MirrorMemoryRow, advanceSeqTo?: number): void;
  applyDelete(memoryId: string, advanceSeqTo?: number): void;
  listMemories(): MirrorMemoryRow[];
  close(): void;
}

const require = createRequire(import.meta.url);

function loadDatabaseSync(): typeof NodeDatabaseSync {
  const sqlite = require('node:sqlite') as typeof import('node:sqlite');
  return sqlite.DatabaseSync;
}

/**
 * SQLite mirror store backed by Node 22 built-in node:sqlite (DatabaseSync).
 */
export class SqliteMirrorDb implements MirrorStore {
  private readonly db: NodeDatabaseSync;
  private readonly getSeqStmt: NodeStatementSync;
  private readonly setSeqStmt: NodeStatementSync;
  private readonly advanceSeqStmt: NodeStatementSync;
  private readonly getMemoryStmt: NodeStatementSync;
  private readonly upsertMemoryStmt: NodeStatementSync;
  private readonly deleteMemoryStmt: NodeStatementSync;
  private readonly listMemoriesStmt: NodeStatementSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const DatabaseSync = loadDatabaseSync();
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      INSERT OR IGNORE INTO sync_state (id, last_seq, updated_at) VALUES (1, 0, 0);

      CREATE TABLE IF NOT EXISTS memories_mirror (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        importance REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        sync_seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_mirror_tenant_status
        ON memories_mirror(tenant_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_memories_mirror_sync_seq
        ON memories_mirror(sync_seq);
    `);

    this.getSeqStmt = this.db.prepare('SELECT last_seq FROM sync_state WHERE id = 1');
    this.setSeqStmt = this.db.prepare(
      'UPDATE sync_state SET last_seq = ?, updated_at = ? WHERE id = 1',
    );
    this.advanceSeqStmt = this.db.prepare(
      'UPDATE sync_state SET last_seq = MAX(last_seq, ?), updated_at = ? WHERE id = 1',
    );
    this.getMemoryStmt = this.db.prepare('SELECT * FROM memories_mirror WHERE id = ?');
    this.upsertMemoryStmt = this.db.prepare(`
      INSERT INTO memories_mirror (
        id, tenant_id, scope, memory_type, title, content,
        status, importance, updated_at, sync_seq, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        scope = excluded.scope,
        memory_type = excluded.memory_type,
        title = excluded.title,
        content = excluded.content,
        status = excluded.status,
        importance = excluded.importance,
        updated_at = excluded.updated_at,
        sync_seq = excluded.sync_seq,
        payload_json = excluded.payload_json
    `);
    this.deleteMemoryStmt = this.db.prepare('DELETE FROM memories_mirror WHERE id = ?');
    this.listMemoriesStmt = this.db.prepare('SELECT * FROM memories_mirror ORDER BY updated_at DESC');
  }

  getLastSeq(): number {
    const row = this.getSeqStmt.get() as { last_seq?: number } | undefined;
    return typeof row?.last_seq === 'number' ? row.last_seq : 0;
  }

  setLastSeq(seq: number): void {
    this.setSeqStmt.run(seq, Date.now());
  }

  getMemory(memoryId: string): MirrorMemoryRow | null {
    const row = this.getMemoryStmt.get(memoryId) as MirrorMemoryRow | undefined;
    return row ?? null;
  }

  applyUpsert(row: MirrorMemoryRow, advanceSeqTo?: number): void {
    this.inTransaction(() => {
      this.upsertMemoryStmt.run(
        row.id,
        row.tenant_id,
        row.scope,
        row.memory_type,
        row.title,
        row.content,
        row.status,
        row.importance,
        row.updated_at,
        row.sync_seq,
        row.payload_json,
      );
      if (advanceSeqTo !== undefined) {
        this.advanceSeqStmt.run(advanceSeqTo, Date.now());
      }
    });
  }

  applyDelete(memoryId: string, advanceSeqTo?: number): void {
    this.inTransaction(() => {
      this.deleteMemoryStmt.run(memoryId);
      if (advanceSeqTo !== undefined) {
        this.advanceSeqStmt.run(advanceSeqTo, Date.now());
      }
    });
  }

  listMemories(): MirrorMemoryRow[] {
    return this.listMemoriesStmt.all() as unknown as MirrorMemoryRow[];
  }

  close(): void {
    this.db.close();
  }

  private inTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when already rolled back.
      }
      throw err;
    }
  }
}
