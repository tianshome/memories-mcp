import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  HomelabHealthResponseSchema,
  InternalEnrichRequestSchema,
  InternalIngestRequestSchema,
  InternalSearchRequestSchema,
  InternalSearchResponseSchema,
  InternalSyncResponseSchema,
  MemoryForgetInputSchema,
  MemoryGetInputSchema,
  MemoryLinkInputSchema,
  MemoryLinkSchema,
  MemoryListInputSchema,
  MemoryRecallInputSchema,
  MemoryRecordSchema,
  MemoryStoreInputSchema,
  MemorySyncEventSchema,
  MemoryUpdateInputSchema,
  RecallResponseMetaSchema,
  buildTieredFts5Queries,
  computeSalienceMultiplier,
  normalizeContent,
  rrfFuse,
  sanitizeFts5Query,
  sha256Hex,
} from '../src/index.js';

describe('normalizeContent', () => {
  it('trims, collapses whitespace, applies NFKC, and lowercases', () => {
    expect(normalizeContent('  Hello   World\n\tTest  ')).toBe('hello world test');
    expect(normalizeContent('ＦullＷidth\u00A0Space   Café')).toBe(
      'fullwidth space café',
    );
    expect(normalizeContent('   \n\t  ')).toBe('');
  });

  it('is idempotent', () => {
    const sample = '  Multiple\r\nLines\t\tAND  MixedCase  ';
    const once = normalizeContent(sample);
    expect(normalizeContent(once)).toBe(once);
  });
});

describe('sha256Hex', () => {
  it('computes standard lowercase 64-char SHA-256 hex digests via Web Crypto', async () => {
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await sha256Hex(normalizeContent('  Alpha   Beta '))).toBe(
      await sha256Hex('alpha beta'),
    );
    const unicode = 'Cryogenic superconductivity: α-β γ 🚀';
    const expected = createHash('sha256').update(unicode, 'utf8').digest('hex');
    expect(await sha256Hex(unicode)).toBe(expected);
  });
});

describe('rrfFuse', () => {
  it('fuses multiple ranked lists with default k=60 and sorts descending', () => {
    const fused = rrfFuse([
      { ids: ['a', 'b', 'c'] },
      { ids: ['b', 'd', 'a'] },
    ]);

    const expectedA = 1 / 61 + 1 / 63;
    const expectedB = 1 / 62 + 1 / 61;
    const expectedC = 1 / 63;
    const expectedD = 1 / 62;

    expect(fused.get('b')).toBeCloseTo(expectedB, 12);
    expect(fused.get('a')).toBeCloseTo(expectedA, 12);
    expect(fused.get('d')).toBeCloseTo(expectedD, 12);
    expect(fused.get('c')).toBeCloseTo(expectedC, 12);
    expect([...fused.keys()]).toEqual(['b', 'a', 'd', 'c']);
  });

  it('supports list weights, deduplicates within a list, and skips weight=0', () => {
    const fused = rrfFuse(
      [
        { ids: ['x', 'x', 'y'], weight: 2 },
        { ids: ['z'], weight: 0 },
      ],
      10,
    );

    expect(fused.get('x')).toBeCloseTo(2 / 11, 12);
    expect(fused.get('y')).toBeCloseTo(2 / 13, 12);
    expect(fused.has('z')).toBe(false);
  });

  it('handles empty inputs and rejects invalid parameters', () => {
    expect(rrfFuse([]).size).toBe(0);
    expect(rrfFuse([{ ids: [] }]).size).toBe(0);
    expect(() => rrfFuse([{ ids: ['a'] }], 0)).toThrow(RangeError);
    expect(() => rrfFuse([{ ids: ['a'], weight: -1 }])).toThrow(RangeError);
  });
});

