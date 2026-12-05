// A5 permission hook: the read-only leaf roles deny `edit` and `subagent`.
// Proven through the host's real permission assertion path after an explicit
// allow-all session policy, so the outcome is the plugin hook's, never the
// agent markdown's own deny rule or the host default.

import { expect, test } from "bun:test"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"

const READ_ONLY_ROLES = [
  "team/reviewer",
  "team/spec-reviewer",
  "team/challenger",
  "team/optimizer-victory-auditor",
] as const

for (const role of READ_ONLY_ROLES) {
  test(`A5 permission hook (${role}): edit and subagent are denied`, async () => {
    const project = createProject(`a5-${role.replace("team/", "").replace("optimizer-", "opt-")}`)
    const loaded = await loadHost(project, { mode: "memory" })
    try {
      const session = await loaded.host.sessions.create({ location: { directory: project.root } })
      // Start from an explicit allow so the denial is the plugin hook's.
      await loaded.host.sessions.update({
        sessionID: session.id,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })

      const assert = loaded.capture.assertPermission
      const short = role.replace("team/", "")
      await expect(
        assert({ sessionID: session.id, agent: role, action: "edit", resources: ["src/index.ts"] }),
      ).rejects.toThrow(new RegExp(`${short} is read-only and may not use "edit"`))
      await expect(
        assert({ sessionID: session.id, agent: role, action: "subagent", resources: ["src/index.ts"] }),
      ).rejects.toThrow(new RegExp(`${short} is read-only and may not use "subagent"`))
    } finally {
      await loaded.close()
      project.cleanup()
    }
  })
}

test("A5 permission hook: team/worker edit is untouched by the read-only table", async () => {
  const project = createProject("a5-worker-allowed")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    const session = await loaded.host.sessions.create({ location: { directory: project.root } })
    await loaded.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })

    const assert = loaded.capture.assertPermission
    await expect(
      assert({ sessionID: session.id, agent: "team/worker", action: "edit", resources: ["src/index.ts"] }),
    ).resolves.toBeUndefined()
    await expect(
      assert({ sessionID: session.id, agent: "build", action: "edit", resources: ["src/index.ts"] }),
    ).resolves.toBeUndefined()
  } finally {
    await loaded.close()
    project.cleanup()
  }
})
