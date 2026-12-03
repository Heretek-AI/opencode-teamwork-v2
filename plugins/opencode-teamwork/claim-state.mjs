// plugins/opencode-teamwork/claim-state.mjs — shared claim-state predicate
//
// A leaf module (Node built-ins only) used by the plugin (`tools.ts`) and by
// the CLI readers (`lib/runs.mjs`). One predicate decides whether a claim is
// live, expired (inside the grace window), stale, needs-inspection or
// cross-host, so `prune` and `worktree cleanup` can never disagree about
// whether a run is still in use.
//
// Fail-closed rules (ADR 0009/0013):
//   * a claim with no recorded `host` is cross-host, not local;
//   * a flagged (`needsInspection`) claim is needs-inspection even while its
//     lease is live — it is never silently renewed or resumed;
//   * cross-host wins over every other state (never auto-reclaimed).

const CLAIM_GRACE_MS = 5 * 60 * 1000

/** Normalize the options bag: timestamps, host identity, and test flags. */
function claimOptions(options) {
  return {
    now: Number.isFinite(options?.now) ? options.now : Date.now(),
    selfHost: options?.selfHost,
    graceMs: Number.isFinite(options?.graceMs) ? options.graceMs : CLAIM_GRACE_MS,
    flagged: options?.flagged === true,
    legacyHostless: options?.legacyHostless === true,
  }
}

/** Normalize the claim body: lease timing, heartbeat age, and host shape. */
function parseClaimFields(claim, now) {
  const until = Date.parse(claim.leaseUntil)
  const hb = claim.heartbeatAt ? Date.parse(claim.heartbeatAt) : Number.NaN
  return {
    remainingMs: Number.isFinite(until) ? until - now : 0,
    until,
    heartbeatAgeMs: Number.isFinite(hb) ? Math.max(0, now - hb) : undefined,
    host: typeof claim.host === "string" ? claim.host.trim() : "",
    flagged: claim.needsInspection === true,
  }
}

/**
 * Fail-closed host check (ADR 0009/0013): a missing host cannot be proven
 * local. A claim-protocol-1 run predates the host field entirely, so its
 * shape is explicitly local-compatible; for protocol 2 a missing host is
 * cross-host (fail closed).
 */
function isCrossHostClaim(host, selfHost, legacyHostless) {
  if (legacyHostless) return false
  return host === "" || host !== selfHost
}

/**
 * Pure state decision over normalised claim inputs. Cross-host wins over
 * every other state (never auto-reclaimed); a flagged claim stays
 * needs-inspection even while its lease is live.
 */
function decideClaimState({ crossHost, flagged, remainingMs, until, now, graceMs }) {
  if (crossHost) return "cross-host"
  if (flagged) return "needs-inspection"
  if (remainingMs > 0) return "live"
  if (Number.isFinite(until) && now < until + graceMs) return "expired"
  return "stale"
}

/** States that mean a task is still in use (or cannot be trusted as idle). */
export const BLOCKING_CLAIM_STATES = new Set(["live", "expired", "needs-inspection", "cross-host"])

/**
 * Derive the state of a normalised claim.
 *
 * @param {any} claim
 * @param {{ now?: number, selfHost: string, graceMs?: number, flagged?: boolean }} options
 */
export function deriveClaimStateFromClaim(claim, options) {
  if (!claim || typeof claim !== "object") {
    return { state: "none", remainingMs: 0, crossHost: false, needsInspection: false }
  }
  const opts = claimOptions(options)
  const timing = parseClaimFields(claim, opts.now)
  const legacyHostless = opts.legacyHostless && timing.host === ""
  const crossHost = isCrossHostClaim(timing.host, opts.selfHost, legacyHostless)
  const flagged = opts.flagged || timing.flagged
  const state = decideClaimState({ crossHost, flagged, remainingMs: timing.remainingMs, until: timing.until, now: opts.now, graceMs: opts.graceMs })
  return { state, remainingMs: timing.remainingMs, ...(timing.heartbeatAgeMs !== undefined ? { heartbeatAgeMs: timing.heartbeatAgeMs } : {}), crossHost, needsInspection: state === "needs-inspection" }
}
