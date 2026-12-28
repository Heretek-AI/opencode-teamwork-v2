import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, {
  type HookHandler,
  type PluginContext,
  type ToolCallContext,
  type ToolDefinition,
  type ToolEditor,
  type ToolResult,
} from "../../src/plugin/index.ts";
import * as core from "../../src/core/index.ts";

// Regression pins for remediation cycle 2026-12-27-r3 Wave P2 cluster
// plugin-authz: #1147 (workflow standing-role type escalation), #1169
// (spawn-depth config source discovery + JSONC), #1170 (host v2.6.7
// session/automation spawn-tool hook coverage), #1202 (symlinked config
// acceptance parity with CLI doctor).

type EnvKey =
  | "XDG_DATA_HOME"
  | "XDG_CONFIG_HOME"
  | "HOME"
  | "OPENCODE_CONFIG"
  | "OPENCODE_CONFIG_DIR"
  | "OPENCODE_CONFIG_CONTENT";

const ENV_KEYS: readonly EnvKey[] = [
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
];

const savedEnv = new Map<EnvKey, string | undefined>();
let testRoot = "";

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  testRoot = mkdtempSync(join(tmpdir(), "tw-r3-p2-plugin-authz-"));
  process.env["XDG_DATA_HOME"] = join(testRoot, "xdg-data");
  process.env["XDG_CONFIG_HOME"] = join(testRoot, "xdg-config");
  process.env["HOME"] = join(testRoot, "home");
  delete process.env["OPENCODE_CONFIG"];
  delete process.env["OPENCODE_CONFIG_DIR"];
  delete process.env["OPENCODE_CONFIG_CONTENT"];
  mkdirSync(process.env["XDG_DATA_HOME"], { recursive: true });
  mkdirSync(process.env["XDG_CONFIG_HOME"], { recursive: true });
  mkdirSync(process.env["HOME"], { recursive: true });
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  if (testRoot !== "") rmSync(testRoot, { recursive: true, force: true });
  testRoot = "";
});

function freshProject(label: string): string {
  const dir = join(testRoot, label);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface HostHarness {
  tools: Map<string, ToolDefinition>;
  created: Array<Record<string, unknown>>;
  permissionHook: HookHandler | undefined;
  toolHook: HookHandler | undefined;
  cleanup: () => void;
}

function setupHost(projectDir: string): HostHarness {
  const tools = new Map<string, ToolDefinition>();
  const created: Array<Record<string, unknown>> = [];
  let permissionHook: HookHandler | undefined;
  let toolHook: HookHandler | undefined;
  let seq = 0;
  const ctx = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (def: ToolDefinition) => {
            tools.set(def.name, def);
          },
        };
        fn(editor);
      },
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") toolHook = handler;
        return { dispose: () => {} };
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") permissionHook = handler;
        return { dispose: () => {} };
      },
    },
    session: {
      create: async (arg: unknown) => {
        created.push((arg ?? {}) as Record<string, unknown>);
        seq += 1;
        return { id: `ses_child_${seq}` };
      },
      prompt: async () => ({}),
      wait: async () => ({}),
      get: async (arg: unknown) => {
        const sessionID = (arg as { sessionID?: string } | undefined)?.sessionID ?? "ses";
        return { id: sessionID, outcome: "succeeded", tokens: { input: 1, output: 1 } };
      },
      context: async () => [{ role: "assistant", content: '"ok"' }],
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
    },
  } as unknown as PluginContext;
  const cleanupHandle = plugin.setup(ctx);
  return {
    tools,
    created,
    permissionHook,
    toolHook,
    cleanup: () => {
      if (typeof cleanupHandle === "function") cleanupHandle();
    },
  };
}

function resultText(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

function agentScript(prompt: string, opts?: Record<string, unknown>): string {
  const agentOpts: Record<string, unknown> = {
    model: { id: "m", providerID: "p" },
    ...(opts ?? {}),
  };
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt,
          schema: { type: "string" },
          opts: agentOpts,
        },
      },
    ],
  });
}

