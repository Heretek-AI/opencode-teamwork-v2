// #1311/#1313/#1314/#1315 remediation (Remediation Epic #1324, squad p3-plugin).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

const previousXdg = process.env["XDG_DATA_HOME"];
const previousConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = join(xdgDir, "cfg");

const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function workflowOutcome(result: ToolResult): { status: unknown; name: unknown; message: string } {
  const parsed = JSON.parse(textOf(result)) as unknown;
  if (!isRecord(parsed)) throw new Error("expected JSON object workflow result");
  const error = isRecord(parsed["error"]) ? parsed["error"] : undefined;
  return {
    status: parsed["status"],
    name: error?.["name"],
    message: typeof error?.["message"] === "string" ? error["message"] : "",
  };
}

const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_coord" };

let sessionCounter = 0;

/** Fake-host workflow harness (mirrors plugin-validation setupPlugin). */
function setupWorkflowPlugin(assistantReply: string): { tools: ToolDefinition[]; cleanup: SetupCleanup } {
  const tools: ToolDefinition[] = [];
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async () => {
      sessionCounter += 1;
      return { id: `ses_p3_${sessionCounter}` };
    },
    prompt: async () => ({ id: "msg_p3" }),
    wait: async () => ({}),
    get: async (arg?: unknown) => {
      const input = isRecord(arg) ? arg : {};
      const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : "";
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async () => [{ role: "assistant", content: assistantReply }],
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function agentStepScript(schema: Record<string, unknown>): string {
  return JSON.stringify({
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
}

async function runWorkflowCase(
  assistantReply: string,
  schema: Record<string, unknown>,
  description: string,
): Promise<{ status: unknown; name: unknown; message: string }> {
  const captured = setupWorkflowPlugin(assistantReply);
  try {
    const result = await toolByName(captured.tools, "workflow_run").execute(
      { description, script: agentStepScript(schema) },
      coordCtx,
    );
    return workflowOutcome(result);
  } finally {
    captured.cleanup();
  }
}

// ---------------------------------------------------------------------------
// #1315: contentSchema must fail loudly like $ref.
// ---------------------------------------------------------------------------

describe("#1315 workflow finish gate rejects contentSchema loudly", () => {
  test("assertion contentSchema with violating decoded content fails (unsupported keyword)", async () => {
    const outcome = await runWorkflowCase(
      '"{}"',
      { type: "string", contentMediaType: "application/json", contentSchema: { type: "object", required: ["x"] } },
      "p3-1315-invalid",
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.name).toBe("WorkflowError");
    expect(outcome.message).toContain("unsupported JSON Schema keyword");
    expect(outcome.message).toContain("contentSchema");
  });

  test("malformed contentSchema: 7 fails loudly instead of completing", async () => {
    const outcome = await runWorkflowCase('"hi"', { type: "string", contentSchema: 7 }, "p3-1315-malformed");
    expect(outcome.status).toBe("failed");
    expect(outcome.name).toBe("WorkflowError");
    expect(outcome.message).toContain("unsupported JSON Schema keyword");
    expect(outcome.message).toContain("contentSchema");
  });

  test("nested contentSchema under properties fails loudly", async () => {
    const outcome = await runWorkflowCase(
      "{}",
      { properties: { a: { contentSchema: { type: "object", required: ["x"] } } } },
      "p3-1315-nested",
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.name).toBe("WorkflowError");
    expect(outcome.message).toContain("unsupported JSON Schema keyword");
    expect(outcome.message).toContain("contentSchema");
  });

  test("controls: root $ref still fails, valid schema and annotation-only siblings still complete", async () => {
    const refOutcome = await runWorkflowCase("{}", { $ref: "#/d" }, "p3-1315-control-ref");
    expect(refOutcome.status).toBe("failed");
    expect(refOutcome.message).toContain("unsupported JSON Schema keyword");
    expect(refOutcome.message).toContain("$ref");

    const valid = await runWorkflowCase("{}", { type: "object", title: "t" }, "p3-1315-control-valid");
    expect(valid.status).toBe("completed");

    const annotations = await runWorkflowCase(
      '"hi"',
      { type: "string", contentMediaType: "application/json", contentEncoding: "base64" },
      "p3-1315-control-annotations",
    );
    expect(annotations.status).toBe("completed");
  });
});

// ---------------------------------------------------------------------------
// #1314: hook handlers are inert after cleanup.
// ---------------------------------------------------------------------------

interface LogRecorder {
  logs: string[];
  log: { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };
}

function createLogRecorder(): LogRecorder {
  const logs: string[] = [];
  return {
    logs,
    log: {
      info: (m: string) => logs.push(`INFO:${m}`),
      warn: (m: string) => logs.push(`WARN:${m}`),
      error: (m: string) => logs.push(`ERROR:${m}`),
    },
  };
}

describe("#1314 hook handlers are inert after cleanup", () => {
  test("permission handler denies pre-cleanup but does not mutate event/notes/logs post-cleanup", async () => {
    const recorder = createLogRecorder();
    let handler: HookHandler | null = null;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: {
        hook: (_name: string, h: HookHandler) => {
          handler = h;
          return { dispose: () => {} };
        },
      },
    } as unknown as PluginContext);
    await sleep(10);
    expect(handler).not.toBeNull();

    // Normal path unchanged: deny still works pre-cleanup.
    const liveEvent: Record<string, unknown> = { agent: "narrator", action: "shell", resources: ["echo hi"] };
    handler!(liveEvent);
    expect(liveEvent["effect"]).toBe("deny");
    expect(liveEvent["denied"]).toBe(true);

    const notesAtCleanup = cleanup();
    const logsAtCleanup = recorder.logs.length;

    const staleEvent: Record<string, unknown> = { agent: "narrator", action: "shell", resources: ["echo hi"] };
    handler!(staleEvent);
    expect(staleEvent["effect"]).toBeUndefined();
    expect(staleEvent["denied"]).toBeUndefined();
    expect(recorder.logs.length).toBe(logsAtCleanup);

    const notesSecondCall = cleanup();
    const denyNotesAfter = notesSecondCall.filter((n) => n.includes("deny marked"));
    const denyNotesAtCleanup = notesAtCleanup.filter((n) => n.includes("deny marked"));
    expect(denyNotesAfter).toEqual(denyNotesAtCleanup);
  });

  test("tool.execute.before handler denies pre-cleanup but is inert post-cleanup (no WARN)", async () => {
    const recorder = createLogRecorder();
    let handler: HookHandler | null = null;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return { dispose: () => {} };
        },
        hook: (name: string, h: HookHandler) => {
          if (name === "execute.before") handler = h;
          return { dispose: () => {} };
        },
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    await sleep(10);
    expect(handler).not.toBeNull();

    const liveEvent: Record<string, unknown> = { tool: "view_write", agent: "worker" };
    handler!(liveEvent);
    expect(liveEvent["effect"]).toBe("deny");

    cleanup();
    const logsAtCleanup = recorder.logs.length;
    const staleEvent: Record<string, unknown> = { tool: "view_write", agent: "worker" };
    handler!(staleEvent);
    expect(staleEvent["effect"]).toBeUndefined();
    expect(staleEvent["denied"]).toBeUndefined();
    expect(recorder.logs.length).toBe(logsAtCleanup);
    const notesSecondCall = cleanup();
    expect(notesSecondCall.some((n) => n.includes("view_write requires"))).toBe(true);
    const denyMarkedCount = notesSecondCall.filter((n) => n.includes("deny marked unverified")).length;
    expect(denyMarkedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// #1313: throwing then/dispose getters must not register false success.
// ---------------------------------------------------------------------------

function hostileGetter(key: string, message: string): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, key, {
    get(): never {
      throw new Error(message);
    },
  });
  return obj;
}

describe("#1313 throwing then/dispose getters fail closed", () => {
  test("throwing then getter on permission registrar advances fallback and WARNs, never falsely registers", async () => {
    const recorder = createLogRecorder();
    const genericCalls: string[] = [];
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => hostileGetter("then", "then-getter-boom") },
      hook: (name: string) => {
        genericCalls.push(name);
        return { dispose: () => {} };
      },
    } as unknown as PluginContext);
    try {
      await sleep(30);
      expect(genericCalls).toContain("evaluate");
      expect(recorder.logs.some((l) => l.startsWith("WARN:") && l.includes("hook registration failed"))).toBe(true);
      expect(recorder.logs.some((l) => l.includes("then-getter-boom"))).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("throwing then getter on editor.add degrades loudly (19 degraded notes, no success line)", async () => {
    const recorder = createLogRecorder();
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => hostileGetter("then", "then-getter-boom") });
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    let notes: string[] = [];
    try {
      await sleep(30);
      expect(recorder.logs.some((l) => l.includes("registered 26 tools"))).toBe(false);
      expect(
        recorder.logs.some(
          (l) => l.startsWith("WARN:") && l.includes("tool registration degraded") && l.includes("editor.add(ping) failed"),
        ),
      ).toBe(true);
      expect(recorder.logs.some((l) => l.includes("then-getter-boom"))).toBe(true);
    } finally {
      notes = cleanup();
    }
    expect(notes.filter((n) => n.includes("tool registration degraded: editor.add("))).toHaveLength(26);
  });

  test("throwing dispose getter on hook registration surfaces a loud dispose failure", async () => {
    const recorder = createLogRecorder();
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => hostileGetter("dispose", "dispose-getter-boom") },
    } as unknown as PluginContext);
    let notes: string[] = [];
    try {
      await sleep(20);
      expect(recorder.logs.some((l) => l.startsWith("WARN:") && l.includes("dispose"))).toBe(true);
      expect(recorder.logs.some((l) => l.includes("dispose-getter-boom"))).toBe(true);
    } finally {
      notes = cleanup();
    }
    expect(notes.some((n) => n.includes("dispose") && n.includes("dispose-getter-boom"))).toBe(true);
  });

  test("throwing then getter on tool.transform return records a degraded failure", async () => {
    const recorder = createLogRecorder();
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return hostileGetter("then", "then-getter-boom");
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    let notes: string[] = [];
    try {
      await sleep(30);
      expect(recorder.logs.some((l) => l.includes("tool.transform failed") && l.includes("then-getter-boom"))).toBe(true);
    } finally {
      notes = cleanup();
    }
    expect(notes.some((n) => n.includes("tool.transform failed") && n.includes("then-getter-boom"))).toBe(true);
  });

  test("throwing dispose getter on tool.transform return surfaces a loud dispose failure", async () => {
    const recorder = createLogRecorder();
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return hostileGetter("dispose", "dispose-getter-boom");
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    let notes: string[] = [];
    try {
      await sleep(20);
      expect(recorder.logs.some((l) => l.startsWith("WARN:") && l.includes("dispose") && l.includes("dispose-getter-boom"))).toBe(true);
    } finally {
      notes = cleanup();
    }
    expect(notes.some((n) => n.includes("dispose") && n.includes("dispose-getter-boom"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #1311: async editor.add cross-fire rollback race.
// ---------------------------------------------------------------------------

describe("#1311 async editor.add cross-fire rollback race", () => {
  test("late fire1 rejections do not prune fire2 re-registrations or emit false degraded WARN", async () => {
    const recorder = createLogRecorder();
    let savedCb: ((editor: ToolEditor) => void) | null = null;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          savedCb = fn;
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    expect(savedCb).not.toBeNull();

    const rejecters: Array<(err: Error) => void> = [];
    savedCb!({
      namespace: () => {},
      add: () =>
        new Promise((_resolve, reject) => {
          rejecters.push(reject as (err: Error) => void);
        }),
    });
    savedCb!({
      namespace: () => {},
      add: () => true,
    });
    await sleep(20);
    expect(recorder.logs.some((l) => l.includes("registered 26 tools"))).toBe(true);

    for (const rej of rejecters) rej(new Error("fire1-add-reject"));
    await sleep(40);

    expect(recorder.logs.some((l) => l.includes("tool registration degraded"))).toBe(false);
    const notes = cleanup();
    expect(notes.filter((n) => n.includes("tool registration degraded"))).toHaveLength(0);
  });

  test("CR: both overlapping fires rejecting still degrades and prunes (no phantom dispatch)", async () => {
    const recorder = createLogRecorder();
    let savedCb: ((editor: ToolEditor) => void) | null = null;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          savedCb = fn;
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    expect(savedCb).not.toBeNull();
    const rejecters: Array<(err: Error) => void> = [];
    const pendingEditor = {
      namespace: () => {},
      add: () =>
        new Promise((_resolve, reject) => {
          rejecters.push(reject as (err: Error) => void);
        }),
    } as unknown as ToolEditor;
    savedCb!(pendingEditor);
    savedCb!(pendingEditor);
    await sleep(20);
    for (const rej of rejecters) rej(new Error("both-fires-reject"));
    await sleep(40);
    expect(recorder.logs.some((l) => l.startsWith("INFO:") && l.includes("registered 26 tools"))).toBe(false);
    expect(recorder.logs.some((l) => l.includes("tool registration degraded"))).toBe(true);
    expect(recorder.logs.some((l) => l.includes("(registered 0 tools)"))).toBe(true);
    const notes = cleanup();
    expect(notes.filter((n) => n.includes("tool registration degraded: editor.add(")).length).toBeGreaterThan(0);
  });

  test("CR: duplicate-only rollback removes only its own fire's notes", async () => {
    const recorder = createLogRecorder();
    let savedCb: ((editor: ToolEditor) => void) | null = null;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          savedCb = fn;
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    expect(savedCb).not.toBeNull();
    // Fire 1: pending adds (reject later, after fire 2 confirms).
    const rejecters: Array<(err: Error) => void> = [];
    savedCb!({
      namespace: () => {},
      add: () =>
        new Promise((_resolve, reject) => {
          rejecters.push(reject as (err: Error) => void);
        }),
    } as unknown as ToolEditor);
    // Fire 2: namespace fails (real degradation note must survive).
    savedCb!({
      namespace: () => {
        throw new Error("ns-boom");
      },
      add: () => true,
    } as unknown as ToolEditor);
    await sleep(20);
    for (const rej of rejecters) rej(new Error("late-fire1-reject"));
    await sleep(40);
    const notes = cleanup();
    expect(notes.some((n) => n.includes("editor.namespace failed") && n.includes("ns-boom"))).toBe(true);
  });

  test("control: single-fire async add rejections still degrade loudly", async () => {
    const recorder = createLogRecorder();
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: recorder.log,
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn({ namespace: () => {}, add: () => Promise.reject(new Error("add-reject")) });
          return { dispose: () => {} };
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as unknown as PluginContext);
    let notes: string[] = [];
    try {
      await sleep(40);
      expect(recorder.logs.some((l) => l.includes("registered 26 tools"))).toBe(false);
      expect(recorder.logs.some((l) => l.includes("tool registration degraded"))).toBe(true);
    } finally {
      notes = cleanup();
    }
    expect(notes.filter((n) => n.includes("tool registration degraded: editor.add("))).toHaveLength(26);
  });
});
