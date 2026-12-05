const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_DECODE = new Map<string, bigint>(
  [...CROCKFORD_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]),
);

const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Bijectively map a 26-char Crockford Base32 ULID (128-bit) to a lowercase UUID string.
 */
export function ulidToUuid(ulid: string): string {
  const normalized = ulid.trim().toUpperCase();
  if (!ULID_REGEX.test(normalized)) {
    throw new Error(`Invalid ULID: ${ulid}`);
  }

  let value = 0n;
  for (let i = 0; i < 26; i++) {
    const digit = CROCKFORD_DECODE.get(normalized[i]!);
    if (digit === undefined) {
      throw new Error(`Invalid Crockford character in ULID: ${ulid}`);
    }
    value = (value << 5n) | digit;
  }

  const hex = value.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Bijectively map a UUID string (128-bit) back to its canonical uppercase 26-char ULID.
 */
export function uuidToUlid(uuid: string): string {
  const normalized = uuid.trim().toLowerCase();
  if (!UUID_REGEX.test(normalized)) {
    throw new Error(`Invalid UUID: ${uuid}`);
  }

  const hex = normalized.replace(/-/g, '');
  let value = BigInt(`0x${hex}`);
  const chars = new Array<string>(26);

  for (let i = 25; i >= 0; i--) {
    const digit = Number(value & 31n);
    chars[i] = CROCKFORD_ALPHABET[digit]!;
    value >>= 5n;
  }

  return chars.join('');
}

export function isValidUlid(value: string): boolean {
  return ULID_REGEX.test(value.trim());
}
