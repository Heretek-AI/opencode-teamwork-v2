// A5 permission hook: the read-only leaf roles deny `edit` and `subagent`,
// and the spec-only roles deny `subagent` plus any `edit` outside the active
// run directory. Proven through the host's real permission assertion path
// after an explicit allow-all session policy, so the outcome is the plugin
// hook's, never the agent markdown's own deny rule or the host default.

import { expect, test } from "bun:test"
import { join } from "node:path"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import {
  READ_ONLY_LEAF_ROLES,
  SPEC_ONLY_ROLES,
} from "../../../plugins/opencode-teamwork/permissions.ts"

for (const short of READ_ONLY_LEAF_ROLES) {
  const role = `team/${short}`
  test(`A5 permission hook (${role}): edit and subagent are denied`, async () => {
    const project = createProject(`a5-${short.replaceAll("/", "-").replaceAll("optimizer-", "opt-")}`)
    const loaded = await loadHost(project, { mode: "memory" })
    try {
      const session = await loaded.host.sessions.create({ location: { directory: project.root } })
      // Start from an explicit allow so the denial is the plugin hook's.
      await loaded.host.sessions.update({
        sessionID: session.id,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })

      const assert = loaded.capture.assertPermission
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

test("A5 permission hook: team/implementer edit is untouched by the read-only table", async () => {
  const project = createProject("a5-implementer-allowed")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    const session = await loaded.host.sessions.create({ location: { directory: project.root } })
    await loaded.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })

    const assert = loaded.capture.assertPermission
    await expect(
      assert({ sessionID: session.id, agent: "team/implementer", action: "edit", resources: ["src/index.ts"] }),
    ).resolves.toBeUndefined()
    await expect(
      assert({ sessionID: session.id, agent: "build", action: "edit", resources: ["src/index.ts"] }),
    ).resolves.toBeUndefined()
  } finally {
    await loaded.close()
    project.cleanup()
  }
})

test("A5 permission hook: SPEC_ONLY roles deny subagent and edit outside the run dir", async () => {
  const project = createProject("a5-spec-only-denied")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    const session = await loaded.host.sessions.create({ location: { directory: project.root } })
    await loaded.host.sessions.update({
      sessionID: session.id,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })

    const assert = loaded.capture.assertPermission
    // No run is initialized in this project, so there is no active run dir:
    // every edit is outside it and must be denied, and subagent is always denied.
    const outsideRunDir = join(project.root, "SPEC.md")
    for (const short of SPEC_ONLY_ROLES) {
      const role = `team/${short}`
      await expect(
        assert({ sessionID: session.id, agent: role, action: "subagent", resources: ["src/index.ts"] }),
      ).rejects.toThrow(new RegExp(`${short} may not dispatch subagents`))
      await expect(
        assert({ sessionID: session.id, agent: role, action: "edit", resources: [outsideRunDir] }),
      ).rejects.toThrow(new RegExp(`${short} may only edit`))
    }
  } finally {
    await loaded.close()
    project.cleanup()
  }
})
