import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sqliteWasm from "node-sqlite3-wasm";

const { Database } = sqliteWasm as {
  Database: new (filename: string) => WasmDatabase;
};

interface WasmRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

interface WasmStatement {
  all(params?: unknown[]): Record<string, unknown>[];
  get(params?: unknown[]): Record<string, unknown> | undefined;
  run(params?: unknown[]): WasmRunResult;
  finalize(): void;
}

interface WasmDatabase {
  exec(sql: string): void;
  prepare(sql: string): WasmStatement;
  close(): void;
}

const MIGRATION_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../migrations/0001_init.sql",
);

function normalizeBindings(values: unknown[]): unknown[] {
  return values.map((v) => {
    if (v === undefined) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    return v;
  });
}

function isQueryStatement(sql: string): boolean {
  const trimmed = sql.trimStart();
  return /^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
}

class MockD1PreparedStatement implements D1PreparedStatement {
  private readonly bindings: unknown[];

  constructor(
    private readonly rawDb: WasmDatabase,
    private readonly sql: string,
    bindings: unknown[] = [],
  ) {
    this.bindings = bindings;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1PreparedStatement(
      this.rawDb,
      this.sql,
      normalizeBindings(values),
    );
  }

  private execQuery(): { results: Record<string, unknown>[]; changes: number; lastRowId: number } {
    const stmt = this.rawDb.prepare(this.sql);
    try {
      if (isQueryStatement(this.sql)) {
        const rows = stmt.all(this.bindings);
        return { results: rows, changes: 0, lastRowId: 0 };
      }
      const res = stmt.run(this.bindings);
      return {
        results: [],
        changes: Number(res.changes ?? 0),
        lastRowId: Number(res.lastInsertRowid ?? 0),
      };
    } finally {
      stmt.finalize();
    }
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const { results } = this.execQuery();
    const row = results[0];
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { results, changes, lastRowId } = this.execQuery();
    return {
      success: true,
      results: results as T[],
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: results.length,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.run<T>();
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<[string[], ...T[]] | T[]> {
    const { results } = this.execQuery();
    if (results.length === 0) {
      return options?.columnNames ? ([[]] as unknown as [string[], ...T[]]) : [];
    }
    const keys = Object.keys(results[0]!);
    const rows = results.map((r) => keys.map((k) => r[k])) as unknown as T[];
    if (options?.columnNames) {
      return [keys, ...rows];
    }
    return rows;
  }
}

class MockD1Session implements D1DatabaseSession {
  constructor(
    private readonly rawDb: WasmDatabase,
    private bookmark: string | null = "mock-bookmark-0",
  ) {}

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this.rawDb, query);
  }

  async batch<T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    this.rawDb.exec("BEGIN IMMEDIATE");
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        results.push(await stmt.all<T>());
      }
      this.rawDb.exec("COMMIT");
      return results;
    } catch (err) {
      try {
        this.rawDb.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors if transaction already aborted
      }
      throw err;
    }
  }

  getBookmark(): D1SessionBookmark | null {
    return this.bookmark;
  }
}

export interface TestD1Context {
  db: D1Database;
  rawDb: WasmDatabase;
  close(): void;
}

export function createTestD1(): TestD1Context {
  const rawDb = new Database(":memory:");
  const migrationSql = fs.readFileSync(MIGRATION_PATH, "utf8");
  rawDb.exec(migrationSql);

  const defaultSession = new MockD1Session(rawDb);

  const db = {
    prepare(query: string): D1PreparedStatement {
      return defaultSession.prepare(query);
    },
    async batch<T = unknown>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      return defaultSession.batch<T>(statements);
    },
    async exec(query: string): Promise<D1ExecResult> {
      rawDb.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    withSession(constraintOrBookmark?: D1SessionBookmark): D1DatabaseSession {
      return new MockD1Session(rawDb, constraintOrBookmark ?? "mock-bookmark-1");
    },
  } as unknown as D1Database;

  return {
    db,
    rawDb,
    close: () => rawDb.close(),
  };
}
