import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// 2026-12-27 R3 cluster P3 plugin-workflow:
// #1130 nested workflow cancel/unload double-removes child-created sessions
// #1132 trajectory() options read inherited Object.prototype fields
// #1133 trajectory rejects min_index/max_index and accepts last:0
// #1139 monitor_wait early deadline returns stale pre-scan report
// #1140 workflow spec top-level unknown fields silently ignored
// #1141 monitor_wait description says clamp but runtime rejects out-of-range
// #1142 nested budget.steps bypass the 512-step workflow cap
// #1146 validateJsonSchemaShape skips $defs/definitions
// #1148 deeply nested schema overflows stack with raw RangeError
// #1151 monitor_wait posts alert after bound monitor killed mid-call
// #1266 workflow_run abandoned waitMsBeforeAsync timer keeps process alive
// #1268 monitor_wait warnedQuota key collision suppresses notices/state
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p3-wf-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p3-wf-config-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const {
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  listMembers,
  markMemberKilled,
  readBoard,
} = core;

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r3-p3-wf-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonResult(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function errorOf(out: Record<string, unknown>): Record<string, unknown> {
  return asRecord(out["error"]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface CapturedPlugin {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
  warnings: string[];
  tracker: {
    created: string[];
    removed: string[];
    interrupted: string[];
  };
}

function setupPlugin(
  projectDir: string,
  sessionOverrides: Record<string, HostFn> = {},
): CapturedPlugin {
  const tools = new Map<string, ToolDefinition>();
  const warnings: string[] = [];
  const tracker = { created: [] as string[], removed: [] as string[], interrupted: [] as string[] };
  let counter = 0;
  const session: Record<string, HostFn> = {
    create: async () => {
      counter += 1;
      const id = `ses_r3pw_${counter}`;
      tracker.created.push(id);
      return { id };
    },
    prompt: async () => ({}),
    wait: async () => ({}),
    get: async (arg?: unknown) => ({
      id: String(asRecord(arg)["sessionID"] ?? ""),
      agent: "worker",
      model: { id: "m", providerID: "p" },
      outcome: "succeeded",
      tokens: { input: 1, output: 1, reasoning: 0 },
      time: { idle: 1 },
    }),
    context: async () => [{ role: "assistant", text: '{"ok":true}' }],
    interrupt: async (arg?: unknown) => {
      tracker.interrupted.push(String(asRecord(arg)["sessionID"] ?? ""));
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      tracker.removed.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
    switchModel: async () => ({}),
  };
  for (const [name, fn] of Object.entries(sessionOverrides)) session[name] = fn;
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    log: {
      info: () => {},
      warn: (...args: unknown[]) => {
        warnings.push(args.map((entry) => String(entry)).join(" "));
      },
      error: () => {},
      debug: () => {},
    },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.set(tool.name, tool);
          },
        });
      },
      hook: () => ({ dispose() {} }),
    },
    permission: { hook: () => ({ dispose() {} }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup, warnings, tracker };
}

