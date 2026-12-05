// Shared helpers for `scripts/test-*.mjs` (unit suite, plain Node ESM).

/** String comparator for `Array.prototype.sort`: -1 / 0 / 1. */
export function compareStrings(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