describe('computeSalienceMultiplier', () => {
  const DAY_MS = 86_400_000;
  const now = 1_765_000_000_000;

  it('returns 1.0 for fresh memory at default importance 0.5', () => {
    const score = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'fact',
      updated_at: now,
      last_accessed_at: null,
      now,
    });
    expect(score).toBeCloseTo(1.0, 12);
  });

  it('increases monotonically with importance', () => {
    const low = computeSalienceMultiplier({
      importance: 0.1,
      memory_type: 'fact',
      updated_at: now,
      last_accessed_at: null,
      now,
    });
    const high = computeSalienceMultiplier({
      importance: 0.9,
      memory_type: 'fact',
      updated_at: now,
      last_accessed_at: null,
      now,
    });
    expect(high).toBeGreaterThan(low);
  });

  it('decays episodic fastest, decision intermediate, and fact/preference/procedural slowest', () => {
    const age30d = now - 30 * DAY_MS;

    const episodic = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'episodic',
      updated_at: age30d,
      last_accessed_at: null,
      now,
    });
    const decision = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'decision',
      updated_at: age30d,
      last_accessed_at: null,
      now,
    });
    const fact = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'fact',
      updated_at: age30d,
      last_accessed_at: null,
      now,
    });
    const preference = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'preference',
      updated_at: age30d,
      last_accessed_at: null,
      now,
    });
    const procedural = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'procedural',
      updated_at: age30d,
      last_accessed_at: null,
      now,
    });

    expect(episodic).toBeLessThan(decision);
    expect(decision).toBeLessThan(fact);
    expect(preference).toBeCloseTo(fact, 12);
    expect(fact).toBeLessThanOrEqual(procedural);
    expect(episodic).toBeGreaterThan(0);
  });

  it('uses last_accessed_at when more recent than updated_at', () => {
    const oldUpdate = now - 60 * DAY_MS;
    const recentAccess = now - 1 * DAY_MS;

    const unaccessed = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'episodic',
      updated_at: oldUpdate,
      last_accessed_at: null,
      now,
    });
    const accessed = computeSalienceMultiplier({
      importance: 0.5,
      memory_type: 'episodic',
      updated_at: oldUpdate,
      last_accessed_at: recentAccess,
      now,
    });

    expect(accessed).toBeGreaterThan(unaccessed);
  });

  it('clamps out-of-range importance and handles future timestamps gracefully', () => {
    const clampedHigh = computeSalienceMultiplier({
      importance: 5,
      memory_type: 'fact',
      updated_at: now + 10_000,
      last_accessed_at: null,
      now,
    });
    const exactMax = computeSalienceMultiplier({
      importance: 1,
      memory_type: 'fact',
      updated_at: now,
      last_accessed_at: null,
      now,
    });
    expect(clampedHigh).toBeCloseTo(exactMax, 12);
    expect(clampedHigh).toBeCloseTo(1.3, 12);
  });
});

describe('sanitizeFts5Query & buildTieredFts5Queries', () => {
  it('extracts clean alphanumeric/underscore terms and preserves normal words', () => {
    expect(sanitizeFts5Query('memory_store cache_ttl v2')).toEqual([
      'memory_store',
      'cache_ttl',
      'v2',
    ]);
    expect(sanitizeFts5Query('near field communication')).toEqual([
      'near',
      'field',
      'communication',
    ]);
  });

  it('strips adversarial quotes, colons, hyphens, wildcards, and FTS5 boolean keywords', () => {
    expect(
      sanitizeFts5Query(
        'title:"ferromagnetic" AND zero-resistance NOT (content:bogus* OR NEAR/3 ^boost)',
      ),
    ).toEqual([
      'title',
      'ferromagnetic',
      'zero',
      'resistance',
      'content',
      'bogus',
      '3',
      'boost',
    ]);

    expect(sanitizeFts5Query('AND OR NOT NEAR """ ::: --- *** () [] {}')).toEqual(
      [],
    );
    expect(sanitizeFts5Query('___ __ _')).toEqual([]);
  });

  it('deduplicates repeated terms case-insensitively while preserving order', () => {
    expect(sanitizeFts5Query('Cache cache CACHE invalidation')).toEqual([
      'Cache',
      'invalidation',
    ]);
  });

  it('builds safe strictAnd and relaxedOrPrefix queries', () => {
    expect(
      buildTieredFts5Queries('title:cryogenic-cavity "AND" NOT OR NEAR'),
    ).toEqual({
      strictAnd: '"title" AND "cryogenic" AND "cavity"',
      relaxedOrPrefix: '"title"* OR "cryogenic"* OR "cavity"*',
    });

    expect(buildTieredFts5Queries('x')).toEqual({
      strictAnd: '"x"',
      relaxedOrPrefix: '"x"',
    });

    expect(buildTieredFts5Queries('AND OR NOT NEAR !@#$%')).toEqual({
      strictAnd: null,
      relaxedOrPrefix: null,
    });

    expect(
      buildTieredFts5Queries('"; DROP TABLE memories; -- “smart” a:b:c'),
    ).toEqual({
      strictAnd: '"DROP" AND "TABLE" AND "memories" AND "smart" AND "a" AND "b" AND "c"',
      relaxedOrPrefix:
        '"DROP"* OR "TABLE"* OR "memories"* OR "smart"* OR "a" OR "b" OR "c"',
    });

    const tooManyTerms = Array.from({ length: 50 }, (_, i) => `term_${i}`).join(' ');
    expect(sanitizeFts5Query(tooManyTerms)).toHaveLength(32);
  });
});

