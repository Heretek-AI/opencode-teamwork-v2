import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../../src/plugin/index.ts";
import * as core from "../../src/core/index.ts";
import type {
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";

// Wave P3 regression suite (#1171, #1172, #1173, #1174, #1176, #1177).
const REPO_ROOT = join(import.meta.dir, "..", "..");
const PLUGIN_SOURCE = readFileSync(join(REPO_ROOT, "src/plugin/index.ts"), "utf8");

const previousDataHome = process.env["XDG_DATA_HOME"];
const previousConfigHome = process.env["XDG_CONFIG_HOME"];
const tempDirs: string[] = [];

afterEach(() => {
  if (previousDataHome === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousDataHome;
  if (previousConfigHome === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousConfigHome;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshWorkspace(label: string): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-plugin-authz-${label}-`));
  tempDirs.push(root);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  process.env["XDG_DATA_HOME"] = join(root, "data");
  process.env["XDG_CONFIG_HOME"] = join(root, "config");
  mkdirSync(process.env["XDG_DATA_HOME"], { recursive: true });
  mkdirSync(process.env["XDG_CONFIG_HOME"], { recursive: true });
  return { root, project };
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

interface HostCall {
  op: string;
  sessionID?: unknown;
}

interface BehaviorHost {
  ctx: PluginContext;
  tools: Map<string, ToolDefinition>;
  calls: HostCall[];
  sessions: Set<string>;
}

function createBehaviorHost(projectDir: string): BehaviorHost {
  const tools = new Map<string, ToolDefinition>();
  const calls: HostCall[] = [];
  const sessions = new Set<string>();
  let created = 0;
  const requireSession = (method: string, sessionID: unknown): void => {
    if (typeof sessionID !== "string" || !sessions.has(sessionID)) {
      throw new Error(`session not found: ${JSON.stringify(sessionID)}`);
    }
  };
  const host = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (
        fn: (editor: {
          namespace: (ns: { name: string; description: string }) => void;
          add: (def: ToolDefinition) => boolean;
        }) => void,
      ) => {
        fn({
          namespace: () => {},
          add: (def: ToolDefinition) => {
            tools.set(def.name, def);
            return true;
          },
        });
        return { dispose: () => {} };
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    session: {
      create: async () => {
        created += 1;
        const id = `ses_new_${created}`;
        sessions.add(id);
        calls.push({ op: "create", sessionID: id });
        return { id };
      },
      prompt: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "prompt", sessionID: args?.sessionID });
        requireSession("prompt", args?.sessionID);
        return {};
      },
      wait: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "wait", sessionID: args?.sessionID });
        requireSession("wait", args?.sessionID);
        return {};
      },
      get: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "get", sessionID: args?.sessionID });
        requireSession("get", args?.sessionID);
        return {
          model: { id: "m", providerID: "p" },
          outcome: "succeeded",
          tokens: { input: 1, output: 1 },
        };
      },
      context: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "context", sessionID: args?.sessionID });
        requireSession("context", args?.sessionID);
        return [{ role: "assistant", content: '"ok"' }];
      },
      remove: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "remove", sessionID: args?.sessionID });
        requireSession("remove", args?.sessionID);
        if (typeof args?.sessionID === "string") sessions.delete(args.sessionID);
        return {};
      },
      interrupt: async (args: { sessionID?: unknown }) => {
        calls.push({ op: "interrupt", sessionID: args?.sessionID });
        requireSession("interrupt", args?.sessionID);
        return { interrupted: true };
      },
    },
    model: {
      list: async () => ({ data: [] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
  };
  return { ctx: host as unknown as PluginContext, tools, calls, sessions };
}

async function runTool(
  host: BehaviorHost,
  name: string,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<ToolResult> {
  const tool = host.tools.get(name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return await tool.execute(input, callCtx);
}

interface TestEditor {
  namespace: () => unknown;
  add: (tool: ToolDefinition) => unknown;
}

function setupWithEditor(
  projectDir: string,
  log: Record<string, unknown>,
  editor: TestEditor,
): SetupCleanup {
  const host = {
    location: { directory: projectDir },
    log,
    tool: {
      transform: (fn: (ed: TestEditor) => void): { dispose: () => void } => {
        fn(editor);
        return { dispose: () => {} };
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
  };
  return plugin.setup(host as unknown as PluginContext);
}

function createLogRecorder(): {
  logs: string[];
  log: { info: (message: string) => void; warn: (message: string) => void; error: (message: string) => void; debug: (message: string) => void };
} {
  const logs: string[] = [];
  return {
    logs,
    log: {
      info: (message: string) => {
        logs.push(`INFO:${message}`);
      },
      warn: (message: string) => {
        logs.push(`WARN:${message}`);
      },
      error: (message: string) => {
        logs.push(`ERROR:${message}`);
      },
      debug: (message: string) => {
        logs.push(`DEBUG:${message}`);
      },
    },
  };
}

describe("#1171 plugin header bound-session hook documentation matches registry scan", () => {
  test("header describes project-registry scan on miss and fail-closed scan-error denial", () => {
    const header = PLUGIN_SOURCE.split("\n").slice(0, 60).join("\n");
    expect(header).not.toContain("same-process only");
    expect(header).not.toContain("no filesystem scans in hooks");
    expect(header).toContain("project registries");
    expect(header).toContain("scan errors fail closed");
    expect(PLUGIN_SOURCE).toContain("const found = boundMemberInAnyRun(resolveCwd(hostCtx), sessionID);");
    expect(PLUGIN_SOURCE).toContain("denying spawn fail-closed");
  });
});

describe("#1172 safeGet doc scopes its host-read invariant", () => {
  test("doc notes hook event snapshot/decision helpers read directly inside fail-closed catch", () => {
    const docMatch = PLUGIN_SOURCE.match(/\/\*\*[\s\S]*?\*\/\s*function safeGet/);
    expect(docMatch).not.toBeNull();
    const doc = docMatch?.[0] ?? "";
    expect(doc).not.toContain("Every read of a host-supplied object in setup/hooks goes through here");
    expect(doc).toContain("hook event snapshot/decision");
    expect(doc).toContain("fail-closed handler try/catch (#664/#821/#957)");
    expect(PLUGIN_SOURCE).toContain('const agentRaw = event["agent"];');
    expect(PLUGIN_SOURCE).toContain('(event as Record<string, unknown>)["resources"]');
  });
});

describe("#1173 workflow_run header matches per-setup state", () => {
  test("header says per-setup process-local state, not module scope like the bound-session set", () => {
    const lines = PLUGIN_SOURCE.split("\n");
    const start = lines.findIndex((line) => line.includes("Tier 3D2 dynamic workflow (§3.4b, Q5, GT §4.2)"));
    expect(start).toBeGreaterThanOrEqual(0);
    const end = lines.indexOf(" */", start);
    expect(end).toBeGreaterThan(start);
    const header = lines.slice(start, end + 1).join("\n");
    expect(header).not.toContain("module scope");
    expect(header).not.toContain("like the bound-session");
    expect(header).toContain("per-setup process-local state");
    expect(header).toContain("PluginSetupState");
    expect(header).toContain("#997");
    expect(lines.slice(0, 60).join("\n")).toContain("per-setup");
  });
});

describe("#1174 caller-supplied session IDs are trimmed at parse boundaries", () => {
  test("workflow agent opts.sessionID accepts padded caller/bound member IDs and calls host trimmed", async () => {
    const { project } = freshWorkspace("1174-workflow");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_coord");
    host.sessions.add("ses_alice");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "sid workflow" });
      core.addMember(run.runDir, { name: "alice", role: "worker", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
      const cases: Array<[string, string, string]> = [
        ["caller-padded", " ses_coord ", "ses_coord"],
        ["bound-padded", " ses_alice ", "ses_alice"],
      ];
      for (const [label, padded, expected] of cases) {
        host.calls.length = 0;
        const res = await runTool(
          host,
          "workflow_run",
          {
            description: label,
            runId: run.runId,
            script: JSON.stringify({
              steps: [
                {
                  agent: {
                    prompt: "hi",
                    schema: { type: "string" },
                    opts: { sessionID: padded },
                  },
                },
              ],
            }),
          },
          coordCtx,
        );
        const payload = JSON.parse(resultText(res)) as {
          status?: string;
          error?: { message?: string };
          sessions?: string[];
        };
        expect(payload.error?.message).toBeUndefined();
        expect(payload.status).toBe("completed");
        expect(payload.sessions).toEqual([expected]);
        const sessionCalls = host.calls.filter(
          (call) => call.op === "prompt" || call.op === "wait" || call.op === "get" || call.op === "context",
        );
        expect(sessionCalls.length).toBeGreaterThanOrEqual(4);
        for (const call of sessionCalls) expect(call.sessionID).toBe(expected);
      }
    } finally {
      cleanup();
    }
  });

  test("swarm_add fork.sessionID trims padded caller/bound member IDs before ownership and host context", async () => {
    const { project } = freshWorkspace("1174-fork");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_coord");
    host.sessions.add("ses_alice");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "sid fork" });
      core.addMember(run.runDir, { name: "alice", role: "worker", parentMember: "coordinator" });
      core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };
      const cases: Array<[string, string, string]> = [
        ["bob", " ses_alice ", "ses_alice"],
        ["carol", " ses_coord ", "ses_coord"],
      ];
      for (const [name, padded, expected] of cases) {
        host.calls.length = 0;
        const res = await runTool(
          host,
          "swarm_add",
          {
            runId: run.runId,
            name,
            brief: "hi",
            workspace: "inherit",
            fork: { sessionID: padded },
          },
          coordCtx,
        );
        const text = resultText(res);
        expect(text.startsWith("ERROR:")).toBe(false);
        const payload = JSON.parse(text) as { members?: Array<{ name?: string; sessionID?: string }> };
        expect(payload.members?.[0]?.name).toBe(name);
        const contextCalls = host.calls.filter((call) => call.op === "context");
        expect(contextCalls).toEqual([{ op: "context", sessionID: expected }]);
        expect(host.calls.some((call) => call.sessionID === padded)).toBe(false);
      }
    } finally {
      cleanup();
    }
  });
});

describe("#1176 legacy whitespace-padded members.json sessionID reaches host APIs trimmed", () => {
  test("swarm_prompt and swarm_kill trim legacy padded stored binding for host calls and payloads", async () => {
    const { project } = freshWorkspace("1176-legacy");
    const host = createBehaviorHost(project);
    host.sessions.add("ses_legacy_padded");
    const cleanup = plugin.setup(host.ctx);
    try {
      const run = core.createRun(project, { goal: "legacy padded member" });
      core.addMember(run.runDir, { name: "carol", role: "worker", parentMember: "coordinator" });
      const membersPath = join(run.runDir, "members.json");
      const patchMember = (sessionID: string, state: string): void => {
        const registry = JSON.parse(readFileSync(membersPath, "utf8")) as {
          members: Array<Record<string, unknown>>;
        };
        const carol = registry.members.find((member) => member["name"] === "carol");
        if (!carol) throw new Error("carol record missing");
        carol["sessionID"] = sessionID;
        carol["state"] = state;
        writeFileSync(membersPath, `${JSON.stringify(registry, null, 2)}\n`);
      };
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

      patchMember(" ses_legacy_padded ", "waiting");
      const promptRes = await runTool(
        host,
        "swarm_prompt",
        { runId: run.runId, name: "carol", text: "hi" },
        coordCtx,
      );
      const promptText = resultText(promptRes);
      expect(promptText.startsWith("ERROR:")).toBe(false);
      expect(JSON.parse(promptText)).toEqual({
        outcome: "prompted",
        name: "carol",
        sessionID: "ses_legacy_padded",
      });
      expect(host.calls).toContainEqual({ op: "prompt", sessionID: "ses_legacy_padded" });
      expect(host.calls.some((call) => call.sessionID === " ses_legacy_padded ")).toBe(false);

      patchMember(" ses_legacy_padded ", "waiting");
      host.calls.length = 0;
      const killRes = await runTool(host, "swarm_kill", { runId: run.runId, name: "carol" }, coordCtx);
      const killPayload = JSON.parse(resultText(killRes)) as {
        outcome?: string;
        sessionID?: string;
        detail?: string;
        interrupted?: boolean;
      };
      expect(killPayload.outcome).toBe("killed");
      expect(killPayload.sessionID).toBe("ses_legacy_padded");
      expect(killPayload.detail).toBeUndefined();
      expect(host.calls).toContainEqual({ op: "remove", sessionID: "ses_legacy_padded" });
      expect(host.calls.some((call) => call.sessionID === " ses_legacy_padded ")).toBe(false);
      const controlCalls = host.calls.filter((call) => call.op === "interrupt" || call.op === "wait");
      expect(controlCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of controlCalls) expect(call.sessionID).toBe("ses_legacy_padded");
    } finally {
      cleanup();
    }
  });
});

describe("#1177 thenable host logger and editor returns are handled", () => {
  test("loudSignal handles rejected logger thenables without unhandledRejection and falls back loudly", async () => {
    const { project } = freshWorkspace("1177-log");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const warnLines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map((arg) => String(arg)).join(" "));
    };
    process.on("unhandledRejection", onUnhandled);
    const host = {
      location: { directory: project },
      log: {
        warn: () => Promise.reject(new Error("log-warn-reject")),
        info: () => {},
        error: () => {},
      },
    };
    const cleanup = plugin.setup(host as unknown as PluginContext);
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(
        warnLines.some((line) => line.includes("log delivery rejected") && line.includes("log-warn-reject")),
      ).toBe(true);
    } finally {
      cleanup();
      console.warn = originalWarn;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("rejected editor.add thenables are handled, degrade loudly, and prune the registry", async () => {
    const { project } = freshWorkspace("1177-add-reject");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: () => Promise.reject(new Error("add-reject")),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toEqual([]);
      expect(recorder.logs.some((line) => line.includes("registered 19 tools"))).toBe(false);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("tool registration degraded") &&
            line.includes("editor.add(ping) failed: add-reject"),
        ),
      ).toBe(true);
      const notes = cleanup();
      expect(notes.some((note) => note.includes("tool registration degraded: editor.add(ping) failed: add-reject"))).toBe(
        true,
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("editor.add thenable resolving false is treated like synchronous rejection", async () => {
    const { project } = freshWorkspace("1177-add-false");
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: async () => false,
    });
    let notes: string[] = [];
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(recorder.logs.some((line) => line.includes("registered 19 tools"))).toBe(false);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("editor.add(ping) failed: host editor rejected the definition (returned false)") &&
            line.includes("(registered 0 tools)"),
        ),
      ).toBe(true);
    } finally {
      notes = cleanup();
    }
    const degradedNotes = notes.filter((note) => note.includes("tool registration degraded: editor.add("));
    expect(degradedNotes).toHaveLength(19);
    expect(notes.some((note) => note.includes("registered 19 tools"))).toBe(false);
  });

  test("editor.add thenable resolving accepted still registers all tools after settlement", async () => {
    const { project } = freshWorkspace("1177-add-true");
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => {},
      add: async () => undefined,
    });
    let notes: string[] = [];
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(
        recorder.logs.some((line) => line.startsWith("INFO:") && line.includes("registered 19 tools")),
      ).toBe(true);
      expect(recorder.logs.some((line) => line.includes("tool registration degraded"))).toBe(false);
    } finally {
      notes = cleanup();
    }
    expect(notes.some((note) => note.includes("tool registration degraded"))).toBe(false);
  });

  test("rejected editor.namespace thenable is handled loudly without blocking adds", async () => {
    const { project } = freshWorkspace("1177-ns-reject");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const recorder = createLogRecorder();
    const cleanup = setupWithEditor(project, recorder.log, {
      namespace: () => Promise.reject(new Error("ns-reject")),
      add: () => true,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(
        recorder.logs.some(
          (line) =>
            line.startsWith("WARN:") &&
            line.includes("tool registration degraded") &&
            line.includes("editor.namespace failed: ns-reject"),
        ),
      ).toBe(true);
      expect(
        recorder.logs.some((line) => line.startsWith("INFO:") && line.includes("registered 19 tools")),
      ).toBe(false);
      const notes = cleanup();
      expect(
        notes.some((note) => note.includes("tool registration degraded: editor.namespace failed: ns-reject")),
      ).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
