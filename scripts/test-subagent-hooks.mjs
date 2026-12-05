// L0 unit tests for the 1.0.0 builder-only idle guard.
//
// Contract (M5): `subagent` dispatches (`execute.before` / `execute.after`)
// are tracked into the exported Map consumed by `teamwork_run status`, and the
// `experimental.idle` anti-pause guardrail (`MAX_IDLE_NUDGES = 2`) nudges ONLY
// the builder/tester allowlist (`team/implementer`, `team/test-writer`,
// `team/optimizer-worker`, `team/proof-worker`) when `background.length === 0`.
// Read-only roles, interviewers, `team/sentinel`, route orchestrators, and
// `team/optimizer` are NEVER nudged.
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BUILDER_IDLE_ROLES,
  MAX_IDLE_NUDGES,
  isIdleEligibleRole,
  registerSubagentAndIdleHooks,
  trackedSubagents,
} from "../plugins/opencode-teamwork/subagent-hooks.ts"

function createMockCtx(sessionAgents = {}) {
  const toolHooks = { "execute.before": [], "execute.after": [] }
  const sessionHooks = { "experimental.idle": [] }
  const syntheticCalls = []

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
    },
  }

  return {
    ctx,
    syntheticCalls,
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

function makeRun(name, phase = "DISPATCH") {
  const runPath = join(tmp, name)
  mkdirSync(runPath, { recursive: true })
  writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase, tasks: {} }))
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
      [...BUILDER_IDLE_ROLES].sort((a, b) => a.localeCompare(b)),
      ["team/implementer", "team/optimizer-worker", "team/proof-worker", "team/test-writer"].sort((a, b) => a.localeCompare(b)),
    )
    for (const role of BUILDER_IDLE_ROLES) assert.equal(isIdleEligibleRole(role), true)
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

    for (const [idx, role] of roles.entries()) {
      await dispatchChild(mock, {
        parentID: "ses-root",
        parentAgent: "team/sentinel",
        childID: `ses-builder-${idx}`,
        role,
      })
      await mock.emitIdle({ sessionID: `ses-builder-${idx}`, background: [] })
    }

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

    for (const [idx, role] of exempt.entries()) {
      await dispatchChild(mock, {
        parentID: "ses-root",
        parentAgent: "team/sentinel",
        childID: `ses-exempt-${idx}`,
        role,
      })
      for (let i = 0; i < MAX_IDLE_NUDGES + 2; i += 1) {
        await mock.emitIdle({ sessionID: `ses-exempt-${idx}`, background: [] })
      }
      assert.equal(map.get(`ses-exempt-${idx}`).stalled, false, `${role} must not be marked stalled`)
    }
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
    for (let i = 0; i < MAX_IDLE_NUDGES + 1; i += 1) {
      await mock.emitIdle({ sessionID: "ses-impl", background: [] })
    }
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

  await runCase("does not nudge after the child reports back (handoff recorded)", async () => {
    const runPath = join(tmp, "run-reported")
    mkdirSync(join(runPath, "handoffs"), { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const mock = createMockCtx({ "ses-impl-rep": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-rep",
      role: "team/implementer",
    })

    // A refused report-back must NOT mark the child as reported.
    await mock.emitToolAfter({
      tool: "teamwork_handoff",
      id: "call-refused",
      sessionID: "ses-impl-rep",
      agent: "team/implementer",
      status: "completed",
      result: { content: "refused: missing required section" },
    })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // A persisted report-back silences the guard.
    writeFileSync(
      join(runPath, "handoffs", "index.json"),
      JSON.stringify({
        entries: [
          {
            agent: "team/implementer",
            agentSessionId: "ses-impl-rep",
            generatedAt: new Date().toISOString(),
          },
        ],
      }),
    )
    await mock.emitToolAfter({
      tool: "teamwork_handoff",
      id: "call-recorded",
      sessionID: "ses-impl-rep",
      agent: "team/implementer",
      status: "completed",
      result: { content: "Handoff recorded: handoffs/task-worker.md (120 bytes, sha256 abc)." },
    })
    await mock.emitIdle({ sessionID: "ses-impl-rep", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)
  })

  await runCase("never touches non-team sessions (e.g. build / general)", async () => {
    const runPath = makeRun("run-nonteem")
    const mock = createMockCtx({ "ses-build": "build", "ses-general": "general" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitIdle({ sessionID: "ses-build", background: [] })
    await mock.emitIdle({ sessionID: "ses-general", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("does not nudge when run is in a terminal or unrecognized phase", async () => {
    const runPath = makeRun("run-done", "DONE")
    const mock = createMockCtx({ "ses-impl-done": "team/implementer" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await dispatchChild(mock, {
      parentID: "ses-sentinel",
      parentAgent: "team/sentinel",
      childID: "ses-impl-done",
      role: "team/implementer",
    })
    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)

    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "UNKNOWN" }))
    await mock.emitIdle({ sessionID: "ses-impl-done", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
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
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`test-subagent-hooks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
