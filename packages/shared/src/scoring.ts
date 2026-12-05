import type { MemoryType } from './schemas.js';

const MS_PER_DAY = 86_400_000;
const DEFAULT_RRF_K = 60;
const MAX_FTS5_TERMS = 32;

const FTS5_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

/**
 * Half-life in days per memory category for exponential recency decay.
 * Episodic decays fastest; procedural, fact, and preference decay slowest.
 */
export const MEMORY_HALF_LIFE_DAYS: Readonly<Record<MemoryType, number>> = {
  episodic: 14,
  decision: 60,
  fact: 180,
  preference: 180,
  procedural: 365,
};

/**
 * Normalizes raw memory text for canonical exact-match hashing and deduplication.
 * Applies Unicode NFKC normalization, collapses whitespace runs to single spaces,
 * trims edges, and lowercases.
 */
export function normalizeContent(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Computes lowercase hex-encoded SHA-256 digest using Web Crypto (`crypto.subtle.digest`),
 * portable across Cloudflare Workers and Node 20+.
 */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Combines multiple ranked ID lists via weighted Reciprocal Rank Fusion (RRF).
 * Duplicate IDs within a single ranked list are counted once at their highest rank.
 * Returns a Map sorted by descending fused score.
 */
export function rrfFuse(
  rankedLists: Array<{ ids: string[]; weight?: number }>,
  k: number = DEFAULT_RRF_K,
): Map<string, number> {
  if (!Number.isFinite(k) || k <= 0) {
    throw new RangeError(`RRF k must be a positive finite number, received ${k}`);
  }

  const scores = new Map<string, number>();

  for (const list of rankedLists) {
    const weight = list.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(
        `RRF list weight must be a non-negative finite number, received ${weight}`,
      );
    }
    if (weight === 0 || list.ids.length === 0) {
      continue;
    }

    const seenInList = new Set<string>();
    for (let i = 0; i < list.ids.length; i++) {
      const id = list.ids[i]!;
      if (seenInList.has(id)) {
        continue;
      }
      seenInList.add(id);
      const rank = i + 1;
      const contribution = weight / (k + rank);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
    }
  }

  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  return new Map(sorted);
}

/**
 * Computes a bounded positive salience multiplier blending memory importance
 * and type-aware exponential recency decay.
 *
 * Uses `max(updated_at, last_accessed_at ?? updated_at)` as the reference activity time
 * (all timestamps in Unix epoch milliseconds). At age 0 and importance 0.5, returns 1.0.
 */
export function computeSalienceMultiplier(params: {
  importance: number;
  memory_type: MemoryType;
  updated_at: number;
  last_accessed_at: number | null;
  now?: number;
}): number {
  const now = params.now ?? Date.now();
  const clampedImportance = Math.min(
    1,
    Math.max(0, Number.isFinite(params.importance) ? params.importance : 0.5),
  );
  const refTime =
    params.last_accessed_at !== null
      ? Math.max(params.updated_at, params.last_accessed_at)
      : params.updated_at;
  const ageDays = Math.max(0, (now - refTime) / MS_PER_DAY);
  const halfLifeDays = MEMORY_HALF_LIFE_DAYS[params.memory_type];

  const recencyFactor = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
  const importanceComponent = 0.7 + 0.6 * clampedImportance;
  const recencyComponent = 0.4 + 0.6 * recencyFactor;

  return importanceComponent * recencyComponent;
}

/**
 * Extracts clean alphanumeric/underscore terms from a raw search query,
 * stripping FTS5 syntax punctuation and uppercase boolean/proximity operators
 * (`AND`, `OR`, `NOT`, `NEAR`) so SQLite FTS5 MATCH never raises syntax errors.
 */
export function sanitizeFts5Query(raw: string): string[] {
  const matches = raw.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu);
  if (!matches) {
    return [];
  }

  const terms: string[] = [];
  const seen = new Set<string>();

  for (const token of matches) {
    if (FTS5_OPERATORS.has(token)) {
      continue;
    }
    if (/^_+$/.test(token)) {
      continue;
    }

    const dedupeKey = token.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    terms.push(token);

    if (terms.length >= MAX_FTS5_TERMS) {
      break;
    }
  }

  return terms;
}

/**
 * Builds tiered SQLite FTS5 MATCH query strings from raw user input:
 * - `strictAnd`: double-quoted terms joined with `AND` for high-precision matching.
 * - `relaxedOrPrefix`: double-quoted prefix terms (`"term"*` for length >= 2) joined
 *   with `OR` for broad fallback matching.
 * Returns `{ strictAnd: null, relaxedOrPrefix: null }` if no searchable terms remain.
 */
export function buildTieredFts5Queries(raw: string): {
  strictAnd: string | null;
  relaxedOrPrefix: string | null;
} {
  const terms = sanitizeFts5Query(raw);
  if (terms.length === 0) {
    return { strictAnd: null, relaxedOrPrefix: null };
  }

  const quotedExact = terms.map((term) => `"${term}"`);
  const quotedPrefix = terms.map((term) =>
    term.length >= 2 ? `"${term}"*` : `"${term}"`,
  );

  return {
    strictAnd: quotedExact.join(' AND '),
    relaxedOrPrefix: quotedPrefix.join(' OR '),
  };
}
