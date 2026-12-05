import { describe, expect, it } from 'vitest';
import { computeSparseTerms, fnv1a32 } from '../src/sparse.js';
import { isValidUlid, ulidToUuid, uuidToUlid } from '../src/ulid-uuid.js';

describe('ULID <-> UUID bijection', () => {
  it('round-trips representative and extreme ULIDs', () => {
    const samples = [
      '00000000000000000000000000',
      '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      '01JFXK9P2Q8W7E6R5T4Y3V2H10',
      '7ZZZZZZZZZZZZZZZZZZZZZZZZZ',
      '3ABCDEFGHJKMNPQRSTVWXYZ012',
    ];

    for (const ulid of samples) {
      expect(isValidUlid(ulid)).toBe(true);
      const uuid = ulidToUuid(ulid);
      expect(uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      expect(uuidToUlid(uuid)).toBe(ulid.toUpperCase());
    }
  });

  it('round-trips arbitrary 128-bit UUIDs back to the exact UUID', () => {
    const uuids = [
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '018f4b2c-9a10-7def-8123-456789abcdef',
      'deadbeef-cafe-babe-1234-567890abcdef',
    ];

    for (const uuid of uuids) {
      const ulid = uuidToUlid(uuid);
      expect(isValidUlid(ulid)).toBe(true);
      expect(ulidToUuid(ulid)).toBe(uuid);
    }
  });

  it('maps distinct ULIDs to distinct UUIDs without collisions', () => {
    const ulids = [
      '01J00000000000000000000000',
      '01J00000000000000000000001',
      '01J00000000000000000000002',
      '01J00000000000000000000010',
      '01J00000000000000000000100',
    ];
    const uuids = new Set(ulids.map((u) => ulidToUuid(u)));
    expect(uuids.size).toBe(ulids.length);
  });

  it('normalizes lowercase ULIDs and uppercase UUIDs', () => {
    const lower = '01arz3ndektsv4rrffq69g5fav';
    const uuid = ulidToUuid(lower);
    expect(uuidToUlid(uuid.toUpperCase())).toBe(lower.toUpperCase());
  });

  it('rejects invalid ULIDs and UUIDs', () => {
    expect(() => ulidToUuid('8ZZZZZZZZZZZZZZZZZZZZZZZZZ')).toThrow(); // >128 bit overflow
    expect(() => ulidToUuid('01ARZ3NDEKTSV4RRFFQ69G5FAI')).toThrow(); // I not in Crockford
    expect(() => ulidToUuid('short')).toThrow();
    expect(() => uuidToUlid('not-a-uuid')).toThrow();
  });
});

describe('Sparse BM25 tokenizer', () => {
  it('computes deterministic FNV-1a 32-bit unsigned token IDs', () => {
    // Known FNV-1a 32-bit reference test vectors
    expect(fnv1a32('')).toBe(0x811c9dc5);
    expect(fnv1a32('a')).toBe(0xe40c292c);
    expect(fnv1a32('foobar')).toBe(0xbf9cf968);
  });

  it('lowercases, removes stopwords, counts term frequencies, and sorts indices', () => {
    const sparse = computeSparseTerms(
      'The Qdrant vector database and the Qdrant sparse index work in RAM!',
    );

    const expectedTerms = new Map<string, number>([
      ['qdrant', 2],
      ['vector', 1],
      ['database', 1],
      ['sparse', 1],
      ['index', 1],
      ['work', 1],
      ['ram', 1],
    ]);

    const expectedPairs = [...expectedTerms.entries()]
      .map(([term, tf]) => [fnv1a32(term), tf] as const)
      .sort((a, b) => a[0] - b[0]);

    expect(sparse.indices).toEqual(expectedPairs.map(([id]) => id));
    expect(sparse.values).toEqual(expectedPairs.map(([, tf]) => tf));
    // Stopwords 'the', 'and', 'in' must not appear
    expect(sparse.indices).not.toContain(fnv1a32('the'));
    expect(sparse.indices).not.toContain(fnv1a32('and'));
    expect(sparse.indices).not.toContain(fnv1a32('in'));
  });

  it('returns empty sparse vector for empty or stopword-only input', () => {
    expect(computeSparseTerms('')).toEqual({ indices: [], values: [] });
    expect(computeSparseTerms('the and or of in on at')).toEqual({
      indices: [],
      values: [],
    });
  });

  it('handles underscores and digits cleanly', () => {
    const sparse = computeSparseTerms('memory_store sync_seq 42 memory_store');
    const memStoreIdx = fnv1a32('memory_store');
    const pos = sparse.indices.indexOf(memStoreIdx);
    expect(pos).toBeGreaterThanOrEqual(0);
    expect(sparse.values[pos]).toBe(2);
    expect(sparse.indices).toContain(fnv1a32('42'));
  });
});
