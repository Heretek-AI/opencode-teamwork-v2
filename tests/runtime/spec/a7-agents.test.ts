// A7 agents: every shipped agents/team/*.md decodes with a non-primary mode
// and is visible to the host agent list. No subagent may run as `primary`:
// the sentinel router is the only `all`-mode entry point.

import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { AGENTS_DIR, createProject } from "../harness/project"
import { loadHost } from "../harness/load"

function frontmatter(text: string): Record<string, string> {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  expect(match, "agent file is missing YAML frontmatter").not.toBeNull()
  const fields: Record<string, string> = {}
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (field) fields[field[1]] = field[2].trim().replace(/^["']|["']$/g, "")
  }
  return fields
}

test("A7 agents decode: every shipped agent has a non-primary mode and loads in the host", async () => {
  const files = readdirSync(AGENTS_DIR).filter((name) => name.endsWith(".md"))
  expect(files.length).toBeGreaterThan(0)

  // Static decode first: no file may declare `mode: primary`.
  const modes = new Map<string, string>()
  for (const file of files) {
    const id = `team/${basename(file, ".md")}`
    const fields = frontmatter(readFileSync(join(AGENTS_DIR, file), "utf8"))
    expect(fields.mode, `${id} is missing a mode`).toBeDefined()
    expect(fields.mode, `${id} must never run as primary`).not.toBe("primary")
    modes.set(id, fields.mode)
  }
  // The sentinel router is the only `all`-mode entry point; everything else
  // is a bounded `subagent`.
  expect(modes.get("team/sentinel")).toBe("all")
  for (const [id, mode] of modes) {
    if (id === "team/sentinel") continue
    expect(mode, `${id} mode`).toBe("subagent")
  }

  // Host decode: every shipped agent resolves in the real agent list.
  const project = createProject("a7-agents")
  const loaded = await loadHost(project, { mode: "memory" })
  try {
    const agents = (await loaded.host.agent.list({ location: { directory: project.root } })).data as any[]
    for (const file of files) {
      const id = `team/${basename(file, ".md")}`
      const agent = agents.find((item) => item.id === id)
      expect(agent, `config agent ${id} was skipped`).toBeDefined()
      expect(agent.id).toBe(id)
    }
  } finally {
    await loaded.close()
    project.cleanup()
  }
})