async function callWorkflow(
  host: HostHarness,
  input: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<string> {
  const tool = host.tools.get("workflow_run");
  if (tool === undefined) throw new Error("workflow_run tool missing");
  return resultText(await tool.execute(input, ctx));
}

async function budgetViaChain(projectDir: string): Promise<{ budget: number; creates: number; error: string }> {
  const host = setupHost(projectDir);
  try {
    const run = core.createRun(projectDir, { goal: `spawn budget ${projectDir}` });
    const tool = host.tools.get("workflow_run");
    if (tool === undefined) throw new Error("workflow_run tool missing");
    let ctx: ToolCallContext = { agent: "coordinator", sessionID: "ses_root" };
    for (let depth = 0; depth < 8; depth += 1) {
      const out = resultText(
        await tool.execute(
          {
            description: `depth-${depth}`,
            runId: run.runId,
            script: agentScript(`child-${depth}`),
          },
          ctx,
        ),
      );
      if (out.startsWith("ERROR:")) {
        const match = /budget \((\d+)\)/.exec(out);
        if (match === null) throw new Error(`unexpected spawn denial: ${out}`);
        return { budget: Number(match[1]), creates: host.created.length, error: out };
      }
      const parsed = JSON.parse(out) as { status?: string; sessions?: unknown[] };
      if (parsed.status !== "completed") throw new Error(`workflow failed: ${out}`);
      const child = parsed.sessions?.[0];
      if (typeof child !== "string" || child === "") throw new Error(`workflow returned no child session: ${out}`);
      ctx = { agent: "coordinator", sessionID: child };
    }
    throw new Error("spawn budget chain never reached the budget");
  } finally {
    host.cleanup();
  }
}

function projectConfig(projectDir: string, relativePath: string, content: string): void {
  const target = join(projectDir, relativePath);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function globalConfig(content: string): void {
  const globalDir = join(process.env["XDG_CONFIG_HOME"] as string, "opencode");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "opencode.json"), content, "utf8");
}

