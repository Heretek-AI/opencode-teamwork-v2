// L0 unit tests for the 1.0.0 builder-only idle guard.
//
// Contract (R2): `subagent` dispatches (`execute.before` / `execute.after`)
// are tracked into the exported Map consumed by `teamwork_run status`, and the
// `experimental.idle` anti-pause guardrail (`MAX_IDLE_NUDGES = 2`) nudges ONLY
// the builder/tester allowlist (`IDLE_ELIGIBLE_ROLES`: `team/implementer`,
// `team/test-writer`, `team/optimizer-worker`, `team/proof-worker`) when
// `background.length === 0` inside an active 1.0.0 run (`ORIGINAL_REQUEST.md`
// or `.meta.json` present as a regular non-symlink file, `.meta.json` not
// marking `status: done/closed`). Read-only roles, interviewers,
// `team/sentinel`, route orchestrators, and `team/optimizer` are NEVER nudged.
// Only real tool progress (`teamwork_peer send`, edits, shell, ...) resets the
// nudge counter — never `subagent` bookkeeping or read-only/lifecycle queries.
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BUILDER_IDLE_ROLES,
  IDLE_ELIGIBLE_ROLES,
  MAX_IDLE_NUDGES,
  MAX_TOTAL_IDLE_NUDGES,
  fenceSession,
  fencedSessions,
  isActiveRunDir,
  isIdleEligibleRole,
  registerSubagentAndIdleHooks,
  trackedSubagents,
} from "../plugins/opencode-teamwork/subagent-hooks.ts"

async function runSequential(items, fn, index = 0) {
  if (index >= items.length) return
  await fn(items[index], index)
  return runSequential(items, fn, index + 1)
}

function createMockCtx(sessionAgents = {}) {
  const toolHooks = { "execute.before": [], "execute.after": [] }
  const sessionHooks = { "experimental.idle": [] }
  const syntheticCalls = []
  const interruptCalls = []

  const ctx = {
    tool: {
      hook(name, fn) {
        if (!toolHooks[name]) toolHooks[name] = []
        toolHooks[name].push(fn)
      },
    },
    session: {
      hook(name, fn) {
        if (!sessionHooks[name]) sessionHooks[name] = []
        sessionHooks[name].push(fn)
      },
      async get(arg) {
        const id = typeof arg === "string" ? arg : arg?.sessionID
        return { id, agent: sessionAgents[id] }
      },
      async synthetic(payload) {
        syntheticCalls.push(payload)
      },
      async interrupt(payload) {
        interruptCalls.push(payload)
      },
    },
  }

  return {
    ctx,
    syntheticCalls,
    interruptCalls,
    async emitToolBefore(event) {
      await Promise.all(toolHooks["execute.before"].map((fn) => fn(event)))
    },
    async emitToolAfter(event) {
      await Promise.all(toolHooks["execute.after"].map((fn) => fn(event)))
    },
    async emitIdle(event) {
      await Promise.all(sessionHooks["experimental.idle"].map((fn) => fn(event)))
    },
  }
}

const tmp = mkdtempSync(join(tmpdir(), "teamwork-subagent-hooks-"))
let passed = 0
let failed = 0

