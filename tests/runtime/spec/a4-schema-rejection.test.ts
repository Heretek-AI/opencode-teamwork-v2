// A4 schema rejection: strictInput refuses unknown top-level keys on all 4
// tools, before any write. Proven through the host's real snapshot executor
// (decode + validation + execute), not the registered executor directly.

import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import { openLocationTools, runtimeExecute, resultText } from "../harness/tools"

const TOOL_IDS = ["teamwork_run", "teamwork_peer", "teamwork_worktree", "teamwork_cost"] as const

for (const id of TOOL_IDS) {
  test(`A4 strict input (${id}): an unknown top-level key is refused and writes nothing`, async () => {
    const project = createProject(`a4-${id.replace("teamwork_", "")}`)
    const loaded = await loadHost(project, { mode: "memory" })
    try {
      const tools = await openLocationTools(loaded, project.root)
      const session = await loaded.host.sessions.create({ location: { directory: project.root } })
      const target = { sessionID: session.id, agent: "team/sentinel" }

      // Every tool takes `action`; every other top-level key here is unknown.
      const base: Record<string, unknown> =
        id === "teamwork_cost" ? { action: "report" } : { action: "list", runId: "missing-run" }
      const refused = runtimeExecute(tools, id, { ...base, unexpectedProperty: true }, target)
      await expect(refused).rejects.toThrow(`Invalid arguments for tool "${id}"`)
      await expect(refused).rejects.toThrow(/unexpectedProperty: unknown property/)
      expect(existsSync(join(project.root, ".opencode", "teamwork"))).toBe(false)
    } finally {
      await loaded.close()
      project.cleanup()
    }
  })
}

test("A4 a declared-only body still succeeds (teamwork_run list)", async () => {
  const project = createProject("a4-valid")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    const tools = await openLocationTools(loaded, project.root)
    const session = await loaded.host.sessions.create({ location: { directory: project.root } })
    const target = { sessionID: session.id, agent: "team/sentinel" }

    const result = await runtimeExecute(tools, "teamwork_run", { action: "list" }, target)
    const text = resultText(result)
    expect(typeof text).toBe("string")
    expect(text).toContain("No Teamwork runs")
    expect(existsSync(join(project.root, ".opencode", "teamwork"))).toBe(false)
  } finally {
    await loaded.close()
    project.cleanup()
  }
})
