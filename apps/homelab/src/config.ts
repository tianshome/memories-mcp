export interface HomelabConfig {
  port: number;
  host: string;
  internalSyncSecret: string;
  cloudflareSyncUrl: string;
  qdrantUrl: string;
  embedUrl: string;
  rerankUrl: string;
  sqlitePath: string;
  embedDim: number;
  syncIntervalMs: number;
  qdrantCollection: string;
  modelEmbed: string;
  modelRerank: string;
  inferenceTimeoutMs: number;
  syncTimeoutMs: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${name}: ${raw}`);
  }
  return parsed;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Load homelab service configuration from environment variables with defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): HomelabConfig {
  return {
    port: parsePositiveInt(env.PORT, 8790, 'PORT'),
    host: env.HOST?.trim() || '0.0.0.0',
    internalSyncSecret: env.INTERNAL_SYNC_SECRET ?? '',
    cloudflareSyncUrl: stripTrailingSlash(
      env.CLOUDFLARE_SYNC_URL?.trim() || 'http://127.0.0.1:8787',
    ),
    qdrantUrl: stripTrailingSlash(env.QDRANT_URL?.trim() || 'http://qdrant:6333'),
    embedUrl: stripTrailingSlash(env.EMBED_URL?.trim() || 'http://llama-embed:8791'),
    rerankUrl: stripTrailingSlash(env.RERANK_URL?.trim() || 'http://llama-rerank:8792'),
    sqlitePath: env.SQLITE_PATH?.trim() || '/data/sqlite/mirror.db',
    embedDim: parsePositiveInt(env.EMBED_DIM, 1024, 'EMBED_DIM'),
    syncIntervalMs: parsePositiveInt(env.SYNC_INTERVAL_MS, 30000, 'SYNC_INTERVAL_MS'),
    qdrantCollection: env.QDRANT_COLLECTION?.trim() || 'agent_memories',
    modelEmbed: env.MODEL_EMBED?.trim() || 'Qwen3-Embedding-0.6B',
    modelRerank: env.MODEL_RERANK?.trim() || 'bge-reranker-v2-m3',
    inferenceTimeoutMs: parsePositiveInt(env.INFERENCE_TIMEOUT_MS, 15000, 'INFERENCE_TIMEOUT_MS'),
    syncTimeoutMs: parsePositiveInt(env.SYNC_TIMEOUT_MS, 10000, 'SYNC_TIMEOUT_MS'),
  };
}
