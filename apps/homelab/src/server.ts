import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  InternalIngestRequestSchema,
  InternalSearchRequestSchema,
  type HomelabHealthResponse,
  type InternalIngestResponse,
  type InternalSearchResponse,
} from '@memory/shared';
import { verifyInternalHeader } from './auth.js';
import { loadConfig, type HomelabConfig } from './config.js';
import { InferenceClient } from './inference.js';
import { SqliteMirrorDb, type MirrorStore } from './mirror-db.js';
import { QdrantMemoryStore, type QdrantSearchOutput } from './qdrant.js';
import { SyncEngine } from './sync.js';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface ServerDependencies {
  config: HomelabConfig;
  mirror: MirrorStore;
  qdrant: Pick<QdrantMemoryStore, 'checkHealth' | 'ensureCollection' | 'hybridSearch'>;
  inference: Pick<InferenceClient, 'checkEmbedderHealth' | 'checkRerankerHealth'>;
  sync: Pick<SyncEngine, 'ingestPushEvents' | 'start' | 'stop'>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds limit');
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Invalid JSON body');
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidJsonError();
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Create the homelab HTTP request handler (exported separately for unit tests).
 */
export function createHomelabRequestHandler(deps: ServerDependencies) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

    try {
      if (method === 'GET' && pathname === '/health') {
        const [qdrantOk, embedderOk, rerankerOk] = await Promise.all([
          deps.qdrant.checkHealth(),
          deps.inference.checkEmbedderHealth(),
          deps.inference.checkRerankerHealth(),
        ]);

        const ok = qdrantOk && embedderOk && rerankerOk;
        const health: HomelabHealthResponse = {
          ok,
          qdrant: qdrantOk,
          embedder: embedderOk,
          reranker: rerankerOk,
          last_seq: deps.mirror.getLastSeq(),
          model_embed: deps.config.modelEmbed,
          model_rerank: deps.config.modelRerank,
          vector_dim: deps.config.embedDim,
        };
        sendJson(res, ok ? 200 : 503, health);
        return;
      }

      if (method === 'POST' && pathname === '/internal/ingest') {
        if (!verifyInternalHeader(req.headers, deps.config.internalSyncSecret)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readJsonBody(req);
        const parsed = InternalIngestRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, {
            error: 'Invalid ingest payload',
            details: parsed.error.issues,
          });
          return;
        }

        const result: InternalIngestResponse = await deps.sync.ingestPushEvents(parsed.data.events);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/internal/search') {
        if (!verifyInternalHeader(req.headers, deps.config.internalSyncSecret)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readJsonBody(req);
        const parsed = InternalSearchRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, {
            error: 'Invalid search payload',
            details: parsed.error.issues,
          });
          return;
        }

        const searchOut: QdrantSearchOutput = await deps.qdrant.hybridSearch(parsed.data);
        const response: InternalSearchResponse = {
          hits: searchOut.hits,
          indexed_up_to_seq: deps.mirror.getLastSeq(),
          mode: searchOut.mode,
        };
        sendJson(res, 200, response);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      console.error(`Unhandled error on ${method} ${pathname}:`, err);
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  };
}

export function createHomelabHttpServer(deps: ServerDependencies): Server {
  return createServer((req, res) => {
    void createHomelabRequestHandler(deps)(req, res);
  });
}

export function startHomelabServer(config: HomelabConfig = loadConfig()): {
  server: Server;
  deps: ServerDependencies;
} {
  if (!config.internalSyncSecret) {
    console.warn('Warning: INTERNAL_SYNC_SECRET is empty; /internal/* endpoints will reject all requests.');
  }

  const mirror = new SqliteMirrorDb(config.sqlitePath);
  const inference = new InferenceClient({
    embedUrl: config.embedUrl,
    rerankUrl: config.rerankUrl,
    timeoutMs: config.inferenceTimeoutMs,
  });
  const qdrant = new QdrantMemoryStore({
    qdrantUrl: config.qdrantUrl,
    collectionName: config.qdrantCollection,
    embedDim: config.embedDim,
    inference,
  });
  const sync = new SyncEngine({
    mirror,
    qdrant,
    inference,
    syncUrl: config.cloudflareSyncUrl,
    internalSecret: config.internalSyncSecret,
    syncIntervalMs: config.syncIntervalMs,
    syncTimeoutMs: config.syncTimeoutMs,
  });

  const deps: ServerDependencies = {
    config,
    mirror,
    qdrant,
    inference,
    sync,
  };

  const server = createHomelabHttpServer(deps);

  server.listen(config.port, config.host, () => {
    console.log(
      `Homelab memory-node listening on http://${config.host}:${config.port} (qdrant=${config.qdrantUrl}, embed=${config.embedUrl}, rerank=${config.rerankUrl})`,
    );
    void qdrant.ensureCollection().catch((err) => {
      console.warn('Initial Qdrant collection check deferred until Qdrant is ready:', err);
    });
    sync.start();
  });

  const shutdown = () => {
    sync.stop();
    server.close(() => {
      mirror.close();
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  return { server, deps };
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  startHomelabServer();
}
