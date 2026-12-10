/**
 * Timing-safe secret comparison for shared-secret auth gates.
 *
 * Both values are SHA-256 hashed first (equalizing length), then the
 * digests are XOR-folded without early exit. Empty/unset secrets never
 * match — callers decide separately whether an unset secret is
 * fail-open (local dev) or fail-closed (production).
 */
export async function secretsEqual(
  provided: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const bytesA = new Uint8Array(a);
  const bytesB = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}
