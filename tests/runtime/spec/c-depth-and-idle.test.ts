// C depth-and-idle: two-level dispatch (sentinel -> swe-orchestrator ->
// implementer) succeeds with experimental.subagent_depth: 2, a third level is
// refused by the host's depth limit, and experimental.idle nudges ONLY the
// builder leaf (team/implementer) — never team/reviewer or the orchestrator.
// No model: dispatches go through the host's real `subagent` tool, idle ticks
// through the real PluginHooks trigger.

import { expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readFileSync, writeFileSync } from "node:fs"
import { Effect } from "effect"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import { openLocationTools, runtimeExecute } from "../harness/tools"
import { createSession, execute } from "../harness/run"

const HERE = dirname(fileURLToPath(import.meta.url))
const HOOKS_MODULE = pathToFileURL(
  join(HERE, "..", "node_modules", "@opencode", "core", "dist", "plugin", "hooks.js"),
).href

async function triggerIdle(loaded: any, directory: string, sessionID: string, background: any[] = []) {
  const [{ LocationServiceMap }, { Location }, { AbsolutePath }, { PluginHooks }] = await Promise.all([
    import("@opencode/core/location-service-map"),
    import("@opencode/core/location"),
    import("@opencode/core/schema"),
    import(HOOKS_MODULE),
  ])
  return loaded.host.runtime.runPromise(
    Effect.gen(function* () {
      const map = yield* LocationServiceMap.Service
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        return yield* hooks.trigger("session", "experimental.idle", { sessionID, background })
      }).pipe(Effect.provide(map.get(ref)))
    }),
  )
}

async function syntheticTexts(loaded: any, sessionID: string): Promise<string[]> {
  const texts: string[] = []
  const inbox = await loaded.host.sessions.inbox.list({ sessionID })
  const items = Array.isArray(inbox) ? inbox : Array.isArray(inbox?.data) ? inbox.data : []
  for (const item of items) {
    const t = item?.payload?.text ?? item?.text ?? item?.input?.text
    if (typeof t === "string" && t.includes("[teamwork idle-guard")) texts.push(t)
  }
  return texts
}

test("C depth-and-idle: 2-level dispatch succeeds, L3 refused, idle nudges only the builder", async () => {
  const project = createProject("c-depth-and-idle")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    // The harness pins depth 2 in both the file config and the virtual doc.
    const config = JSON.parse(readFileSync(join(project.configDir, "opencode.json"), "utf8"))
    expect(config?.experimental?.subagent_depth).toBe(2)

    const sentinel = await createSession(loaded, { agent: "team/sentinel" })
    const init = await execute(loaded, sentinel, "run", { action: "init", request: "C fixture: depth-two loop." })
    const runId = (init.content.match(/Initialized run (\S+) at (\S+)/) ?? [])[1]
    const runDir = (init.content.match(/Initialized run (\S+) at (\S+)/) ?? [])[2]
    expect(typeof runId).toBe("string")
    // Coordinator checkpoint: the idle guard only nudges inside an active run
    // phase (docs/ARTIFACTS.md: state.json is the coordinator checkpoint).
    writeFileSync(join(runDir, "state.json"), JSON.stringify({ phase: "DISPATCH" }, null, 2) + "\n")

    const tools = await openLocationTools(loaded, project.root)

    // Level 1: sentinel -> swe-orchestrator.
    const l1 = await runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/swe-orchestrator",
        description: "Coordinate the slice",
        prompt: `Teamwork run ${runId}. Coordinate the slice and report back.`,
      },
      { sessionID: sentinel.id, agent: "team/sentinel", id: "call_subagent_c_l1" },
    )
    const orchID = l1?.metadata?.sessionID
    expect(typeof orchID).toBe("string")
    expect(orchID.length).toBeGreaterThan(0)
    expect(orchID).not.toBe(sentinel.id)

    // Level 2: swe-orchestrator -> implementer (needs depth 2; depth 1 rejects).
    const l2 = await runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/implementer",
        description: "Implement the slice",
        prompt: `Teamwork run ${runId}, task t1. Implement the slice and call teamwork_handoff.`,
      },
      { sessionID: orchID, agent: "team/swe-orchestrator", id: "call_subagent_c_l2" },
    )
    const implID = l2?.metadata?.sessionID
    expect(typeof implID).toBe("string")
    expect(implID.length).toBeGreaterThan(0)
    expect(implID).not.toBe(orchID)

    // Level 3: implementer -> test-writer exceeds depth 2 and is refused.
    const l3 = runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/test-writer",
        description: "Cover the slice",
        prompt: `Teamwork run ${runId}, task t1. Cover the slice.`,
      },
      { sessionID: implID, agent: "team/implementer", id: "call_subagent_c_l3" },
    )
    await expect(l3).rejects.toThrow(/depth limit/i)

    // Idle: the builder leaf is nudged (at most twice), then left stalled.
    await triggerIdle(loaded, project.root, implID, [])
    await triggerIdle(loaded, project.root, implID, [])
    await triggerIdle(loaded, project.root, implID, [])
    const implNudges = await syntheticTexts(loaded, implID)
    expect(implNudges).toHaveLength(2)
    expect(implNudges[0]).toContain("[teamwork idle-guard 1/2]")
    expect(implNudges[1]).toContain("[teamwork idle-guard 2/2]")

    // Idle: a tracked reviewer and the tracked orchestrator are never nudged.
    const rev = await runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/reviewer",
        description: "Review the slice",
        prompt: `Teamwork run ${runId}, task t1. Review the slice.`,
      },
      { sessionID: sentinel.id, agent: "team/sentinel", id: "call_subagent_c_rev" },
    )
    const revID = rev?.metadata?.sessionID
    expect(typeof revID).toBe("string")
    await triggerIdle(loaded, project.root, revID, [])
    await triggerIdle(loaded, project.root, revID, [])
    expect(await syntheticTexts(loaded, revID)).toHaveLength(0)

    await triggerIdle(loaded, project.root, orchID, [])
    await triggerIdle(loaded, project.root, orchID, [])
    expect(await syntheticTexts(loaded, orchID)).toHaveLength(0)
  } finally {
    await loaded.close()
    project.cleanup()
  }
})
