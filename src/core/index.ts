/**
 * Core domain primitives for the greenfield rebuild (GROUND_TRUTH §11).
 * M2 scaffold: pure helpers only — no store, no lifecycle yet (M3/M4).
 */
export const VERSION = "0.1.0";

/** Run/thread ids per GROUND_TRUTH §8: `^[a-z0-9-]{1,40}$`. */
export function isValidRunId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id);
}
