// T4 packed L2 smoke: the packed npm artifact, loaded as a directory plugin,
// inits a run through the real host.
//
// The spec registers only when TEAMWORK_PACKED_PACKAGE points at an unpacked
// install of the tarball (scripts/test-packed-tarball.mjs). A normal
// `bun test` run therefore adds no test and, importantly, no extra skip.

import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { loadHost } from "../harness/load"
import { createProject } from "../harness/project"
import { createSession, execute } from "../harness/run"

const PACKED = process.env.TEAMWORK_PACKED_PACKAGE?.trim()

if (PACKED) {
  test("T4 packed L2: the installed tarball inits a run through the real host", async () => {
    const project = createProject("packed-l2")
    const loaded = await loadHost(project, { mode: "directory" })
    try {
      const config = JSON.parse(readFileSync(join(project.configDir, "opencode.json"), "utf8"))
      expect(config.plugins).toEqual([{ package: PACKED }])
      expect(config?.experimental?.subagent_depth).toBe(2)

      const root = await createSession(loaded, { agent: "team/sentinel" })
      const result = await execute(loaded, root, "run", {
        action: "init",
        request: "Ship the packed-tarball run smoke with tests.",
      })
      expect(result.content.startsWith("Initialized run ")).toBe(true)
      console.log(`[packed-l2] inited a run from the installed tarball`)
      expect(result.content).toContain(runIdOf(result.content))
    } finally {
      await loaded.close()
      project.cleanup()
    }
  })
}

function runIdOf(content: string): string {
  const match = content.match(/Initialized run (\S+)/)
  if (!match) throw new Error(`unexpected init content: ${content}`)
  return match[1]
}