function tool(captured: CapturedPlugin, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

async function runWorkflow(
  captured: CapturedPlugin,
  spec: unknown,
  input: Record<string, unknown> = {},
  callCtx: ToolCallContext = coordCtx,
): Promise<Record<string, unknown>> {
  const result = await tool(captured, "workflow_run").execute(
    { description: "r3-p3-plugin-workflow", script: JSON.stringify(spec), ...input },
    callCtx,
  );
  return parseJsonResult(result);
}

describe("#1130 nested workflow cancel/unload removes child-created sessions once", () => {
  const runNested = async (mode: "cancel" | "unload"): Promise<{
    removals: string[];
    warnings: string[];
  }> => {
    const removals: string[] = [];
    const live = new Set<string>();
    const interrupted = new Set<string>();
    const waiters = new Map<string, () => void>();
    let createN = 0;
    const captured = setupPlugin(freshProjectDir(`1130-${mode}`), {
      create: async () => {
        createN += 1;
        const id = `ses_nested_${createN}`;
        live.add(id);
        return { id };
      },
      wait: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        if (interrupted.has(sid)) return {};
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          waiters.set(sid, () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return {};
      },
      interrupt: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        interrupted.add(sid);
        const release = waiters.get(sid);
        if (release !== undefined) {
          waiters.delete(sid);
          release();
        }
        return { interrupted: true };
      },
      remove: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        await sleep(50);
        if (!live.has(sid)) {
          removals.push(`${sid}:404`);
          throw new Error(`404 Not Found: ${sid}`);
        }
        live.delete(sid);
        removals.push(`${sid}:ok`);
        return {};
      },
    });
    try {
      const childSpec = { steps: [{ agent: { prompt: "child", schema: { type: "object" } } }] };
      const parentSpec = {
        steps: [{ call: ["workflow_run", { description: "child", script: JSON.stringify(childSpec) }] }],
      };
      const start = await runWorkflow(captured, parentSpec, { waitMsBeforeAsync: 20 });
      const started = await waitFor(() => createN > 0 && waiters.has("ses_nested_1"), 2000);
      expect(started).toBe(true);
      await sleep(60);
      if (mode === "cancel") {
        await tool(captured, "workflow_status").execute(
          { workflowId: String(start["workflowId"] ?? ""), cancel: true },
          coordCtx,
        );
      } else {
        captured.cleanup();
      }
      await waitFor(() => removals.length > 0, 2000);
      await sleep(200);
      return {
        removals,
        warnings: captured.warnings.filter((warning) => warning.includes("cleanup remove")),
      };
    } finally {
      for (const release of waiters.values()) release();
      waiters.clear();
      captured.cleanup();
    }
  };

  test("cancel path removes the nested child-created session exactly once", async () => {
    const outcome = await runNested("cancel");
    expect(outcome.removals).toEqual(["ses_nested_1:ok"]);
    expect(outcome.warnings).toEqual([]);
  });

  test("unload path removes the nested child-created session exactly once", async () => {
    const outcome = await runNested("unload");
    expect(outcome.removals).toEqual(["ses_nested_1:ok"]);
    expect(outcome.warnings).toEqual([]);
  });
});

