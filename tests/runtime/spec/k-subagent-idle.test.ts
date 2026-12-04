import { expect, test } from "bun:test"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect } from "effect"
import { openLocationTools, runtimeExecute } from "../harness/tools"
import { planRun, withHost } from "../harness/plan"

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

test("K1 subagent hooks + experimental.idle guard inside OpenCode 2.4.4 runtime", async () => {
  await withHost("k1-subagent-idle", async ({ project, loaded, root }) => {
    const tools = await openLocationTools(loaded, project.root)
    const runId = "20261203-000001-k1"
    await planRun(loaded, root, {
      sessionId: runId,
      topology: "small-focused",
      request: "Fix beam axis",
      tasks: [{ id: "t1", agent: "team/worker", dependsOn: [], maxRounds: 2 }],
    })
    const sentinelID = root.id

    // 1. Dispatch a real team/worker via OpenCode's built-in `subagent` tool.
    const subRes = await runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/worker",
        description: "Fix beam axis",
        prompt: `Teamwork run ${runId}, task t1. Fix beam axis and call teamwork_handoff.`,
      },
      { sessionID: sentinelID, agent: "team/sentinel", id: "call_subagent_k1" },
    )
    const childID = subRes?.metadata?.sessionID
    expect(typeof childID).toBe("string")
    expect(childID.length).toBeGreaterThan(0)

    // 2. While background work is still running, experimental.idle must NOT nudge.
    await triggerIdle(loaded, project.root, childID, [
      { kind: "shell", sessionID: childID, shellID: "sh_1", command: "npm test" },
    ])
    expect(await syntheticTexts(loaded, childID)).toHaveLength(0)

    // 3. Premature idle with no background work and no teamwork_handoff -> nudges up to 2 times.
    await triggerIdle(loaded, project.root, childID, [])
    await triggerIdle(loaded, project.root, childID, [])
    await triggerIdle(loaded, project.root, childID, []) // 3rd idle marks child stalled without a 3rd nudge
    const childNudges = await syntheticTexts(loaded, childID)
    expect(childNudges).toHaveLength(2)
    expect(childNudges[0]).toContain("[teamwork idle-guard 1/2]")
    expect(childNudges[1]).toContain("[teamwork idle-guard 2/2]")

    // 4. Sentinel going idle with 0 background jobs while its child stalled gets nudged with the child ID.
    await triggerIdle(loaded, project.root, sentinelID, [])
    const sentinelNudges = await syntheticTexts(loaded, sentinelID)
    expect(sentinelNudges).toHaveLength(1)
    expect(sentinelNudges[0]).toContain(childID)
    expect(sentinelNudges[0]).toContain("teamwork_handoff")

    // 5. Plain `build` session is never touched by the Teamwork idle-guard.
    const buildSession = await loaded.host.sessions.create({ location: { directory: project.root }, agent: "build" })
    await triggerIdle(loaded, project.root, buildSession.id, [])
    expect(await syntheticTexts(loaded, buildSession.id)).toHaveLength(0)
  })
})

test("K2 team/scout is exempt from the experimental.idle handoff guard inside OpenCode 2.4.4 runtime", async () => {
  await withHost("k2-scout-idle", async ({ project, loaded, root }) => {
    const tools = await openLocationTools(loaded, project.root)
    const runId = "20261204-000002-k2"
    await planRun(loaded, root, {
      sessionId: runId,
      topology: "small-focused",
      request: "Survey codebase",
      tasks: [{ id: "t1", agent: "team/worker", dependsOn: [], maxRounds: 2 }],
    })
    const sentinelID = root.id

    const subRes = await runtimeExecute(
      tools,
      "subagent",
      {
        agent: "team/scout",
        description: "Survey module boundaries",
        prompt: `Teamwork run ${runId}. Survey the repository and write scout-report.md.`,
      },
      { sessionID: sentinelID, agent: "team/sentinel", id: "call_subagent_k2" },
    )
    const scoutID = subRes?.metadata?.sessionID
    expect(typeof scoutID).toBe("string")
    expect(scoutID.length).toBeGreaterThan(0)

    // Scout goes idle repeatedly without teamwork_handoff -> 0 nudges.
    await triggerIdle(loaded, project.root, scoutID, [])
    await triggerIdle(loaded, project.root, scoutID, [])
    await triggerIdle(loaded, project.root, scoutID, [])
    expect(await syntheticTexts(loaded, scoutID)).toHaveLength(0)

    // Sentinel going idle afterward receives 0 stalled-child nudges.
    await triggerIdle(loaded, project.root, sentinelID, [])
    expect(await syntheticTexts(loaded, sentinelID)).toHaveLength(0)
  })
})
