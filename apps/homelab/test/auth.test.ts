import { describe, expect, it } from 'vitest';
import { verifyInternalHeader, verifySecret } from '../src/auth.js';

describe('Internal secret verification', () => {
  it('accepts matching secret and rejects mismatches', () => {
    expect(verifySecret('super-secret-123', 'super-secret-123')).toBe(true);
    expect(verifySecret('super-secret-124', 'super-secret-123')).toBe(false);
    expect(verifySecret('short', 'super-secret-123')).toBe(false);
    expect(verifySecret('', 'super-secret-123')).toBe(false);
    expect(verifySecret('super-secret-123', '')).toBe(false);
    expect(verifySecret(undefined, 'super-secret-123')).toBe(false);
  });

  it('verifies x-internal-secret HTTP header', () => {
    expect(verifyInternalHeader({ 'x-internal-secret': 'abc' }, 'abc')).toBe(true);
    expect(verifyInternalHeader({ 'x-internal-secret': 'wrong' }, 'abc')).toBe(false);
    expect(verifyInternalHeader({}, 'abc')).toBe(false);
  });
});
