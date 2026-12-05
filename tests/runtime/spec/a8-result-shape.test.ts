// A8 result shape: none of the 4 tools declares an output schema, and the
// plugin's raw result carries `{ content }` with no `output` key. Returning an
// undeclared `output` would make the host die with "Tool result declared
// output without an output schema", so this pins the contract on every tool.

import { expect, test } from "bun:test"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import { openLocationTools, rawExecute, resultText, runtimeExecute, toolById } from "../harness/tools"
import { createSession, execute } from "../harness/run"

const TOOL_IDS = ["teamwork_run", "teamwork_peer", "teamwork_worktree", "teamwork_cost"] as const

for (const id of TOOL_IDS) {
  test(`A8 tool result shape (${id}): no output schema, no output key`, async () => {
    const project = createProject(`a8-${id.replace("teamwork_", "")}`)
    const loaded = await loadHost(project, { mode: "memory" })
    try {
      const tools = await openLocationTools(loaded, project.root)
      const tool = toolById(tools, id)
      expect(tool.output).toBeUndefined()

      const root = await createSession(loaded, { agent: "team/sentinel" })
      const init = await execute(loaded, root, "run", { action: "init", request: "A8 shape fixture." })
      const runId = (init.content.match(/Initialized run (\S+)/) ?? [])[1]
      expect(typeof runId).toBe("string")

      // One valid body per tool; error paths also return `{ content }`.
      const input =
        id === "teamwork_run"
          ? { action: "info", runId }
          : id === "teamwork_peer"
            ? { action: "list", runId }
            : id === "teamwork_worktree"
              ? { action: "cleanup", runId }
              : { action: "report" }
      const target = { sessionID: root.id, agent: "team/sentinel" }

      // The raw registered executor returns the plugin's own object: content
      // is a string and there is no `output` key.
      const raw = await rawExecute(tool, input, target)
      expect(typeof raw.content).toBe("string")
      expect("output" in raw).toBe(false)

      // Through the runtime executor the same call succeeds and content is
      // normalized into text parts; output stays undefined.
      const result = await runtimeExecute(tools, id, input, target)
      expect(result.output).toBeUndefined()
      expect(Array.isArray(result.content)).toBe(true)
      expect(typeof resultText(result)).toBe("string")
    } finally {
      await loaded.close()
      project.cleanup()
    }
  })
}
