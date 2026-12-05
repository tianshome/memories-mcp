const textEncoder = new TextEncoder();

export const STOPWORDS = new Set<string>([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and',
  'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below',
  'between', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing',
  'down', 'during', 'each', 'few', 'for', 'from', 'further', 'had', 'has',
  'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just',
  'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of', 'off',
  'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out',
  'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that',
  'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these',
  'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up',
  'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who',
  'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours', 'yourself',
  'yourselves',
]);

export interface SparseVectorData {
  indices: number[];
  values: number[];
}

/**
 * Compute unsigned 32-bit FNV-1a hash of a UTF-8 string.
 */
export function fnv1a32(token: string): number {
  const bytes = textEncoder.encode(token);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Tokenize text deterministically into sorted FNV-1a 32-bit sparse indices and term frequencies.
 */
export function computeSparseTerms(text: string): SparseVectorData {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!matches || matches.length === 0) {
    return { indices: [], values: [] };
  }

  const tfByTokenId = new Map<number, number>();
  for (const token of matches) {
    if (!token || STOPWORDS.has(token)) {
      continue;
    }
    const tokenId = fnv1a32(token);
    tfByTokenId.set(tokenId, (tfByTokenId.get(tokenId) ?? 0) + 1);
  }

  if (tfByTokenId.size === 0) {
    return { indices: [], values: [] };
  }

  const sortedEntries = [...tfByTokenId.entries()].sort((a, b) => a[0] - b[0]);
  const indices: number[] = [];
  const values: number[] = [];
  for (const [idx, count] of sortedEntries) {
    indices.push(idx);
    values.push(count);
  }

  return { indices, values };
}