describe("#1169 spawn-depth config source discovery and JSONC", () => {
  test("project .opencode/opencode.json depth 1 is honored", async () => {
    const project = freshProject("cfg-dotopencode");
    projectConfig(
      project,
      join(".opencode", "opencode.json"),
      JSON.stringify({ experimental: { todo: true, subagent_depth: 1 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("project .opencode/opencode.jsonc depth 3 is honored", async () => {
    const project = freshProject("cfg-dotopencode-jsonc");
    projectConfig(
      project,
      join(".opencode", "opencode.jsonc"),
      JSON.stringify({ experimental: { subagent_depth: 3 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("project opencode.jsonc depth 3 is honored", async () => {
    const project = freshProject("cfg-jsonc");
    projectConfig(project, "opencode.jsonc", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("JSONC comments and trailing commas parse without corrupting strings", async () => {
    const project = freshProject("cfg-comment");
    projectConfig(
      project,
      "opencode.json",
      [
        "{",
        "  // line comment",
        '  "description": "http://example.com/*not-a-comment*/",',
        "  /* block comment",
        "     spanning lines */",
        '  "experimental": { "todo": true, "subagent_depth": 4, },',
        "}",
        "",
      ].join("\n"),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(4);
    expect(outcome.creates).toBe(4);
  });

  test("invalid JSONC still fails closed before any spawn", async () => {
    const project = freshProject("cfg-invalid");
    projectConfig(project, "opencode.json", '{\n  // comment\n  "experimental": { "subagent_depth": 1, }\n');
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "invalid config" });
      const tool = host.tools.get("workflow_run");
      if (tool === undefined) throw new Error("workflow_run tool missing");
      const out = resultText(
        await tool.execute(
          { description: "invalid", runId: run.runId, script: agentScript("child") },
          { agent: "coordinator", sessionID: "ses_root" },
        ),
      );
      expect(out.startsWith("ERROR:")).toBe(true);
      expect(out).toContain("config unreadable");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("parent-directory opencode.json discovery is honored", async () => {
    const parent = freshProject("cfg-parent");
    const project = join(parent, "sub");
    mkdirSync(project, { recursive: true });
    projectConfig(parent, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 1 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("OPENCODE_CONFIG file depth 4 is honored", async () => {
    const project = freshProject("cfg-file");
    const configFile = join(testRoot, "custom-config.json");
    writeFileSync(configFile, JSON.stringify({ experimental: { subagent_depth: 4 } }), "utf8");
    process.env["OPENCODE_CONFIG"] = configFile;
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(4);
    expect(outcome.creates).toBe(4);
  });

  test("OPENCODE_CONFIG_DIR directory depth 5 is honored", async () => {
    const project = freshProject("cfg-dir");
    const configDir = join(testRoot, "custom-config-dir");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "opencode.json"),
      JSON.stringify({ experimental: { subagent_depth: 5 } }),
      "utf8",
    );
    process.env["OPENCODE_CONFIG_DIR"] = configDir;
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(5);
    expect(outcome.creates).toBe(5);
  });

  test("OPENCODE_CONFIG_CONTENT depth 5 overrides project config", async () => {
    const project = freshProject("cfg-content");
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 1 } }));
    process.env["OPENCODE_CONFIG_CONTENT"] = JSON.stringify({ experimental: { subagent_depth: 5 } });
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(5);
    expect(outcome.creates).toBe(5);
  });

  test("precedence: .opencode config overrides root direct and global configs", async () => {
    const project = freshProject("cfg-precedence");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 5 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    projectConfig(
      project,
      join(".opencode", "opencode.json"),
      JSON.stringify({ experimental: { subagent_depth: 1 } }),
    );
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });

  test("host precedence: project experimental without subagent_depth discards global depth 1 (default 2)", async () => {
    const project = freshProject("cfg-exp-only-1");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 1 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { todo: true } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("host precedence: project experimental without subagent_depth discards global depth 5 (default 2)", async () => {
    const project = freshProject("cfg-exp-only-5");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 5 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { todo: true } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("no experimental object anywhere defaults to 2", async () => {
    const project = freshProject("cfg-no-experimental");
    globalConfig(JSON.stringify({ model: "provider/model" }));
    projectConfig(project, "opencode.json", JSON.stringify({ theme: "dark" }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("project depth overrides global depth", async () => {
    const project = freshProject("cfg-project-over-global");
    globalConfig(JSON.stringify({ experimental: { subagent_depth: 1 } }));
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 3 } }));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(3);
    expect(outcome.creates).toBe(3);
  });

  test("OPENCODE_CONFIG_CONTENT experimental-only overrides project depth back to 2", async () => {
    const project = freshProject("cfg-content-exp-only");
    projectConfig(project, "opencode.json", JSON.stringify({ experimental: { subagent_depth: 4 } }));
    process.env["OPENCODE_CONFIG_CONTENT"] = JSON.stringify({ experimental: { todo: true } });
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });
});

describe("#1202 symlinked opencode.json acceptance", () => {
  test("symlinked project opencode.json is followed and its depth honored", async () => {
    const project = freshProject("sym-project");
    const realConfig = join(testRoot, "real-opencode.json");
    writeFileSync(realConfig, JSON.stringify({ experimental: { subagent_depth: 2, todo: true } }), "utf8");
    symlinkSync(realConfig, join(project, "opencode.json"));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(2);
    expect(outcome.creates).toBe(2);
  });

  test("symlinked global opencode.json is followed and its depth honored", async () => {
    const project = freshProject("sym-global");
    const globalDir = join(process.env["XDG_CONFIG_HOME"] as string, "opencode");
    mkdirSync(globalDir, { recursive: true });
    const realConfig = join(testRoot, "real-global-opencode.json");
    writeFileSync(realConfig, JSON.stringify({ experimental: { subagent_depth: 1 } }), "utf8");
    symlinkSync(realConfig, join(globalDir, "opencode.json"));
    const outcome = await budgetViaChain(project);
    expect(outcome.budget).toBe(1);
    expect(outcome.creates).toBe(1);
  });
});

describe("#1170 spawn hooks cover host session and automation tool ids", () => {
  const hostSpawnTools = [
    "opencode_session_create",
    "opencode_session_prompt",
    "opencode_session_interrupt",
    "opencode_session_move",
    "opencode_session_rename",
    "automation_create",
    "automation_delete",
    "automation_list",
    "automation_pause",
    "automation_resume",
    "automation_update",
  ];

  test("bound member is denied in both hooks for every host session/automation tool", async () => {
    const project = freshProject("hosttools");
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "host spawn tools" });
      core.addMember(run.runDir, { name: "alice", role: "general", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_bound_general", "general");
      const permission = host.permissionHook;
      const before = host.toolHook;
      if (permission === undefined || before === undefined) throw new Error("spawn hooks not registered");

      for (const toolId of hostSpawnTools) {
        const permEvent: Record<string, unknown> = {
          agent: "general",
          action: toolId,
          sessionID: "ses_bound_general",
          effect: "allow",
        };
        permission(permEvent);
        expect(permEvent["effect"], `permission.evaluate ${toolId}`).toBe("deny");

        const toolEvent: Record<string, unknown> = {
          agent: "general",
          tool: toolId,
          sessionID: "ses_bound_general",
          effect: "allow",
        };
        before(toolEvent);
        expect(toolEvent["effect"], `tool.execute.before ${toolId}`).toBe("deny");
      }

      // Negative control: an unbound session at depth 0 keeps the allow path.
      const freePerm: Record<string, unknown> = {
        agent: "general",
        action: "opencode_session_create",
        sessionID: "ses_unbound_hosttools",
        effect: "allow",
      };
      permission(freePerm);
      expect(freePerm["effect"]).toBe("allow");
      const freeTool: Record<string, unknown> = {
        agent: "general",
        tool: "automation_create",
        sessionID: "ses_unbound_hosttools",
        effect: "allow",
      };
      before(freeTool);
      expect(freeTool["effect"]).toBe("allow");
    } finally {
      host.cleanup();
    }
  });

  test("swarm subagent roles are denied host session/automation tools in both hooks", async () => {
    const project = freshProject("hosttools-role");
    const host = setupHost(project);
    try {
      const permission = host.permissionHook;
      const before = host.toolHook;
      if (permission === undefined || before === undefined) throw new Error("spawn hooks not registered");
      for (const toolId of ["opencode_session_create", "automation_create", "opencode_session_prompt"]) {
        const permEvent: Record<string, unknown> = { agent: "worker", action: toolId, effect: "allow" };
        permission(permEvent);
        expect(permEvent["effect"], `role permission ${toolId}`).toBe("deny");
        const toolEvent: Record<string, unknown> = { agent: "worker", tool: toolId, effect: "allow" };
        before(toolEvent);
        expect(toolEvent["effect"], `role tool ${toolId}`).toBe("deny");
      }
    } finally {
      host.cleanup();
    }
  });
});

describe("#1147 workflow_run standing-role agent type authorization", () => {
  test("unbound non-coordinator caller cannot request standing-role agent types", async () => {
    const project = freshProject("standing-deny");
    const host = setupHost(project);
    try {
      const ctx: ToolCallContext = { agent: "general", sessionID: "ses_general_unbound" };
      const standingTypes = [
        "coordinator",
        "Coordinator",
        " coordinator ",
        "monitor",
        "verifier",
        "narrator",
        "verifier-1",
        "monitor-2",
        "narrator-3",
        "coordinator-1",
      ];
      for (const typeName of standingTypes) {
        const out = await callWorkflow(
          host,
          { description: "standing role", script: agentScript("coordinator-ish", { type_name: typeName }) },
          ctx,
        );
        const parsed = JSON.parse(out) as { status?: string; error?: { message?: string } };
        expect(parsed.status, typeName).toBe("failed");
        expect(String(parsed.error?.message ?? ""), typeName).toContain("standing role");
      }
      const roleAlias = await callWorkflow(
        host,
        { description: "role alias", script: agentScript("coordinator-ish", { role: "coordinator" }) },
        ctx,
      );
      const parsedAlias = JSON.parse(roleAlias) as { status?: string; error?: { message?: string } };
      expect(parsedAlias.status).toBe("failed");
      expect(String(parsedAlias.error?.message ?? "")).toContain("standing role");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("bound non-coordinator session stays spawn-denied before any agent type runs", async () => {
    const project = freshProject("standing-bound");
    const host = setupHost(project);
    try {
      const run = core.createRun(project, { goal: "standing bound" });
      core.addMember(run.runDir, { name: "w1", role: "worker" });
      core.bindMemberSession(run.runDir, "w1", "ses_worker_bound", "worker");
      const out = await callWorkflow(
        host,
        {
          description: "bound escape",
          runId: run.runId,
          script: agentScript("coordinator-ish", { type_name: "coordinator" }),
        },
        { agent: "general", sessionID: "ses_worker_bound" },
      );
      expect(out.startsWith("ERROR:")).toBe(true);
      expect(out).toContain("spawn denied");
      expect(out).toContain("bound member");
      expect(host.created).toHaveLength(0);
    } finally {
      host.cleanup();
    }
  });

  test("coordinator workflows keep inherited and explicit standing-role agent types", async () => {
    const project = freshProject("standing-allow");
    const host = setupHost(project);
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord_root" };
      const inherited = JSON.parse(
        await callWorkflow(host, { description: "inherited", script: agentScript("c1") }, coordCtx),
      ) as { status?: string };
      expect(inherited.status).toBe("completed");
      expect(host.created[0]?.["agent"]).toBe("coordinator");

      const explicit = JSON.parse(
        await callWorkflow(
          host,
          { description: "explicit coordinator", script: agentScript("c2", { type_name: "coordinator" }) },
          coordCtx,
        ),
      ) as { status?: string };
      expect(explicit.status).toBe("completed");
      expect(host.created[1]?.["agent"]).toBe("coordinator");

      const verifier = JSON.parse(
        await callWorkflow(
          host,
          { description: "verifier", script: agentScript("c3", { type_name: "verifier" }) },
          coordCtx,
        ),
      ) as { status?: string };
      expect(verifier.status).toBe("completed");
      expect(host.created[2]?.["agent"]).toBe("verifier");

      const worker = JSON.parse(
        await callWorkflow(
          host,
          { description: "worker", script: agentScript("c4", { type_name: "worker" }) },
          { agent: "general", sessionID: "ses_general_ok" },
        ),
      ) as { status?: string };
      expect(worker.status).toBe("completed");
      expect(host.created[3]?.["agent"]).toBe("worker");
    } finally {
      host.cleanup();
    }
  });
});
