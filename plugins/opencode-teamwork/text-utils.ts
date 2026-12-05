// text-utils.ts — shared control-character sanitisation for artifact fields
//
// One implementation for the run/peer/worktree/cost writers (and their
// callers), so a persisted field cannot drift between tools.
// Erasable TypeScript only: zero runtime dependencies and compatible with
// Node `--experimental-strip-types`.
//
// `clean` is the single-line form: every C0/C1 control character and Unicode
// line/paragraph separator becomes a space, then the result is capped.
//
// It accepts only primitives: objects, arrays, symbols and functions become
// "" instead of being stringified, so a hostile `toString` cannot inject text.

function asStr(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

export function clean(value: unknown, max = 64): string {
  return asStr(value)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
    .slice(0, max)
}