describe("#1132 trajectory options read only own properties", () => {
  test("inherited Object.prototype last/types/tools do not alter the trajectory", async () => {
    const captured = setupPlugin(freshProjectDir("1132"), {
      context: async () => [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }],
    });
    const spec = { steps: [{ trajectory: { $var: "missing" } }] };
    const expected = [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }];
    try {
      const clean = await runWorkflow(captured, spec);
      expect(clean["status"]).toBe("completed");
      expect(clean["result"]).toEqual(expected);

      const proto = Object.prototype as Record<string, unknown>;
      proto["last"] = 0;
      try {
        const pollutedLast = await runWorkflow(captured, spec);
        expect(pollutedLast["status"]).toBe("completed");
        expect(pollutedLast["result"]).toEqual(expected);
      } finally {
        delete proto["last"];
      }
      proto["types"] = ["user"];
      try {
        const pollutedTypes = await runWorkflow(captured, spec);
        expect(pollutedTypes["status"]).toBe("completed");
        expect(pollutedTypes["result"]).toEqual(expected);
      } finally {
        delete proto["types"];
      }
      proto["tools"] = ["nonexistent"];
      proto["min_index"] = 9;
      proto["max_index"] = 9;
      try {
        const pollutedBounds = await runWorkflow(captured, spec);
        expect(pollutedBounds["status"]).toBe("completed");
        expect(pollutedBounds["result"]).toEqual(expected);
      } finally {
        delete proto["tools"];
        delete proto["min_index"];
        delete proto["max_index"];
      }
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1133 trajectory bounds by min_index/max_index and requires last >= 1", () => {
  test("min_index/max_index filter step.index inclusively and last:0 fails loudly", async () => {
    const captured = setupPlugin(freshProjectDir("1133"), {
      context: async () => [
        { role: "user", text: "m0", index: 0 },
        { role: "assistant", text: "m1", index: 1 },
        { role: "user", text: "m2", index: 2 },
        { role: "assistant", text: "m3", index: 3 },
      ],
    });
    try {
      const bounded = await runWorkflow(captured, {
        steps: [{ trajectory: { min_index: 1, max_index: 2 } }],
      });
      expect(bounded["status"], JSON.stringify(bounded)).toBe("completed");
      expect(bounded["result"]).toEqual([
        { role: "assistant", text: "m1", index: 1 },
        { role: "user", text: "m2", index: 2 },
      ]);

      const fromZero = await runWorkflow(captured, {
        steps: [{ trajectory: { min_index: 0, max_index: 1 } }],
      });
      expect(fromZero["status"], JSON.stringify(fromZero)).toBe("completed");
      expect(fromZero["result"]).toEqual([
        { role: "user", text: "m0", index: 0 },
        { role: "assistant", text: "m1", index: 1 },
      ]);

      const capped = await runWorkflow(captured, {
        steps: [{ trajectory: { max_index: 2 } }],
      });
      expect(capped["status"], JSON.stringify(capped)).toBe("completed");
      expect((capped["result"] as unknown[]).length).toBe(3);

      const lastZero = await runWorkflow(captured, {
        steps: [{ trajectory: { last: 0 } }],
      });
      expect(lastZero["status"]).toBe("failed");
      const lastZeroError = errorOf(lastZero);
      expect(lastZeroError["name"]).toBe("WorkflowError");
      expect(String(lastZeroError["message"])).toContain("positive integer");

      const lastOne = await runWorkflow(captured, {
        steps: [{ trajectory: { last: 1 } }],
      });
      expect(lastOne["status"]).toBe("completed");
      expect(lastOne["result"]).toEqual([{ role: "assistant", text: "m3", index: 3 }]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1139 monitor_wait timeout report is freshly re-read after the quota scan", () => {
  test("timeout after scan kill reports a fresh non-stalled report", async () => {
    const projectDir = freshProjectDir("1139");
    const run = createRun(projectDir, { goal: "stale timeout report" });
    addMember(run.runDir, { name: "alice", role: "worker", quotaRemaining: 100 });
    bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
    let killed = false;
    const captured = setupPlugin(projectDir, {
      get: async () => {
        if (!killed) {
          killed = true;
          await sleep(50);
          markMemberKilled(run.runDir, "coordinator");
          markMemberKilled(run.runDir, "alice");
          await sleep(80);
        }
        return { tokens: {}, outcome: "succeeded" };
      },
    });
    try {
      const result = await tool(captured, "monitor_wait").execute(
        { runId: run.runId, timeoutMs: 100 },
        coordCtx,
      );
      const out = parseJsonResult(result);
      const report = asRecord(out["report"]);
      expect(out["outcome"]).toBe("timeout");
      expect(report["stalled"]).toBe(false);
      const waitingOn = Array.isArray(report["waitingOn"]) ? (report["waitingOn"] as unknown[]) : [];
      expect(waitingOn).not.toContain("coordinator");
      expect(waitingOn).not.toContain("alice");
      const states = listMembers(run.runDir)
        .map((member) => `${member.name}:${member.state}`)
        .sort();
      expect(states).toEqual(["alice:killed", "coordinator:killed"]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1140 workflow spec rejects unknown top-level fields", () => {
  test("bogus/typo top-level fields fail with WorkflowError while valid result works", async () => {
    const captured = setupPlugin(freshProjectDir("1140"));
    try {
      const bogus = await runWorkflow(captured, { steps: [{ log: "hi" }], bogus: 1 });
      expect(bogus["status"]).toBe("failed");
      const bogusError = errorOf(bogus);
      expect(bogusError["name"]).toBe("WorkflowError");
      expect(String(bogusError["message"])).toContain("unknown field bogus");
      expect(String(bogusError["message"])).toContain("allowed: steps, result");

      const typo = await runWorkflow(captured, { steps: [{ log: "hi" }], resultt: 1 });
      expect(typo["status"]).toBe("failed");
      expect(String(errorOf(typo)["message"])).toContain("unknown field resultt");

      const both = await runWorkflow(captured, {
        steps: [{ log: "hi" }],
        result: "ok",
        resultt: 1,
      });
      expect(both["status"]).toBe("failed");
      expect(String(errorOf(both)["message"])).toContain("resultt");

      const valid = await runWorkflow(captured, { steps: [{ log: "hi" }], result: "ok" });
      expect(valid["status"]).toBe("completed");
      expect(valid["result"]).toBe("ok");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1141 monitor_wait description matches rejected out-of-range timeoutMs", () => {
  test("description does not promise clamping and runtime still rejects out-of-range values", async () => {
    const projectDir = freshProjectDir("1141");
    const run = createRun(projectDir, { goal: "timeout range" });
    const captured = setupPlugin(projectDir);
    try {
      const description = tool(captured, "monitor_wait").description;
      expect(description).not.toContain("clamp");
      expect(description).toContain("0..55000");
      for (const timeoutMs of [55001, -1]) {
        const result = await tool(captured, "monitor_wait").execute(
          { runId: run.runId, timeoutMs },
          coordCtx,
        );
        const text = resultText(result);
        expect(text.startsWith("ERROR:")).toBe(true);
        expect(text).toContain("timeoutMs must be an integer between 0 and 55000");
      }
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1142 nested budget.steps count toward the 512-step cap", () => {
  test("a nested budget tree over 512 steps fails before executing host calls", async () => {
    const captured = setupPlugin(freshProjectDir("1142"));
    try {
      const makeTree = (depth: number): Record<string, unknown> =>
        depth === 0
          ? { call: ["noop", {}] }
          : { budget: { limits: {}, steps: [makeTree(depth - 1), makeTree(depth - 1)] } };
      let hostCalls = 0;
      const callCtx: ToolCallContext = {
        agent: "coordinator",
        sessionID: "ses_coord",
        tool: {
          call: async () => {
            hostCalls += 1;
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      };
      const out = await runWorkflow(captured, { steps: [makeTree(10)] }, {}, callCtx);
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error["name"]).toBe("WorkflowError");
      expect(String(error["message"])).toContain("512-step cap");
      expect(hostCalls).toBe(0);

      const flat = await runWorkflow(
        captured,
        { steps: Array.from({ length: 513 }, () => ({ log: "x" })) },
        {},
        callCtx,
      );
      expect(flat["status"]).toBe("failed");
      expect(String(errorOf(flat)["message"])).toContain("512-step cap");

      let nestedHostCalls = 0;
      const nestedCtx: ToolCallContext = {
        ...coordCtx,
        tool: {
          call: async () => {
            nestedHostCalls += 1;
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
      };
      const underCap = await runWorkflow(captured, { steps: [makeTree(8)] }, {}, nestedCtx);
      expect(underCap["status"], JSON.stringify(underCap)).toBe("completed");
      expect(nestedHostCalls).toBe(256);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1146 schema shape validation walks $defs/definitions", () => {
  test("malformed entries and $ref under $defs/definitions fail before session creation", async () => {
    const captured = setupPlugin(freshProjectDir("1146"));
    const specFor = (schema: unknown): Record<string, unknown> => ({
      steps: [
        {
          agent: {
            prompt: "p",
            schema,
            opts: { model: { id: "m", providerID: "p" } },
          },
        },
      ],
    });
    try {
      const control = await runWorkflow(
        captured,
        specFor({ type: "object", properties: { a: { type: 5 } } }),
      );
      expect(control["status"]).toBe("failed");
      expect(String(errorOf(control)["message"])).toContain("agent schema invalid");

      const defsType = await runWorkflow(
        captured,
        specFor({ type: "object", $defs: { x: { type: 5 } } }),
      );
      expect(defsType["status"], JSON.stringify(defsType)).toBe("failed");
      expect(errorOf(defsType)["name"]).toBe("WorkflowError");
      expect(String(errorOf(defsType)["message"])).toContain("$defs");
      expect(String(errorOf(defsType)["message"])).toContain("type must be");

      const defsRef = await runWorkflow(
        captured,
        specFor({ type: "object", $defs: { x: { $ref: "#/$defs/x" } } }),
      );
      expect(defsRef["status"], JSON.stringify(defsRef)).toBe("failed");
      expect(errorOf(defsRef)["name"]).toBe("WorkflowError");
      expect(String(errorOf(defsRef)["message"])).toContain("unsupported JSON Schema keyword");
      expect(String(errorOf(defsRef)["message"])).toContain("$ref");

      const definitionsType = await runWorkflow(
        captured,
        specFor({ type: "object", definitions: { x: { type: 5 } } }),
      );
      expect(definitionsType["status"], JSON.stringify(definitionsType)).toBe("failed");
      expect(errorOf(definitionsType)["name"]).toBe("WorkflowError");
      expect(String(errorOf(definitionsType)["message"])).toContain("definitions");
      expect(captured.tracker.created).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1148 deeply nested schema fails with controlled WorkflowError", () => {
  test("8000-level allOf schema does not leak RangeError", async () => {
    const captured = setupPlugin(freshProjectDir("1148"));
    try {
      const depth = 8000;
      const nested = '{"allOf":['.repeat(depth) + '{"type":"object"}' + "]}".repeat(depth);
      const script =
        '{"steps":[{"agent":{"prompt":"p","opts":{"model":{"id":"m","providerID":"p"}},"schema":' +
        nested +
        "}}]}";
      const result = await tool(captured, "workflow_run").execute(
        { description: "deep-schema", script },
        coordCtx,
      );
      const out = parseJsonResult(result);
      expect(out["status"]).toBe("failed");
      const error = errorOf(out);
      expect(error["name"]).toBe("WorkflowError");
      expect(String(error["message"])).not.toContain("Maximum call stack");
      expect(String(error["message"])).toContain("schema");
      expect(String(error["message"])).toContain("depth");
      expect(captured.tracker.created).toEqual([]);
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1151 monitor_wait revalidates bound authority after await", () => {
  test("bound monitor killed during quota scan posts no alert and returns denial", async () => {
    const projectDir = freshProjectDir("1151");
    const run = createRun(projectDir, { goal: "mid-call kill" });
    addMember(run.runDir, { name: "monitor-1", role: "monitor" });
    bindMemberSession(run.runDir, "monitor-1", "ses-mon", "monitor", { role: "monitor" });
    addMember(run.runDir, { name: "w1", role: "worker" });
    bindMemberSession(run.runDir, "w1", "ses-w1", "worker");
    let killed = false;
    const captured = setupPlugin(projectDir, {
      get: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        if (sid === "ses-mon" && !killed) {
          killed = true;
          markMemberKilled(run.runDir, "monitor-1");
        }
        return { busy: false, idle: true, outcome: "succeeded", tokens: { total: 0 } };
      },
    });
    try {
      const result = await tool(captured, "monitor_wait").execute(
        { runId: run.runId, timeoutMs: 0 },
        { agent: "monitor", sessionID: "ses-mon" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:")).toBe(true);
      expect(text).toContain("monitor_wait denied");
      expect(text).toContain("killed");
      expect(readBoard(run.runDir, 0)).toEqual([]);
      expect(getMember(run.runDir, "monitor-1").state).toBe("killed");
    } finally {
      captured.cleanup();
    }
  });

  test("killed monitor performs no quota/error posts, state writes or dedupe writes during mid-scan deny", async () => {
    const projectDir = freshProjectDir("1151-scan-side-effects");
    const run = createRun(projectDir, { goal: "mid-call kill scan side effects" });
    addMember(run.runDir, { name: "monitor-1", role: "monitor" });
    bindMemberSession(run.runDir, "monitor-1", "ses-mon", "monitor", { role: "monitor" });
    addMember(run.runDir, { name: "w1", role: "worker", quotaRemaining: 5 });
    bindMemberSession(run.runDir, "w1", "ses-w1", "worker");
    const stateBefore = getMember(run.runDir, "w1").state;
    let armed = true;
    const captured = setupPlugin(projectDir, {
      get: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        if (sid === "ses-mon" && armed) {
          armed = false;
          markMemberKilled(run.runDir, "monitor-1");
        }
        if (sid === "ses-w1") {
          return {
            id: sid,
            outcome: "error",
            tokens: { input: 5, output: 0, reasoning: 0 },
            time: { idle: 1 },
          };
        }
        return { id: sid, outcome: "succeeded", tokens: { total: 0 }, time: { idle: 1 } };
      },
    });
    try {
      const boardBefore = readBoard(run.runDir, 0);
      const denied = await tool(captured, "monitor_wait").execute(
        { runId: run.runId, timeoutMs: 0 },
        { agent: "monitor", sessionID: "ses-mon" },
      );
      const deniedText = resultText(denied);
      expect(deniedText.startsWith("ERROR:")).toBe(true);
      expect(deniedText).toContain("monitor_wait denied");
      expect(deniedText).toContain("killed");
      const boardAfterDenied = readBoard(run.runDir, 0);
      expect(boardAfterDenied).toHaveLength(boardBefore.length);
      expect(boardAfterDenied.filter((message) => message.from === "monitor")).toEqual([]);
      expect(getMember(run.runDir, "w1").state).toBe(stateBefore);

      // No warnedQuota dedupe leak on denied authority: restore the bound
      // monitor record in the registry (test-only repair) and rerun the same
      // caller key; the authorized scan must still post both quota and error.
      const membersPath = join(run.runDir, "members.json");
      const registryDoc = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
      const registryMembers = registryDoc["members"];
      expect(Array.isArray(registryMembers)).toBe(true);
      const monitorRecord = (registryMembers as Record<string, unknown>[]).find(
        (entry) => entry["name"] === "monitor-1",
      );
      expect(monitorRecord).toBeDefined();
      if (monitorRecord === undefined) throw new Error("monitor-1 record missing");
      monitorRecord["state"] = "waiting";
      delete monitorRecord["killedAt"];
      writeFileSync(membersPath, `${JSON.stringify(registryDoc, null, 2)}\n`, "utf8");

      const allowed = await tool(captured, "monitor_wait").execute(
        { runId: run.runId, timeoutMs: 0 },
        { agent: "monitor", sessionID: "ses-mon" },
      );
      const allowedText = resultText(allowed);
      expect(allowedText.startsWith("ERROR:")).toBe(false);
      const texts = readBoard(run.runDir, 0).map((message) => String(message.text));
      expect(
        texts.some((text) => text.startsWith("@w1 [quota]") && text.includes("declared allowance 5")),
        JSON.stringify(texts),
      ).toBe(true);
      expect(
        texts.some((text) => text.startsWith("@w1 [error]") && text.includes("outcome=error")),
        JSON.stringify(texts),
      ).toBe(true);
      expect(getMember(run.runDir, "w1").state).toBe("error");
    } finally {
      captured.cleanup();
    }
  });
});

describe("#1266 workflow_run releases abandoned waitMsBeforeAsync timer", () => {
  test("short-lived child exits promptly after an inline-completed workflow", () => {
    const pluginPath = fileURLToPath(new URL("../../src/plugin/index.ts", import.meta.url));
    const childScript = `
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const root = mkdtempSync(join(tmpdir(), "tw-r3-p3-wait-"));
try {
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const proj = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(proj, { recursive: true });
  process.env["XDG_DATA_HOME"] = xdg;
  process.env["XDG_CONFIG_HOME"] = cfg;
  const plugin = (await import(${JSON.stringify(pluginPath)})).default;
  const tools = new Map();
  const cleanup = plugin.setup({
    location: { directory: proj },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    tool: {
      transform: (fn) => fn({ namespace() {}, add: (d) => tools.set(d.name, d) }),
      hook: () => ({ dispose() {} }),
    },
    permission: { hook: () => ({ dispose() {} }) },
    session: {},
    model: { list: async () => ({ data: [] }), default: async () => null },
  });
  const start = Date.now();
  const res = await tools.get("workflow_run").execute(
    {
      description: "wait-timer",
      script: JSON.stringify({ steps: [{ log: "hi" }] }),
      waitMsBeforeAsync: 3000,
    },
    { agent: "coordinator", sessionID: "ses_coord" },
  );
  const parsed = JSON.parse(res.content.map((i) => i.text).join("\\n"));
  console.log("RESULT " + JSON.stringify({ status: parsed.status, elapsed: Date.now() - start }));
  cleanup();
} finally {
  rmSync(root, { recursive: true, force: true });
}
`;
    const result = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 1500,
    });
    expect(result.error, `child stderr=${result.stderr}`).toBeUndefined();
    expect(result.status, `child stderr=${result.stderr}`).toBe(0);
    const line = result.stdout
      .split("\n")
      .find((entry) => entry.startsWith("RESULT "));
    expect(line).toBeDefined();
    const parsed = JSON.parse(String(line).slice("RESULT ".length)) as Record<string, unknown>;
    expect(parsed["status"]).toBe("completed");
    expect(Number(parsed["elapsed"])).toBeLessThan(1000);
  });
});

describe("#1268 monitor_wait notice dedupe keys do not collide", () => {
  test("member error with allowance 5 and member 5 with error outcome both notify", async () => {
    const projectDir = freshProjectDir("1268");
    const run = createRun(projectDir, { goal: "warned key collision" });
    addMember(run.runDir, { name: "error", role: "worker", quotaRemaining: 5 });
    bindMemberSession(run.runDir, "error", "ses-error", "worker");
    addMember(run.runDir, { name: "5", role: "worker" });
    bindMemberSession(run.runDir, "5", "ses-5", "worker");
    const captured = setupPlugin(projectDir, {
      get: async (arg?: unknown) => {
        const sid = String(asRecord(arg)["sessionID"] ?? "");
        if (sid === "ses-error") {
          return {
            id: sid,
            outcome: "succeeded",
            tokens: { input: 5, output: 0, reasoning: 0 },
            time: { idle: 1 },
          };
        }
        if (sid === "ses-5") {
          return {
            id: sid,
            outcome: "error",
            tokens: { input: 0, output: 0, reasoning: 0 },
            time: { idle: 1 },
          };
        }
        return { id: sid, outcome: "succeeded", tokens: { input: 0, output: 0, reasoning: 0 } };
      },
    });
    try {
      await tool(captured, "monitor_wait").execute({ runId: run.runId, timeoutMs: 0 }, coordCtx);
      const texts = readBoard(run.runDir, 0).map((message) => String(message.text));
      expect(
        texts.some(
          (text) => text.startsWith("@error [quota]") && text.includes("declared allowance 5"),
        ),
        JSON.stringify(texts),
      ).toBe(true);
      expect(
        texts.some(
          (text) => text.startsWith("@5 [error]") && text.includes("outcome=error"),
        ),
        JSON.stringify(texts),
      ).toBe(true);
      expect(getMember(run.runDir, "5").state).toBe("error");
    } finally {
      captured.cleanup();
    }
  });
});
