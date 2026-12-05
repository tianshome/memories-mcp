-- D1 schema for distributed agent memory edge store and sync log

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  scope TEXT NOT NULL DEFAULT 'global',
  memory_type TEXT NOT NULL CHECK (memory_type IN ('fact', 'preference', 'decision', 'procedural', 'episodic')),
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  enriched_terms TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.8,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived', 'deleted')),
  superseded_by TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  sync_seq INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_active_dedupe
  ON memories (tenant_id, scope, content_hash)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memories_lookup
  ON memories (tenant_id, status, scope, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_sync_seq
  ON memories (sync_seq);

CREATE TABLE IF NOT EXISTS memory_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  memory_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  payload_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_events_tenant_seq
  ON memory_events (tenant_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  title,
  content,
  tags_json,
  keywords_json,
  enriched_terms,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, content, tags_json, keywords_json, enriched_terms)
  VALUES (new.rowid, new.title, new.content, new.tags_json, new.keywords_json, new.enriched_terms);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json, keywords_json, enriched_terms)
  VALUES ('delete', old.rowid, old.title, old.content, old.tags_json, old.keywords_json, old.enriched_terms);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF title, content, tags_json, keywords_json, enriched_terms ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json, keywords_json, enriched_terms)
  VALUES ('delete', old.rowid, old.title, old.content, old.tags_json, old.keywords_json, old.enriched_terms);
  INSERT INTO memories_fts(rowid, title, content, tags_json, keywords_json, enriched_terms)
  VALUES (new.rowid, new.title, new.content, new.tags_json, new.keywords_json, new.enriched_terms);
END;

CREATE TABLE IF NOT EXISTS memory_links (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  src_id TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('relates_to', 'contradicts', 'supersedes', 'derived_from', 'part_of')),
  weight REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, src_id, dst_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_memory_links_dst
  ON memory_links (tenant_id, dst_id);