describe('Zod v4 schemas', () => {
  it('validates canonical records, links, sync events, tool inputs, and internal DTOs', () => {
    const now = 1_765_000_000_000;
    const record = MemoryRecordSchema.parse({
      id: '01JEXAMP1E0000000000000001',
      tenant_id: 'default',
      scope: 'global',
      memory_type: 'fact',
      title: 'Cryogenic cavity test',
      content: 'Ferromagnetic superconductors in cryogenic cavities.',
      content_hash: 'abc123',
      tags: ['physics'],
      keywords: ['superconductor'],
      metadata: { source: 'test' },
      importance: 0.8,
      confidence: 0.95,
      status: 'active',
      superseded_by: null,
      access_count: 0,
      last_accessed_at: null,
      created_at: now,
      updated_at: now,
      expires_at: null,
      sync_seq: 1,
    });
    expect(record.enriched_terms).toBe('');

    const link = MemoryLinkSchema.parse({
      tenant_id: 'default',
      src_id: record.id,
      dst_id: '01JEXAMP1E0000000000000002',
      relation: 'relates_to',
      weight: 0.9,
      created_at: now,
    });
    expect(link.relation).toBe('relates_to');

    const syncEvent = MemorySyncEventSchema.parse({
      seq: 1,
      op: 'upsert',
      memory_id: record.id,
      tenant_id: 'default',
      memory: record,
      created_at: now,
    });
    expect(syncEvent.op).toBe('upsert');

    expect(MemoryStoreInputSchema.parse({ content: 'Remember this' })).toMatchObject({
      scope: 'global',
      memory_type: 'fact',
      importance: 0.5,
    });
    expect(MemoryRecallInputSchema.parse({ query: 'test' }).limit).toBe(10);
    expect(MemoryGetInputSchema.parse({ id: record.id }).include_links).toBe(true);
    expect(MemoryListInputSchema.parse({}).status).toBe('active');
    expect(
      MemoryUpdateInputSchema.parse({ id: record.id, mode: 'supersede' }).mode,
    ).toBe('supersede');
    expect(MemoryForgetInputSchema.parse({ id: record.id }).hard).toBe(false);
    expect(
      MemoryLinkInputSchema.parse({
        src_id: record.id,
        dst_id: '01JEXAMP1E0000000000000002',
        relation: 'supersedes',
      }).weight,
    ).toBe(1);

    expect(
      RecallResponseMetaSchema.parse({
        backend: 'homelab_hybrid',
        degraded: false,
        indexed_up_to_seq: 1,
      }).backend,
    ).toBe('homelab_hybrid');

    expect(
      HomelabHealthResponseSchema.parse({
        ok: true,
        qdrant: true,
        embedder: true,
        reranker: true,
        last_seq: 1,
        model_embed: 'Qwen3-Embedding-0.6B',
        model_rerank: 'bge-reranker-v2-m3',
        vector_dim: 1024,
      }).ok,
    ).toBe(true);

    expect(
      InternalIngestRequestSchema.parse({ events: [syncEvent] }).events,
    ).toHaveLength(1);
    expect(
      InternalSearchRequestSchema.parse({ tenant_id: 'default', query: 'physics' })
        .rerank,
    ).toBe(true);
    expect(
      InternalSearchResponseSchema.parse({
        hits: [{ id: record.id, score: 0.91, rerank_score: 0.91 }],
        indexed_up_to_seq: 1,
        mode: 'hybrid_rerank',
      }).mode,
    ).toBe('hybrid_rerank');
    expect(
      InternalSyncResponseSchema.parse({
        events: [syncEvent],
        latest_seq: 1,
        has_more: false,
      }).has_more,
    ).toBe(false);
    expect(
      InternalEnrichRequestSchema.parse({
        memory_id: record.id,
        tenant_id: 'default',
        enriched_terms: 'cryogenics zero resistance',
      }).memory_id,
    ).toBe(record.id);

    const storeJsonSchema = z.toJSONSchema(MemoryStoreInputSchema, {
      io: 'input',
    });
    expect(storeJsonSchema.required).toEqual(['content']);
    const recallJsonSchema = z.toJSONSchema(MemoryRecallInputSchema, {
      io: 'input',
    });
    expect(recallJsonSchema.required).toEqual(['query']);
    const linkJsonSchema = z.toJSONSchema(MemoryLinkInputSchema, {
      io: 'input',
    });
    expect(linkJsonSchema.required).toEqual(['src_id', 'dst_id', 'relation']);
  });
});
