const textEncoder = new TextEncoder();

interface SubtleCryptoWithTimingSafe extends SubtleCrypto {
  timingSafeEqual(a: BufferSource, b: BufferSource): boolean;
}

/**
 * Constant-time string comparison by comparing fixed-length SHA-256 UTF-8 digests.
 */
export async function constantTimeEqual(
  provided: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!provided || !expected) {
    return false;
  }

  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(provided)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(expected)),
  ]);

  const subtle = crypto.subtle as SubtleCryptoWithTimingSafe;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedDigest, expectedDigest);
  }

  // Fallback constant-time comparison over equal-length 32-byte digests.
  const a = new Uint8Array(providedDigest);
  const b = new Uint8Array(expectedDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Verify `Authorization: Bearer <token>` against `expectedApiKey`.
 */
export async function verifyBearerAuth(
  request: Request,
  expectedApiKey: string | undefined,
): Promise<boolean> {
  const header = request.headers.get("authorization");
  if (!header) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return false;
  }
  return constantTimeEqual(match[1].trim(), expectedApiKey);
}

/**
 * Verify `X-Internal-Secret: <secret>` against `expectedSecret`.
 */
export async function verifyInternalAuth(
  request: Request,
  expectedSecret: string | undefined,
): Promise<boolean> {
  const header = request.headers.get("x-internal-secret");
  if (!header) {
    return false;
  }
  return constantTimeEqual(header.trim(), expectedSecret);
}
