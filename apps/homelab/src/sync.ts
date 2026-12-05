import {
  InternalSyncResponseSchema,
  type InternalIngestResponse,
  type MemoryRecord,
  type MemorySyncEvent,
} from '@memory/shared';
import type { MirrorStore } from './mirror-db.js';
import { buildEmbedText } from './qdrant.js';

export interface SyncVectorStore {
  upsertMemory(record: MemoryRecord, denseVector: number[]): Promise<void>;
  deleteMemory(memoryId: string): Promise<void>;
}

export interface SyncEmbedder {
  embedDocument(text: string): Promise<number[]>;
}

export interface SyncEngineOptions {
  mirror: MirrorStore;
  qdrant: SyncVectorStore;
  inference: SyncEmbedder;
  syncUrl: string;
  internalSecret: string;
  syncIntervalMs: number;
  syncTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Serialized push/pull synchronization engine between Cloudflare D1 and homelab Qdrant + SQLite mirror.
 */
export class SyncEngine {
  private readonly mirror: MirrorStore;
  private readonly qdrant: SyncVectorStore;
  private readonly inference: SyncEmbedder;
  private readonly syncUrl: string;
  private readonly internalSecret: string;
  private readonly syncIntervalMs: number;
  private readonly syncTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  private lockChain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: SyncEngineOptions) {
    this.mirror = options.mirror;
    this.qdrant = options.qdrant;
    this.inference = options.inference;
    this.syncUrl = options.syncUrl.replace(/\/+$/, '');
    this.internalSecret = options.internalSecret;
    this.syncIntervalMs = options.syncIntervalMs;
    this.syncTimeoutMs = options.syncTimeoutMs ?? 10000;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.stopped = false;

    void this.pullNow().catch((err) => {
      console.warn('Initial Cloudflare sync pull failed (will retry on interval):', err);
    });

    this.timer = setInterval(() => {
      if (this.stopped) {
        return;
      }
      void this.pullNow().catch((err) => {
        console.warn('Scheduled Cloudflare sync pull failed:', err);
      });
    }, this.syncIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pullNow(): Promise<{ applied: number; last_seq: number }> {
    return this.runExclusive(() => this.pullLoopUnlocked());
  }

  async ingestPushEvents(events: MemorySyncEvent[]): Promise<InternalIngestResponse> {
    return this.runExclusive(async () => {
      const sorted = [...events].sort((a, b) => a.seq - b.seq);
      let processed = 0;
      let gapDetected = false;

      for (const event of sorted) {
        const lastSeq = this.mirror.getLastSeq();

        if (event.seq <= lastSeq) {
          // Idempotent ignore: already processed in causal order.
          continue;
        }

        if (event.seq === lastSeq + 1) {
          await this.applyEventUnlocked(event, true);
          processed++;
          continue;
        }

        // Gap detected (event.seq > lastSeq + 1): pull missing events first.
        gapDetected = true;
        try {
          await this.pullLoopUnlocked();
        } catch (err) {
          console.warn(`Gap-triggered pull after seq=${lastSeq} failed:`, err);
        }

        const updatedLastSeq = this.mirror.getLastSeq();
        if (event.seq <= updatedLastSeq) {
          processed++;
          continue;
        }

        if (event.seq === updatedLastSeq + 1) {
          await this.applyEventUnlocked(event, true);
          processed++;
          continue;
        }

        // Pull could not bridge the gap yet: index this memory without advancing last_seq past the gap.
        await this.applyEventUnlocked(event, false);
        processed++;
      }

      return {
        ok: true,
        processed,
        last_seq: this.mirror.getLastSeq(),
        gap_detected: gapDetected,
      };
    });
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockChain.then(fn, fn);
    this.lockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async pullLoopUnlocked(): Promise<{ applied: number; last_seq: number }> {
    let applied = 0;
    const maxPages = 1000;

    for (let page = 0; page < maxPages; page++) {
      const after = this.mirror.getLastSeq();
      const url = `${this.syncUrl}/internal/sync?after=${after}&limit=100`;

      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          'x-internal-secret': this.internalSecret,
        },
        signal: AbortSignal.timeout(this.syncTimeoutMs),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Sync pull HTTP ${res.status} from ${url}: ${body}`);
      }

      const rawJson = await res.json();
      const parsed = InternalSyncResponseSchema.parse(rawJson);
      const events = [...parsed.events].sort((a, b) => a.seq - b.seq);

      for (const event of events) {
        const currentLastSeq = this.mirror.getLastSeq();
        if (event.seq <= currentLastSeq) {
          continue;
        }
        await this.applyEventUnlocked(event, true);
        applied++;
      }

      if (!parsed.has_more || events.length === 0 || this.mirror.getLastSeq() === after) {
        break;
      }
    }

    return { applied, last_seq: this.mirror.getLastSeq() };
  }

  private async applyEventUnlocked(event: MemorySyncEvent, advanceLastSeq: boolean): Promise<void> {
    const existing = this.mirror.getMemory(event.memory_id);
    if (existing && existing.sync_seq >= event.seq) {
      if (advanceLastSeq) {
        const current = this.mirror.getLastSeq();
        if (event.seq > current) {
          this.mirror.setLastSeq(event.seq);
        }
      }
      return;
    }

    const isDelete = event.op === 'delete' || event.memory?.status === 'deleted';
    if (isDelete) {
      await this.qdrant.deleteMemory(event.memory_id);
      this.mirror.applyDelete(event.memory_id, advanceLastSeq ? event.seq : undefined);
      return;
    }

    if (!event.memory) {
      throw new Error(`Upsert sync event seq=${event.seq} missing memory payload`);
    }

    const embedText = buildEmbedText(event.memory);
    const denseVector = await this.inference.embedDocument(embedText);
    await this.qdrant.upsertMemory(event.memory, denseVector);

    this.mirror.applyUpsert(
      {
        id: event.memory.id,
        tenant_id: event.memory.tenant_id,
        scope: event.memory.scope,
        memory_type: event.memory.memory_type,
        title: event.memory.title,
        content: event.memory.content,
        status: event.memory.status,
        importance: event.memory.importance,
        updated_at: event.memory.updated_at,
        sync_seq: Math.max(event.seq, event.memory.sync_seq),
        payload_json: JSON.stringify(event.memory),
      },
      advanceLastSeq ? event.seq : undefined,
    );
  }
}
