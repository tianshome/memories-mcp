export const QWEN3_RETRIEVAL_INSTRUCTION =
  'Instruct: Given a search query, retrieve relevant stored agent memories\nQuery: ';

export function formatQwen3Query(query: string): string {
  return `${QWEN3_RETRIEVAL_INSTRUCTION}${query}`;
}

export interface RerankHit {
  index: number;
  relevance_score: number;
}

export interface InferenceClientOptions {
  embedUrl: string;
  rerankUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  healthTimeoutMs?: number;
}

interface EmbeddingsApiResponse {
  data?: Array<{
    index?: number;
    embedding?: unknown;
  }>;
}

interface RerankApiResponse {
  results?: Array<{
    index?: unknown;
    relevance_score?: unknown;
    score?: unknown;
  }>;
}

/**
 * Client for local llama.cpp embedding and reranking servers.
 */
export class InferenceClient {
  private readonly embedUrl: string;
  private readonly rerankUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly healthTimeoutMs: number;

  constructor(options: InferenceClientOptions) {
    this.embedUrl = options.embedUrl.replace(/\/+$/, '');
    this.rerankUrl = options.rerankUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 750;
  }

  async embedDocument(text: string): Promise<number[]> {
    const response = await this.postJson<EmbeddingsApiResponse>(
      `${this.embedUrl}/v1/embeddings`,
      { input: text },
      this.timeoutMs,
    );

    const items = Array.isArray(response.data) ? [...response.data] : [];
    items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vector = items[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error('Embedder returned empty or invalid embedding vector');
    }
    return vector.map((v) => Number(v));
  }

  async embedQuery(query: string): Promise<number[]> {
    return this.embedDocument(formatQwen3Query(query));
  }

  async rerank(query: string, docs: string[], topN: number): Promise<RerankHit[]> {
    if (docs.length === 0 || topN <= 0) {
      return [];
    }

    const boundedTopN = Math.min(topN, docs.length);
    const response = await this.postJson<RerankApiResponse>(
      `${this.rerankUrl}/v1/rerank`,
      {
        query,
        documents: docs,
        top_n: boundedTopN,
      },
      this.timeoutMs,
    );

    const rawResults = Array.isArray(response.results) ? response.results : [];
    const normalized: RerankHit[] = [];

    for (const item of rawResults) {
      const index = typeof item.index === 'number' ? item.index : -1;
      if (!Number.isInteger(index) || index < 0 || index >= docs.length) {
        continue;
      }
      const rawScore =
        typeof item.relevance_score === 'number'
          ? item.relevance_score
          : typeof item.score === 'number'
            ? item.score
            : Number.NaN;
      if (!Number.isFinite(rawScore)) {
        continue;
      }
      normalized.push({ index, relevance_score: rawScore });
    }

    normalized.sort((a, b) => {
      if (b.relevance_score !== a.relevance_score) {
        return b.relevance_score - a.relevance_score;
      }
      return a.index - b.index;
    });

    return normalized.slice(0, boundedTopN);
  }

  async checkEmbedderHealth(): Promise<boolean> {
    return this.probeHealth(`${this.embedUrl}/health`);
  }

  async checkRerankerHealth(): Promise<boolean> {
    return this.probeHealth(`${this.rerankUrl}/health`);
  }

  private async probeHealth(url: string): Promise<boolean> {
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async postJson<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Inference request to ${url} failed with HTTP ${res.status}: ${errBody}`);
    }

    return (await res.json()) as T;
  }
}