async function runCase(name, fn) {
  try {
    trackedSubagents.clear()
    await fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}: ${err?.stack || err}`)
  }
}

function makeRun(name, { request = true, meta = true, status } = {}) {
  const runPath = join(tmp, name)
  mkdirSync(runPath, { recursive: true })
  if (request) writeFileSync(join(runPath, "ORIGINAL_REQUEST.md"), "# request\n\nDo the thing.\n")
  if (meta) {
    const body = status ? { runId: name, status } : { runId: name }
    writeFileSync(join(runPath, ".meta.json"), JSON.stringify(body))
  }
  return runPath
}

async function dispatchChild(mock, { parentID, parentAgent, childID, role }) {
  await mock.emitToolBefore({
    tool: "subagent",
    id: `call-${childID}`,
    sessionID: parentID,
    agent: parentAgent,
    input: { agent: role, description: `Work (${role})`, prompt: "Do it" },
  })
  await mock.emitToolAfter({
    tool: "subagent",
    id: `call-${childID}`,
    sessionID: parentID,
    agent: parentAgent,
    status: "completed",
    input: { agent: role, description: `Work (${role})` },
    result: { metadata: { sessionID: childID, status: "running" } },
  })
}

try {
  console.log("test-subagent-hooks:")

  await runCase("the builder allowlist is exactly the four builder/tester roles", async () => {
    assert.deepEqual(
      [...IDLE_ELIGIBLE_ROLES].sort((a, b) => a.localeCompare(b)),
      ["team/implementer", "team/optimizer-worker", "team/proof-worker", "team/test-writer"].sort((a, b) => a.localeCompare(b)),
    )
    // BUILDER_IDLE_ROLES stays exported as a compatible alias.
    assert.deepEqual([...BUILDER_IDLE_ROLES], [...IDLE_ELIGIBLE_ROLES])
    for (const role of IDLE_ELIGIBLE_ROLES) assert.equal(isIdleEligibleRole(role), true)
    for (const role of [
      "team/sentinel",
      "team/reviewer",
      "team/spec-reviewer",
      "team/challenger",
      "team/interviewer",
      "team/dependency",
      "team/optimizer-analyst",
      "team/optimizer-critic",
      "team/optimizer-victory-auditor",
      "team/doc-reviewer",
      "team/proposer",
      "team/referee",
      "team/swe-orchestrator",
      "team/optimizer",
      "team/doc-orchestrator",
      "team/spec-miner",
      "team/worker",
      "team/verifier",
      "build",
      undefined,
      "",
    ]) {
      assert.equal(isIdleEligibleRole(role), false, `${role} must not be idle-eligible`)
    }
  })

  await runCase("isActiveRunDir follows the 1.0.0 store (no state.json)", async () => {
    const active = makeRun("run-active-check")
    assert.equal(isActiveRunDir(active), true)

    const requestOnly = makeRun("run-request-only", { request: true, meta: false })
    assert.equal(isActiveRunDir(requestOnly), true)

    const metaOnly = makeRun("run-meta-only", { request: false, meta: true })
    assert.equal(isActiveRunDir(metaOnly), true)

    const done = makeRun("run-done-check", { status: "done" })
    assert.equal(isActiveRunDir(done), false)

    const closed = makeRun("run-closed-check", { status: "closed" })
    assert.equal(isActiveRunDir(closed), false)

    const empty = join(tmp, "run-empty-check")
    mkdirSync(empty, { recursive: true })
    assert.equal(isActiveRunDir(empty), false)

    // A symlinked ORIGINAL_REQUEST.md is refused, not followed.
    const linkRun = join(tmp, "run-link-check")
    mkdirSync(linkRun, { recursive: true })
    symlinkSync(join(active, "ORIGINAL_REQUEST.md"), join(linkRun, "ORIGINAL_REQUEST.md"))
    assert.equal(isActiveRunDir(linkRun), false)

    // A dangling symlinked .meta.json is refused, not followed.
    const dangling = join(tmp, "run-dangling-check")
    mkdirSync(dangling, { recursive: true })
    symlinkSync(join(tmp, "does-not-exist.json"), join(dangling, ".meta.json"))
    assert.equal(isActiveRunDir(dangling), false)
  })

  await runCase("tracks a builder dispatch and nudges on premature idle up to MAX_IDLE_NUDGES", async () => {
    const runPath = makeRun("run-builder-1")
    const mock = createMockCtx({ "ses-sentinel": "team/sentinel", "ses-impl-1": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-1",
      role: "team/implementer",
    })

    assert.equal(map.has("ses-impl-1"), true)
    assert.equal(map.get("ses-impl-1").agent, "team/implementer")

    // Premature idle without a report-back -> nudge 1 and 2, then capped (stalled = true).
    await Array.from({ length: MAX_IDLE_NUDGES + 2 }).reduce(
      (prev) => prev.then(() => mock.emitIdle({ sessionID: "ses-impl-1", background: [] })),
      Promise.resolve(),
    )
    assert.equal(mock.syntheticCalls.length, MAX_IDLE_NUDGES)
    assert.equal(map.get("ses-impl-1").stalled, true)
  })

  await runCase("nudges every builder role (implementer, test-writer, optimizer-worker, proof-worker)", async () => {
    const runPath = makeRun("run-builders")
    const roles = ["team/implementer", "team/test-writer", "team/optimizer-worker", "team/proof-worker"]
    const sessionAgents = { "ses-root": "team/sentinel" }
    roles.forEach((role, idx) => {
      sessionAgents[`ses-builder-${idx}`] = role
    })
    const mock = createMockCtx(sessionAgents)
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await runSequential(roles, async (role, idx) => {
      await dispatchChild(mock, {
        parentID: "ses-root",
        parentAgent: "team/sentinel",
        childID: `ses-builder-${idx}`,
        role,
      })
      await mock.emitIdle({ sessionID: `ses-builder-${idx}`, background: [] })
    })

    assert.equal(mock.syntheticCalls.length, roles.length)
    for (const [idx, role] of roles.entries()) {
      assert.equal(mock.syntheticCalls[idx].sessionID, `ses-builder-${idx}`, `expected nudge for ${role}`)
    }
  })

  await runCase("never nudges read-only roles, interviewers, sentinel, orchestrators, or optimizer", async () => {
    const runPath = makeRun("run-exempt")
    const exempt = [
      "team/sentinel",
      "team/reviewer",
      "team/spec-reviewer",
      "team/challenger",
      "team/interviewer",
      "team/dependency",
      "team/optimizer-analyst",
      "team/optimizer-critic",
      "team/optimizer-victory-auditor",
      "team/doc-reviewer",
      "team/proposer",
      "team/referee",
      "team/swe-orchestrator",
      "team/optimizer",
      "team/doc-orchestrator",
      "team/spec-miner",
    ]
    const sessionAgents = { "ses-root": "team/sentinel" }
    exempt.forEach((role, idx) => {
      sessionAgents[`ses-exempt-${idx}`] = role
    })
    const mock = createMockCtx(sessionAgents)
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await runSequential(exempt, async (role, idx) => {
      await dispatchChild(mock, {
        parentID: "ses-root",
        parentAgent: "team/sentinel",
        childID: `ses-exempt-${idx}`,
        role,
      })
      await runSequential(Array.from({ length: MAX_IDLE_NUDGES + 2 }), async () => {
        await mock.emitIdle({ sessionID: `ses-exempt-${idx}`, background: [] })
      })
      assert.equal(map.get(`ses-exempt-${idx}`).stalled, false, `${role} must not be marked stalled`)
    })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("a stalled builder child does not cause a sentinel nudge", async () => {
    const runPath = makeRun("run-stalled-sentinel")
    const mock = createMockCtx({ "ses-sentinel": "team/sentinel", "ses-impl": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl",
      role: "team/implementer",
    })
    await runSequential(Array.from({ length: MAX_IDLE_NUDGES + 1 }), async () => {
      await mock.emitIdle({ sessionID: "ses-impl", background: [] })
    })
    assert.equal(map.get("ses-impl").stalled, true)

    // The coordinator going idle with a stalled child is never nudged itself.
    await mock.emitIdle({ sessionID: "ses-sentinel", background: [] })
    assert.equal(
      mock.syntheticCalls.filter((call) => call.sessionID === "ses-sentinel").length,
      0,
    )
  })

  await runCase("does not nudge when background work is still running", async () => {
    const runPath = makeRun("run-bg")
    const mock = createMockCtx({ "ses-impl-bg": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-bg",
      role: "team/implementer",
    })
    await mock.emitIdle({
      sessionID: "ses-impl-bg",
      background: [{ kind: "shell", sessionID: "ses-impl-bg", shellID: "sh-1", command: "npm test" }],
    })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("does not nudge after the child reports back (teamwork_peer send)", async () => {
    const runPath = makeRun("run-reported")
    const mock = createMockCtx({ "ses-impl-rep": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-rep",
      role: "team/implementer",
    })

    // A read-only peer query is NOT a report-back: the guard still nudges.
    await mock.emitToolAfter({
      tool: "teamwork_peer",
      id: "call-peer-read",
      sessionID: "ses-impl-rep",
      agent: "team/implementer",
      status: "completed",
      input: { action: "read" },
      result: { content: "messages" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // A peer send IS a report-back: it resets the counter, so the guard gets
    // a fresh MAX_IDLE_NUDGES budget before going stalled.
    await mock.emitToolAfter({
      tool: "teamwork_peer",
      id: "call-peer-send",
      sessionID: "ses-impl-rep",
      agent: "team/implementer",
      status: "completed",
      input: { action: "send", message: "slice done" },
      result: { content: "sent" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    assert.equal(mock.syntheticCalls.length, 1 + MAX_IDLE_NUDGES)
  })

  await runCase("subagent bookkeeping never resets the nudge counter", async () => {
    const runPath = makeRun("run-no-reset-subagent")
    const mock = createMockCtx({ "ses-impl-nr": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-nr",
      role: "team/implementer",
    })
    await mock.emitIdle({ sessionID: "ses-impl-nr", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // Dispatch bookkeeping completing in the child session is not progress.
    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-nested",
      sessionID: "ses-impl-nr",
      agent: "team/implementer",
      status: "completed",
      input: { agent: "team/test-writer", description: "nested" },
      result: { metadata: { sessionID: "ses-nested", status: "running" } },
    })
    await mock.emitIdle({ sessionID: "ses-impl-nr", background: [] })
    assert.equal(mock.syntheticCalls.length, 2)
    assert.equal(map.get("ses-impl-nr").idleNudges, 2)
  })

  await runCase("never touches non-team sessions (e.g. build / general)", async () => {
    const runPath = makeRun("run-nonteem")
    const mock = createMockCtx({ "ses-build": "build", "ses-general": "general" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitIdle({ sessionID: "ses-build", background: [] })
    await mock.emitIdle({ sessionID: "ses-general", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("does not nudge when the run is closed, done, or missing", async () => {
    const donePath = makeRun("run-phase-done", { status: "done" })
    const mock = createMockCtx({ "ses-impl-done": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => donePath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-done",
      role: "team/implementer",
    })
    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)

    const closedPath = makeRun("run-phase-closed", { status: "CLOSED" })
    const mockClosed = createMockCtx({ "ses-impl-closed": "team/implementer" })
    await registerSubagentAndIdleHooks(mockClosed.ctx, tmp, { runForSession: async () => closedPath })
    await dispatchChild(mockClosed, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-closed",
      role: "team/implementer",
    })
    await mockClosed.emitIdle({ sessionID: "ses-impl-closed", background: [] })
    assert.equal(mockClosed.syntheticCalls.length, 0)

    const empty = join(tmp, "run-phase-empty")
    mkdirSync(empty, { recursive: true })
    const mockEmpty = createMockCtx({ "ses-impl-empty": "team/implementer" })
    await registerSubagentAndIdleHooks(mockEmpty.ctx, tmp, { runForSession: async () => empty })
    await dispatchChild(mockEmpty, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-empty",
      role: "team/implementer",
    })
    await mockEmpty.emitIdle({ sessionID: "ses-impl-empty", background: [] })
    assert.equal(mockEmpty.syntheticCalls.length, 0)
  })

  await runCase("resets nudge counter after real tool progress", async () => {
    const runPath = makeRun("run-reset")
    const mock = createMockCtx({ "ses-impl-reset": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-reset",
      role: "team/implementer",
    })

    await mock.emitIdle({ sessionID: "ses-impl-reset", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // Real tool progress resets the counter
    await mock.emitToolAfter({
      tool: "edit",
      id: "call-edit",
      sessionID: "ses-impl-reset",
      agent: "team/implementer",
      status: "completed",
      result: { content: "edited" },
    })

    await mock.emitIdle({ sessionID: "ses-impl-reset", background: [] })
    await mock.emitIdle({ sessionID: "ses-impl-reset", background: [] })
    await mock.emitIdle({ sessionID: "ses-impl-reset", background: [] })
    assert.equal(mock.syntheticCalls.length, 1 + MAX_IDLE_NUDGES)
  })

  await runCase("experimental.idle marks non-builder tracked roles idle without nudging", async () => {
    const runPath = makeRun("run-orch-idle")
    const mock = createMockCtx({ "ses-orch-1": "team/swe-orchestrator" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-orch-1",
      role: "team/swe-orchestrator",
    })
    assert.equal(map.get("ses-orch-1").status, "running")
    await mock.emitIdle({ sessionID: "ses-orch-1", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
    assert.equal(map.get("ses-orch-1").status, "idle")
  })

  await runCase("no-op shell streak (cd && true) trips stalled after MAX_NOOP_STREAK", async () => {
    const runPath = makeRun("run-noop-streak")
    const mock = createMockCtx({ "ses-impl-noop": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-noop",
      role: "team/implementer",
    })
    const emitNoop = (i) =>
      mock.emitToolAfter({
        tool: "shell",
        id: `call-noop-${i}`,
        sessionID: "ses-impl-noop",
        agent: "team/implementer",
        status: "completed",
        input: { command: "cd /tmp/wt && true" },
        result: { content: "" },
      })
    await Promise.all([0, 1].map((i) => emitNoop(i)))
    assert.equal(map.get("ses-impl-noop").stalled, false)
    await emitNoop(2)
    const entry = map.get("ses-impl-noop")
    assert.equal(entry.stalled, true)
    assert.equal(entry.status, "stalled")
    // Suppressed from further idle nudges
    await mock.emitIdle({ sessionID: "ses-impl-noop", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("fenced session attempting tool calls escalates to stop-unresponsive and interrupts", async () => {
    const runPath = makeRun("run-fenced-escalate")
    const mock = createMockCtx({ "ses-impl-fenced": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-fenced",
      role: "team/implementer",
    })
    fenceSession("ses-impl-fenced", { runId: "20261206-000000-test", stoppedAt: Date.now(), reason: "superseded" })
    await assert.rejects(
      () =>
        mock.emitToolBefore({
          tool: "shell",
          id: "call-late",
          sessionID: "ses-impl-fenced",
          agent: "team/implementer",
        }),
      /fenced/,
    )
    assert.equal(map.get("ses-impl-fenced").status, "stop-unresponsive")
    assert.equal(mock.interruptCalls.length, 1)
    assert.equal(mock.interruptCalls[0].sessionID, "ses-impl-fenced")
    fencedSessions.delete("ses-impl-fenced")
  })

  await runCase("silent mutating shell commands are not misclassified as no-op and failed peer sends do not reset progress", async () => {
    const runPath = makeRun("run-silent-shell")
    const mock = createMockCtx({ "ses-impl-silent": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-silent",
      role: "team/implementer",
    })
    // Failed peer send should advance noProgressTurns rather than resetting it
    await mock.emitToolAfter({
      tool: "teamwork_peer",
      id: "call-peer-err",
      sessionID: "ses-impl-silent",
      agent: "team/implementer",
      status: "completed",
      input: { action: "send" },
      result: { content: "Error: recipient not found" },
    })
    assert.equal(map.get("ses-impl-silent").noProgressTurns, 1)

    // 3 silent mutating shell commands (touch) must not trip noopStreak
    const emitTouch = (i) =>
      mock.emitToolAfter({
        tool: "shell",
        id: `call-touch-${i}`,
        sessionID: "ses-impl-silent",
        agent: "team/implementer",
        status: "completed",
        input: { command: `touch file-${i}.txt` },
        result: { content: "" },
      })
    await Promise.all([0, 1, 2].map((i) => emitTouch(i)))
    const entry = map.get("ses-impl-silent")
    assert.equal(entry.stalled, false)
    assert.equal(entry.noProgressTurns, 0)
    assert.equal(mock.interruptCalls.length, 0)
  })

  await runCase("no-op shell commands do not stall on 2 calls and trip at 3; non-artifact turns pin to 10 (deduped by messageID)", async () => {
    const runPath = makeRun("run-noprogress-pinned")
    const mock = createMockCtx({ "ses-impl-np": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-np",
      role: "team/implementer",
    })
    // Multiple read calls sharing one messageID count as 1 turn
    await Promise.all([0, 1, 2].map((i) =>
      mock.emitToolAfter({
        tool: "read",
        id: `call-same-turn-${i}`,
        messageID: "msg-turn-1",
        sessionID: "ses-impl-np",
        agent: "team/implementer",
        status: "completed",
        result: { content: "ok" },
      }),
    ))
    assert.equal(map.get("ses-impl-np").noProgressTurns, 1)

    // Remaining 8 distinct non-artifact turns (total 9 < 10) must not stall
    const reads = Array.from({ length: 8 }, (_, i) =>
      mock.emitToolAfter({
        tool: "read",
        id: `call-read-${i}`,
        messageID: `msg-turn-${i + 2}`,
        sessionID: "ses-impl-np",
        agent: "team/implementer",
        status: "completed",
        result: { content: "ok" },
      }),
    )
    await Promise.all(reads)
    assert.equal(map.get("ses-impl-np").stalled, false)
    assert.equal(mock.interruptCalls.length, 0)

    // 10th turn (even an excluded teamwork_run query) trips stalled + interrupt
    await mock.emitToolAfter({
      tool: "teamwork_run",
      id: "call-run-last",
      messageID: "msg-turn-10",
      sessionID: "ses-impl-np",
      agent: "team/implementer",
      status: "completed",
      result: { content: "status" },
    })
    assert.equal(map.get("ses-impl-np").stalled, true)
    assert.equal(map.get("ses-impl-np").status, "stalled")
    assert.equal(mock.interruptCalls.length, 1)
  })

  async function setupImplementerCase(runName, sessionID) {
    const runPath = makeRun(runName)
    const mock = createMockCtx({ [sessionID]: "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: sessionID,
      role: "team/implementer",
    })
    return { mock, map }
  }

  await runCase("parent session going idle with active children is marked waiting without nudging", async () => {
    const runPath = makeRun("run-parent-waiting")
    const mock = createMockCtx({ "ses-orch-wait": "team/swe-orchestrator", "ses-leaf-run": "team/implementer" })
    const { trackedSubagents: map } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-orch-wait",
      role: "team/swe-orchestrator",
    })
    await dispatchChild(mock, {
      parentID: "ses-orch-wait",
      parentAgent: "team/swe-orchestrator",
      childID: "ses-leaf-run",
      role: "team/implementer",
    })

    await mock.emitIdle({ sessionID: "ses-orch-wait", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
    assert.equal(map.get("ses-orch-wait").status, "waiting")
  })

  await runCase("shell checks do not reset idleNudges and total nudges are capped at MAX_TOTAL_IDLE_NUDGES", async () => {
    const { mock, map } = await setupImplementerCase("run-shell-no-reset", "ses-impl-shell")

    await mock.emitIdle({ sessionID: "ses-impl-shell", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // Defensive shell verification must NOT reset idleNudges
    await mock.emitToolAfter({
      tool: "shell",
      id: "call-shell-check",
      sessionID: "ses-impl-shell",
      agent: "team/implementer",
      status: "completed",
      input: { command: "git status --short" },
      result: { content: "clean" },
    })

    await mock.emitIdle({ sessionID: "ses-impl-shell", background: [] })
    await mock.emitIdle({ sessionID: "ses-impl-shell", background: [] })
    assert.equal(mock.syntheticCalls.length, MAX_IDLE_NUDGES)
    assert.equal(map.get("ses-impl-shell").status, "stalled")
    assert.ok(mock.syntheticCalls.length <= MAX_TOTAL_IDLE_NUDGES)
  })

  await runCase("builder with file edit and peer send is not nudged on idle", async () => {
    const { mock, map } = await setupImplementerCase("run-edit-and-send", "ses-impl-done")

    await mock.emitToolAfter({
      tool: "edit",
      id: "call-edit-done",
      sessionID: "ses-impl-done",
      agent: "team/implementer",
      status: "completed",
      result: { content: "edited" },
    })
    await mock.emitToolAfter({
      tool: "teamwork_peer",
      id: "call-send-done",
      sessionID: "ses-impl-done",
      agent: "team/implementer",
      status: "completed",
      input: { action: "send", message: "complete" },
      result: { content: "Sent message" },
    })

    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
    assert.equal(map.get("ses-impl-done").status, "idle")

    // New edit invalidates prior peer send; subsequent peer send re-enables exemption
    await mock.emitToolAfter({
      tool: "edit",
      id: "call-edit-again",
      sessionID: "ses-impl-done",
      agent: "team/implementer",
      status: "completed",
      result: { content: "edited again" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    await mock.emitToolAfter({
      tool: "teamwork_peer",
      id: "call-send-again",
      sessionID: "ses-impl-done",
      agent: "team/implementer",
      status: "completed",
      input: { action: "send", message: "round 2 complete" },
      result: { content: "Sent message" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)
  })

  await runCase("totalIdleNudges lifetime cap holds across edit streak resets and idle parent becomes waiting", async () => {
    const { mock, map } = await setupImplementerCase("run-lifetime-cap", "ses-impl-cap")
    await runSequential(Array.from({ length: MAX_TOTAL_IDLE_NUDGES }), async (_, i) => {
      await mock.emitToolAfter({
        tool: "edit",
        id: `call-edit-cap-${i}`,
        sessionID: "ses-impl-cap",
        agent: "team/implementer",
        status: "completed",
        result: { content: "edited" },
      })
      await mock.emitIdle({ sessionID: "ses-impl-cap", background: [] })
    })
    assert.equal(mock.syntheticCalls.length, MAX_TOTAL_IDLE_NUDGES)

    // Edit-only progress resets idleNudges streak, but lifetime cap still blocks a 4th nudge
    await mock.emitToolAfter({
      tool: "edit",
      id: "call-edit-cap-extra",
      sessionID: "ses-impl-cap",
      agent: "team/implementer",
      status: "completed",
      result: { content: "edited" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-cap", background: [] })
    assert.equal(mock.syntheticCalls.length, MAX_TOTAL_IDLE_NUDGES)
    assert.equal(map.get("ses-impl-cap").status, "stalled")

    // An idle parent transitions to waiting when background work becomes active
    const runPath = makeRun("run-idle-to-waiting")
    const mockParent = createMockCtx({ "ses-orch-idle": "team/swe-orchestrator" })
    const { trackedSubagents: pMap } = await registerSubagentAndIdleHooks(mockParent.ctx, tmp, {
      runForSession: async () => runPath,
    })
    await dispatchChild(mockParent, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-orch-idle",
      role: "team/swe-orchestrator",
    })
    await mockParent.emitIdle({ sessionID: "ses-orch-idle", background: [] })
    assert.equal(pMap.get("ses-orch-idle").status, "idle")
    await mockParent.emitIdle({ sessionID: "ses-orch-idle", background: ["ses-child-bg"] })
    assert.equal(pMap.get("ses-orch-idle").status, "waiting")
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`test-subagent-hooks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
