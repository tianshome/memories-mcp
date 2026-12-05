import { describe, expect, it } from 'vitest';
import {
  InferenceClient,
  QWEN3_RETRIEVAL_INSTRUCTION,
  formatQwen3Query,
} from '../src/inference.js';

describe('Qwen3 query prompt formatting', () => {
  it('prepends exact Qwen3 retrieval instruction', () => {
    const formatted = formatQwen3Query('cold magnetic zero-resistance physics');
    expect(formatted).toBe(
      `${QWEN3_RETRIEVAL_INSTRUCTION}cold magnetic zero-resistance physics`,
    );
    expect(formatted).toBe(
      'Instruct: Given a search query, retrieve relevant stored agent memories\nQuery: cold magnetic zero-resistance physics',
    );
  });

  it('embedDocument sends raw document text to POST /v1/embeddings', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new InferenceClient({
      embedUrl: 'http://llama-embed:8791/',
      rerankUrl: 'http://llama-rerank:8792/',
      fetchFn: mockFetch,
    });

    const vec = await client.embedDocument('ferromagnetic superconductors');
    expect(vec).toEqual([0.1, 0.2, 0.3]);
    expect(calls).toEqual([
      {
        url: 'http://llama-embed:8791/v1/embeddings',
        body: { input: 'ferromagnetic superconductors' },
      },
    ]);
  });

  it('embedQuery prepends Qwen3 instruction before calling /v1/embeddings', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.4, 0.5] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new InferenceClient({
      embedUrl: 'http://llama-embed:8791',
      rerankUrl: 'http://llama-rerank:8792',
      fetchFn: mockFetch,
    });

    const vec = await client.embedQuery('how do we deploy?');
    expect(vec).toEqual([0.4, 0.5]);
    expect(calls[0]).toEqual({
      url: 'http://llama-embed:8791/v1/embeddings',
      body: {
        input:
          'Instruct: Given a search query, retrieve relevant stored agent memories\nQuery: how do we deploy?',
      },
    });
  });

  it('rerank posts to /v1/rerank and returns sorted topN hits', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(
        JSON.stringify({
          results: [
            { index: 0, relevance_score: 0.15 },
            { index: 2, relevance_score: 0.92 },
            { index: 1, relevance_score: 0.61 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new InferenceClient({
      embedUrl: 'http://llama-embed:8791',
      rerankUrl: 'http://llama-rerank:8792',
      fetchFn: mockFetch,
    });

    const hits = await client.rerank('query text', ['doc0', 'doc1', 'doc2'], 2);
    expect(calls[0]).toEqual({
      url: 'http://llama-rerank:8792/v1/rerank',
      body: {
        query: 'query text',
        documents: ['doc0', 'doc1', 'doc2'],
        top_n: 2,
      },
    });
    expect(hits).toEqual([
      { index: 2, relevance_score: 0.92 },
      { index: 1, relevance_score: 0.61 },
    ]);
  });

  it('rerank short-circuits empty doc lists', async () => {
    let called = false;
    const client = new InferenceClient({
      embedUrl: 'http://llama-embed:8791',
      rerankUrl: 'http://llama-rerank:8792',
      fetchFn: (async () => {
        called = true;
        throw new Error('should not call fetch');
      }) as typeof fetch,
    });

    const hits = await client.rerank('q', [], 5);
    expect(hits).toEqual([]);
    expect(called).toBe(false);
  });
});
