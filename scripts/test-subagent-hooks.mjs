// L0 unit tests for subagent tool hooks (execute.before / execute.after) and
// the experimental.idle anti-pause guardrail.
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_IDLE_NUDGES, registerSubagentAndIdleHooks } from "../plugins/opencode-teamwork/subagent-hooks.ts"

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
    await fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}: ${err?.stack || err}`)
  }
}

try {
  console.log("test-subagent-hooks:")

  await runCase("tracks team/worker subagent dispatch and nudges on premature idle up to MAX_IDLE_NUDGES", async () => {
    const runPath = join(tmp, "run-1")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH", tasks: {} }))

    const mock = createMockCtx({ "ses-sentinel": "team/sentinel", "ses-worker-1": "team/worker" })
    const { trackedSubagents } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await mock.emitToolBefore({
      tool: "subagent",
      id: "call-1",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      input: { agent: "team/worker", description: "Fix beam axis", prompt: "Do R2" },
    })
    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-1",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker", description: "Fix beam axis" },
      result: { metadata: { sessionID: "ses-worker-1", status: "running" } },
    })

    assert.equal(trackedSubagents.has("ses-worker-1"), true)
    assert.equal(trackedSubagents.get("ses-worker-1").agent, "team/worker")

    // Premature idle without handoff -> nudge 1 and 2, then capped (stalled = true).
    await Array.from({ length: MAX_IDLE_NUDGES + 2 }).reduce(
      (prev) => prev.then(() => mock.emitIdle({ sessionID: "ses-worker-1", background: [] })),
      Promise.resolve(),
    )
    assert.equal(mock.syntheticCalls.length, MAX_IDLE_NUDGES)
    assert.match(mock.syntheticCalls[0].text, /teamwork_handoff/)
    assert.equal(trackedSubagents.get("ses-worker-1").stalled, true)

    // Now sentinel goes idle with 0 background jobs while child is stalled -> sentinel gets nudged!
    await mock.emitIdle({ sessionID: "ses-sentinel", background: [] })
    assert.equal(mock.syntheticCalls.length, MAX_IDLE_NUDGES + 1)
    assert.equal(mock.syntheticCalls[MAX_IDLE_NUDGES].sessionID, "ses-sentinel")
    assert.match(mock.syntheticCalls[MAX_IDLE_NUDGES].text, /ses-worker-1/)
  })

  await runCase("does not nudge when background work is still running", async () => {
    const runPath = join(tmp, "run-2")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const mock = createMockCtx({ "ses-worker-2": "team/worker" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-2",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker" },
      result: { metadata: { sessionID: "ses-worker-2" } },
    })
    await mock.emitIdle({
      sessionID: "ses-worker-2",
      background: [{ kind: "shell", sessionID: "ses-worker-2", shellID: "sh-1", command: "npm test" }],
    })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("does not nudge after teamwork_handoff is persisted to handoffs/index.json", async () => {
    const runPath = join(tmp, "run-3")
    mkdirSync(join(runPath, "handoffs"), { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const mock = createMockCtx({ "ses-worker-3": "team/worker" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-3",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker" },
      result: { metadata: { sessionID: "ses-worker-3" } },
    })

    // A refused handoff must NOT mark handoffRecorded = true.
    await mock.emitToolAfter({
      tool: "teamwork_handoff",
      id: "call-handoff-refused",
      sessionID: "ses-worker-3",
      agent: "team/worker",
      status: "completed",
      result: { content: "refused: missing required section" },
    })
    await mock.emitIdle({ sessionID: "ses-worker-3", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // Now persist a valid handoff entry and emit a recorded result.
    writeFileSync(
      join(runPath, "handoffs", "index.json"),
      JSON.stringify({
        entries: [
          {
            agent: "team/worker",
            agentSessionId: "ses-worker-3",
            generatedAt: new Date().toISOString(),
          },
        ],
      }),
    )
    await mock.emitToolAfter({
      tool: "teamwork_handoff",
      id: "call-handoff",
      sessionID: "ses-worker-3",
      agent: "team/worker",
      status: "completed",
      result: { content: "Handoff recorded: handoffs/t1-worker.md (120 bytes, sha256 abc)." },
    })
    await mock.emitIdle({ sessionID: "ses-worker-3", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)
  })

  await runCase("nudges when handoffs/index.json only has a stale generatedAt or different agentSessionId", async () => {
    const runPath = join(tmp, "run-3b")
    mkdirSync(join(runPath, "handoffs"), { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const staleAt = new Date(Date.now() - 60_000).toISOString()
    const freshAt = new Date(Date.now() + 1_000).toISOString()
    writeFileSync(
      join(runPath, "handoffs", "index.json"),
      JSON.stringify({
        entries: [
          {
            agent: "team/worker",
            agentSessionId: "ses-worker-3b",
            generatedAt: staleAt,
          },
          {
            agent: "team/worker",
            agentSessionId: "ses-other-worker",
            generatedAt: freshAt,
          },
        ],
      }),
    )

    const mock = createMockCtx({ "ses-worker-3b": "team/worker" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-3b",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker" },
      result: { metadata: { sessionID: "ses-worker-3b" } },
    })
    await mock.emitIdle({ sessionID: "ses-worker-3b", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)
  })

  await runCase("never touches non-team sessions (e.g. build / general)", async () => {
    const runPath = join(tmp, "run-4")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const mock = createMockCtx({ "ses-build": "build", "ses-general": "general" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitIdle({ sessionID: "ses-build", background: [] })
    await mock.emitIdle({ sessionID: "ses-general", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("does not nudge when run is in a terminal or unrecognized phase", async () => {
    const runPath = join(tmp, "run-5")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DONE" }))

    const mock = createMockCtx({ "ses-worker-5": "team/worker" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-5",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker" },
      result: { metadata: { sessionID: "ses-worker-5" } },
    })
    await mock.emitIdle({ sessionID: "ses-worker-5", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)

    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "UNKNOWN" }))
    await mock.emitIdle({ sessionID: "ses-worker-5", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("resets nudge counter after real tool progress", async () => {
    const runPath = join(tmp, "run-6")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH" }))

    const mock = createMockCtx({ "ses-worker-6": "team/worker" })
    await registerSubagentAndIdleHooks(mock.ctx, tmp, { runForSession: async () => runPath })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-6",
      sessionID: "ses-sentinel",
      agent: "team/sentinel",
      status: "completed",
      input: { agent: "team/worker" },
      result: { metadata: { sessionID: "ses-worker-6" } },
    })

    await mock.emitIdle({ sessionID: "ses-worker-6", background: [] })
    assert.equal(mock.syntheticCalls.length, 1)

    // Real tool progress resets the counter
    await mock.emitToolAfter({
      tool: "edit",
      id: "call-edit",
      sessionID: "ses-worker-6",
      agent: "team/worker",
      status: "completed",
      result: { content: "edited" },
    })

    await mock.emitIdle({ sessionID: "ses-worker-6", background: [] })
    await mock.emitIdle({ sessionID: "ses-worker-6", background: [] })
    await mock.emitIdle({ sessionID: "ses-worker-6", background: [] })
    assert.equal(mock.syntheticCalls.length, 1 + MAX_IDLE_NUDGES)
  })

  await runCase("does not nudge team/scout or other non-handoff roles on idle and does not mark them stalled", async () => {
    const runPath = join(tmp, "run-scout")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH", tasks: {} }))

    const nonHandoffRoles = [
      "team/scout",
      "team/crafter",
      "team/formalization-reviewer",
      "team/proposer",
      "team/referee",
    ]
    const sessionAgents = { "ses-sentinel": "team/sentinel" }
    for (const [idx, role] of nonHandoffRoles.entries()) {
      sessionAgents[`ses-nonhandoff-${idx}`] = role
    }

    const mock = createMockCtx(sessionAgents)
    const { trackedSubagents } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    for (const [idx, role] of nonHandoffRoles.entries()) {
      const childID = `ses-nonhandoff-${idx}`
      await mock.emitToolBefore({
        tool: "subagent",
        id: `call-nh-${idx}`,
        sessionID: "ses-sentinel",
        agent: "team/sentinel",
        input: { agent: role, description: `Survey (${role})`, prompt: "Inspect workspace" },
      })
      await mock.emitToolAfter({
        tool: "subagent",
        id: `call-nh-${idx}`,
        sessionID: "ses-sentinel",
        agent: "team/sentinel",
        status: "completed",
        input: { agent: role, description: `Survey (${role})` },
        result: { metadata: { sessionID: childID, status: "completed" } },
      })

      for (let i = 0; i < MAX_IDLE_NUDGES + 2; i += 1) {
        await mock.emitIdle({ sessionID: childID, background: [] })
      }
      assert.equal(trackedSubagents.get(childID).stalled, false, `${role} must not be marked stalled`)
    }

    // Sentinel going idle after non-handoff children finish must not receive a stalled-child nudge.
    await mock.emitIdle({ sessionID: "ses-sentinel", background: [] })
    assert.equal(mock.syntheticCalls.length, 0)
  })

  await runCase("still nudges all handoff-eligible child roles (worker, verifier, falsifier, security-auditor, victory-auditor)", async () => {
    const runPath = join(tmp, "run-guarded")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH", tasks: {} }))

    const guardedRoles = [
      "team/worker",
      "team/verifier",
      "team/falsifier",
      "team/security-auditor",
      "team/victory-auditor",
    ]
    const sessionAgents = { "ses-sentinel": "team/sentinel" }
    for (const [idx, role] of guardedRoles.entries()) {
      sessionAgents[`ses-guarded-${idx}`] = role
    }

    const mock = createMockCtx(sessionAgents)
    await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    for (const [idx, role] of guardedRoles.entries()) {
      const childID = `ses-guarded-${idx}`
      await mock.emitToolAfter({
        tool: "subagent",
        id: `call-g-${idx}`,
        sessionID: "ses-sentinel",
        agent: "team/sentinel",
        status: "completed",
        input: { agent: role, description: `Task for ${role}` },
        result: { metadata: { sessionID: childID } },
      })
      await mock.emitIdle({ sessionID: childID, background: [] })
    }

    assert.equal(mock.syntheticCalls.length, guardedRoles.length)
    for (const [idx, role] of guardedRoles.entries()) {
      assert.equal(mock.syntheticCalls[idx].sessionID, `ses-guarded-${idx}`, `expected nudge for ${role}`)
      assert.match(mock.syntheticCalls[idx].text, /teamwork_handoff/)
    }
  })

  await runCase("does not treat a subagent-tracked team/sentinel as a handoff-required child", async () => {
    const runPath = join(tmp, "run-sentinel-child")
    mkdirSync(runPath, { recursive: true })
    writeFileSync(join(runPath, "state.json"), JSON.stringify({ phase: "DISPATCH", tasks: {} }))

    const mock = createMockCtx({ "ses-root": "team/orchestrator", "ses-sentinel-child": "team/sentinel" })
    const { trackedSubagents } = await registerSubagentAndIdleHooks(mock.ctx, tmp, {
      runForSession: async () => runPath,
    })

    await mock.emitToolAfter({
      tool: "subagent",
      id: "call-sent",
      sessionID: "ses-root",
      agent: "team/orchestrator",
      status: "completed",
      input: { agent: "team/sentinel", description: "Coordinate wave" },
      result: { metadata: { sessionID: "ses-sentinel-child" } },
    })

    for (let i = 0; i < MAX_IDLE_NUDGES + 1; i += 1) {
      await mock.emitIdle({ sessionID: "ses-sentinel-child", background: [] })
    }
    assert.equal(trackedSubagents.get("ses-sentinel-child").stalled, false)
    assert.equal(mock.syntheticCalls.length, 0)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`test-subagent-hooks: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
