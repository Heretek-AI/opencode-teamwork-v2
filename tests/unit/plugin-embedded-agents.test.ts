import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import plugin, { EMBEDDED_AGENT_DEFINITIONS } from "../../src/plugin/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const AGENT_FILES = ["coordinator.md", "worker.md", "narrator.md", "monitor.md", "verifier.md", "teamwork.md", "teamwork-interviewer.md", "teamwork-orchestrator.md", "teamwork-spec-miner.md", "teamwork-spec-reviewer.md", "teamwork-test-writer.md", "teamwork-implementer.md", "teamwork-reviewer.md", "teamwork-challenger.md", "teamwork-critic.md", "teamwork-auditor.md", "teamwork-victory-auditor.md", "teamwork-dependency.md", "teamwork-explorer.md", "teamwork-worker.md"];

interface AgentDraft {
  id?: string;
  name?: string;
  description?: string;
  mode?: string;
  system?: string;
  permissions?: unknown[];
  [key: string]: unknown;
}

function makeAgentContext(options: { existing?: string[]; throwOnUpdate?: boolean; rejectTransform?: boolean } = {}) {
  const drafts = new Map<string, AgentDraft>();
  const tools: Array<{ name: string }> = [];
  const events: string[] = [];
  let updatedTransformRegistration = false;
  const ctx = {
    location: { directory: REPO_ROOT },
    tool: {
      transform: (fn: (editor: { namespace: (ns: unknown) => void; add: (tool: { name: string }) => void }) => void) => {
        fn({
          namespace: () => undefined,
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      hook: () => undefined,
    },
    permission: { hook: () => undefined },
    agent: {
      transform: (fn: (editor: unknown) => void): unknown => {
        if (options.rejectTransform === true) return Promise.reject(new Error("transform rejected"));
        const existing = new Set(options.existing ?? []);
        const editor = {
          get: (id: string) => (existing.has(id) ? { id, name: id, fromConfig: true } : undefined),
          update: (id: string, update: (agent: AgentDraft) => void) => {
            if (options.throwOnUpdate === true) throw new Error("update failed");
            const draft: AgentDraft = drafts.get(id) ?? {
              id,
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "read", resource: "*.env", effect: "ask" },
              ],
            };
            update(draft);
            drafts.set(id, draft);
          },
        };
        fn(editor);
        return {
          dispose: () => {
            updatedTransformRegistration = true;
          },
        };
      },
    },
  };
  return { ctx, drafts, tools, events, disposeCalled: () => updatedTransformRegistration };
}

function parseFrontmatterScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    return JSON.parse(value) as string;
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

describe("embedded agent definitions stay in sync with agents/*.md", () => {
  test("sync script reports the generated file current", () => {
    const result = spawnSync("bun", ["scripts/sync-agent-prompts.ts", "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("sync-agent-prompts: ok");
  });

  test("embedded definitions stay inside the packaged Bun source entry (no sibling module)", () => {
    const indexSource = readFileSync(join(REPO_ROOT, "src", "plugin", "index.ts"), "utf8");
    expect(indexSource).toContain("// BEGIN GENERATED EMBEDDED AGENTS");
    expect(indexSource).not.toContain("./embedded-agents");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: unknown;
    };
    expect(Array.isArray(pkg.files)).toBe(true);
    expect(pkg.files).toContain("src/plugin/index.ts");
    expect(pkg.files).not.toContain("src/plugin/embedded-agents.ts");
  });

  test("every embedded definition matches its Markdown agent file", () => {
    expect(EMBEDDED_AGENT_DEFINITIONS.map((def) => `${def.id}.md`)).toEqual(AGENT_FILES);
    for (const [index, file] of AGENT_FILES.entries()) {
      const def = EMBEDDED_AGENT_DEFINITIONS[index];
      if (!def) throw new Error(`missing embedded definition ${index}`);
      const raw = readFileSync(resolve(REPO_ROOT, "agents", file), "utf8");
      const lines = raw.split(/\r?\n/);
      expect(lines[0]).toBe("---");
      const closing = lines.indexOf("---", 1);
      expect(closing).toBeGreaterThan(1);
      const frontmatter = lines.slice(1, closing);
      const body = lines
        .slice(closing + 1)
        .join("\n")
        .trim();
      expect(def.system).toBe(body);
      const scalar = (key: string): string | undefined => {
        const line = frontmatter.find((candidate) => candidate.startsWith(`${key}:`));
        return line === undefined ? undefined : parseFrontmatterScalar(line.slice(key.length + 1));
      };
      expect(def.id).toBe(file.replace(/\.md$/, ""));
      expect(def.name).toBe(scalar("name") ?? file.replace(/\.md$/, ""));
      expect(def.description).toBe(scalar("description") ?? "");
      expect(def.mode as string).toBe(scalar("mode") ?? "");
      const permissionLines = frontmatter.filter((line) => /^\s+-\s+action:/.test(line));
      expect(def.permissions.length).toBe(permissionLines.length);
    }
  });
});

describe("plugin registers the shipped agents through agent.transform", () => {
  test("registers all shipped agents with markdown body, mode and appended frontmatter permissions", () => {
    const { ctx, drafts, tools, disposeCalled } = makeAgentContext();
    const cleanup = plugin.setup(ctx);
    expect(tools).toHaveLength(26);
    expect(new Set(drafts.keys())).toEqual(
      new Set(AGENT_FILES.map((file) => file.replace(/\.md$/, ""))),
    );
    const coordinator = drafts.get("coordinator") as AgentDraft;
    expect(coordinator).toMatchObject({
      id: "coordinator",
      name: "coordinator",
      mode: "primary",
    });
    expect(coordinator.description).toContain("Swarm coordinator");
    expect(coordinator.system).toStartWith("You are the swarm **coordinator**");
    expect(coordinator.permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
    ]);

    const worker = drafts.get("worker") as AgentDraft;
    expect(worker.mode).toBe("subagent");
    expect(worker.system).toStartWith("You are a swarm **worker**");
    // Default host rules are preserved and the shipped allowlist is appended.
    expect(worker.permissions?.[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
    expect(worker.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" });
    expect(worker.permissions).toContainEqual({ action: "shell", resource: "*", effect: "allow" });
    expect(worker.permissions).toContainEqual({ action: "subagent", resource: "*", effect: "deny" });

    const narrator = drafts.get("narrator") as AgentDraft;
    const narratorDefinition = EMBEDDED_AGENT_DEFINITIONS.find((def) => def.id === "narrator");
    if (!narratorDefinition) throw new Error("missing narrator definition");
    expect(narrator.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
    expect(narrator.permissions?.length).toBe(2 + narratorDefinition.permissions.length);

    cleanup();
    expect(disposeCalled()).toBe(true);
  });

  test("does not overwrite agents already present from host config or Markdown files", () => {
    const { ctx, drafts, tools } = makeAgentContext({ existing: ["coordinator", "narrator"] });
    plugin.setup(ctx);
    expect(tools).toHaveLength(26);
    expect(drafts.has("coordinator")).toBe(false);
    expect(drafts.has("narrator")).toBe(false);
    expect(new Set(drafts.keys())).toEqual(
      new Set(AGENT_FILES.map((file) => file.replace(/\.md$/, "")).filter((id) => id !== "coordinator" && id !== "narrator")),
    );
  });

  test("agent registration failure degrades loudly but keeps all 26 tools", () => {
    const { ctx, drafts, tools } = makeAgentContext({ throwOnUpdate: true });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let cleanup: ReturnType<typeof plugin.setup>;
    try {
      cleanup = plugin.setup(ctx);
    } finally {
      console.warn = originalWarn;
    }
    expect(tools).toHaveLength(26);
    expect(drafts.size).toBe(0);
    expect(warnings.some((line) => line.includes("agent registration degraded"))).toBe(true);
    const notes = cleanup?.() ?? [];
    expect(notes.some((line) => line.includes("agent registration degraded"))).toBe(true);
    expect(notes.some((line) => line.includes("tool registration degraded"))).toBe(false);
  });

  test("deferred agent.transform callback flushes degraded warnings on early returns", async () => {
    for (const invalidEditor of [null, {}]) {
      const setup = makeAgentContext();
      let deferred: ((editor: unknown) => void) | undefined;
      setup.ctx.agent.transform = (fn: (editor: unknown) => void) => {
        deferred = fn;
        return Promise.resolve({ dispose: () => undefined });
      };
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
      let cleanup: ReturnType<typeof plugin.setup>;
      try {
        cleanup = plugin.setup(setup.ctx);
        await new Promise((resolveWait) => setTimeout(resolveWait, 0));
        expect(warnings.some((line) => line.includes("agent registration degraded"))).toBe(false);
        deferred?.(invalidEditor);
        expect(warnings.some((line) => line.includes("agent registration degraded"))).toBe(true);
      } finally {
        console.warn = originalWarn;
      }
      expect(cleanup?.().some((line) => line.includes("agent registration degraded"))).toBe(true);
    }
  });

  test("a rejected agent.transform promise surfaces a degraded warning without rejecting", async () => {
    const { ctx, tools } = makeAgentContext({ rejectTransform: true });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let cleanup: ReturnType<typeof plugin.setup>;
    try {
      cleanup = plugin.setup(ctx);
      await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    } finally {
      console.warn = originalWarn;
    }
    expect(tools).toHaveLength(26);
    expect(warnings.some((line) => line.includes("agent.transform failed"))).toBe(true);
    expect(cleanup?.()).toContain("cleanup: plugin unloaded");
  });
});
