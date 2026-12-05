import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time secret check using fixed-length SHA-256 digests so lengths never leak.
 */
export function verifySecret(provided: string | undefined | null, expected: string): boolean {
  if (!expected || !provided) {
    return false;
  }
  const expectedDigest = sha256Digest(expected);
  const providedDigest = sha256Digest(provided);
  return timingSafeEqual(expectedDigest, providedDigest);
}

/**
 * Extract X-Internal-Secret header case-insensitively and verify in constant time.
 */
export function verifyInternalHeader(
  headers: IncomingHttpHeaders,
  expectedSecret: string,
): boolean {
  const raw = headers['x-internal-secret'];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  return verifySecret(provided, expectedSecret);
}
