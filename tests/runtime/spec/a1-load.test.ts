// A1 load: the 1.0.0 plugin loads from memory and from directory, exposes
// exactly the 4 teamwork_* gap-bridge tools, and registers the /teamwork
// command. No model, no network: the real plugin inside the real 2.4.4 host.

import { expect, test } from "bun:test"
import { createProject } from "../harness/project"
import { loadHost } from "../harness/load"
import { openLocationTools } from "../harness/tools"

const EXPECTED_TOOLS = ["teamwork_cost", "teamwork_peer", "teamwork_run", "teamwork_worktree"].sort()

for (const mode of ["memory", "directory"] as const) {
  test(`A1 load (${mode}): plugin active, exactly 4 teamwork_* tools, /teamwork command`, async () => {
    const project = createProject(`a1-${mode}`)
    const loaded = await loadHost(project, { mode })
    try {
      const plugins = await loaded.pluginInfo()
      const plugin = plugins.find((item: any) => item.id === "opencode-teamwork")
      expect(plugin).toBeDefined()
      expect(plugin.state).toEqual({ status: "active" })
      expect(plugin.source.type).toBe(mode === "memory" ? "sdk" : "local")

      // ctx.app.version is recorded from the host, then checked against the
      // installed @opencode/core version (loadHost asserts both).
      expect(loaded.capture.hostVersion).toMatch(/^2\.4\.\d+$/)
      expect(loaded.capture.hostVersion).toBe(loaded.versions.core)
      expect(loaded.capture.app.name).toBe("opencode-l1")
      expect(loaded.capture.app.channel).toBe("unknown")

      // Exactly the 4 gap-bridge tools, no v0.x leftovers, and pinned in Code Mode when active.
      const tools = await openLocationTools(loaded, project.root)
      const teamworkTools = tools.list.filter((tool: any) => String(tool.id).startsWith("teamwork_"))
      const teamworkIds = teamworkTools.map((tool: any) => String(tool.id)).sort()
      expect(teamworkIds).toEqual(EXPECTED_TOOLS)
      for (const tool of teamworkTools) {
        expect(tool.options?.codemode).toEqual({ pinned: true })
      }
      if (tools.snapshot.codeModeCatalog) {
        const ns = (tools.snapshot.codeModeCatalog.tools ?? []).find(
          (entry: any) => entry?.type === "namespace" && entry?.name === "teamwork",
        )
        expect(ns).toBeDefined()
        const catalogNames = (ns.tools ?? []).map((t: any) => t.name).sort()
        expect(catalogNames).toEqual(["cost", "peer", "run", "worktree"])
        for (const entry of ns.tools ?? []) {
          expect(entry.pinned).toBe(true)
        }
      } else {
        const directNames = (tools.snapshot.definitions ?? [])
          .map((def: any) => def?.name)
          .filter((name: string) => typeof name === "string" && name.startsWith("teamwork_"))
          .sort()
        expect(directNames).toEqual(EXPECTED_TOOLS)
      }

      // The one slash command.
      const commands = await loaded.capture.listCommands()
      const rows = Array.isArray(commands) ? commands : ((commands as any)?.data ?? [])
      const names = rows.map((cmd: any) => cmd?.name ?? cmd?.id ?? cmd)
      expect(names).toContain("teamwork")
    } finally {
      await loaded.close()
      project.cleanup()
    }
  })
}
