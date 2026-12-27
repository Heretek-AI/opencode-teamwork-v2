import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolDefinition,
} from "../../src/plugin/index.ts";

// Regression suite for remediation cycle 2026-12-27-r2, cluster P3 plugin-tools.
// Isolate the XDG store/config before importing core and the plugin.
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-pt-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-pt-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

const core = await import("../../src/core/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const COORD = { agent: "coordinator", sessionID: "ses_coord" };

function freshProjectDir(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-r2-p3-pt-${label}-`));
  tempDirs.push(root);
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return project;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

let sessionSeq = 0;

interface HarnessOptions {
  reply?: string;
  models?: unknown[];
}

interface Harness {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
  logs: string[];
  sessionCalls: Array<{ method: string; arg: unknown }>;
  modelCalls: Array<{ method: string; arg: unknown }>;
  permissionHook?: HookHandler;
  toolBeforeHook?: HookHandler;
}

function setupHarness(projectDir: string, options: HarnessOptions = {}): Harness {
  const tools = new Map<string, ToolDefinition>();
  const logs: string[] = [];
  const sessionCalls: Array<{ method: string; arg: unknown }> = [];
  const modelCalls: Array<{ method: string; arg: unknown }> = [];
  const harness: Harness = {
    tools,
    cleanup: (() => []) as unknown as SetupCleanup,
    logs,
    sessionCalls,
    modelCalls,
  };
  const recordSession = (method: string, arg: unknown): void => {
    sessionCalls.push({ method, arg });
  };
  const recordModel = (method: string, arg: unknown): void => {
    modelCalls.push({ method, arg });
  };
  const session = {
    create: async (arg: unknown) => {
      recordSession("create", arg);
      sessionSeq += 1;
      return { id: `ses_r2p3_${sessionSeq}` };
    },
    prompt: async (arg: unknown) => {
      recordSession("prompt", arg);
      return { id: "msg_r2p3" };
    },
    wait: async (arg: unknown) => {
      recordSession("wait", arg);
      return {};
    },
    get: async (arg: unknown) => {
      recordSession("get", arg);
      const sessionID =
        isRecord(arg) && typeof arg["sessionID"] === "string" ? arg["sessionID"] : "ses_r2p3_get";
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg: unknown) => {
      recordSession("context", arg);
      return [{ role: "assistant", content: options.reply ?? "{}" }];
    },
    interrupt: async (arg: unknown) => {
      recordSession("interrupt", arg);
      return { interrupted: true };
    },
    remove: async (arg: unknown) => {
      recordSession("remove", arg);
      return {};
    },
    switchModel: async (arg: unknown) => {
      recordSession("switchModel", arg);
      return {};
    },
  };
  const model = {
    list: async (arg: unknown) => {
      recordModel("list", arg);
      return {
        data:
          options.models ?? [
            { id: "m", providerID: "p", variants: [] },
          ],
      };
    },
    default: async (arg: unknown) => {
      recordModel("default", arg);
      return { data: { id: "m", providerID: "p" } };
    },
  };
  const ctx = {
    location: { directory: projectDir },
    log: {
      info: (message: string) => logs.push(`info:${message}`),
      warn: (message: string) => logs.push(`warn:${message}`),
      debug: () => {},
      error: () => {},
    },
    tool: {
      transform: (fn: (editor: { namespace: () => void; add: (def: ToolDefinition) => boolean }) => void) => {
        fn({
          namespace: () => {},
          add: (def: ToolDefinition) => {
            tools.set(def.name, def);
            return true;
          },
        });
      },
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") harness.toolBeforeHook = handler;
        return { dispose() {} };
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") harness.permissionHook = handler;
        return { dispose() {} };
      },
    },
    session,
    model,
  } as unknown as PluginContext;
  harness.cleanup = plugin.setup(ctx);
  return harness;
}

function toolText(result: { content?: Array<{ text?: string }> }): string {
  return result.content?.[0]?.text ?? "";
}

function parseToolJson(result: { content?: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(toolText(result)) as Record<string, unknown>;
}

async function runWorkflowSchema(
  projectDir: string,
  schema: unknown,
  reply: string,
): Promise<{ status: string; error: string; result: unknown }> {
  const harness = setupHarness(projectDir, { reply });
  try {
    const workflow = harness.tools.get("workflow_run");
    if (workflow === undefined) throw new Error("workflow_run tool not registered");
    const out = await workflow.execute(
      { description: "schema", script: JSON.stringify({ steps: [{ agent: { prompt: "p", schema } }] }) },
      COORD,
    );
    const parsed = parseToolJson(out);
    const errorObj = isRecord(parsed["error"]) ? parsed["error"] : {};
    return {
      status: typeof parsed["status"] === "string" ? parsed["status"] : "",
      error: typeof errorObj["message"] === "string" ? errorObj["message"] : "",
      result: parsed["result"],
    };
  } finally {
    harness.cleanup();
  }
}

describe("#975 coordinator-record bound session keeps spawn authority in both hooks", () => {
  test("permission.evaluate/tool.execute.before allow and swarm_add succeeds", async () => {
    const projectDir = freshProjectDir("975");
    const harness = setupHarness(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "coordrecord" });
      core.bindMemberSession(run.runDir, "coordinator", "ses_coordrec", "coordinator");
      if (harness.permissionHook === undefined) throw new Error("permission hook not captured");
      if (harness.toolBeforeHook === undefined) throw new Error("tool hook not captured");
      const permEvent: Record<string, unknown> = {
        action: "subagent",
        agent: "coordinator",
        sessionID: "ses_coordrec",
        effect: "allow",
      };
      harness.permissionHook(permEvent);
      const toolEvent: Record<string, unknown> = {
        tool: "task",
        agent: "coordinator",
        sessionID: "ses_coordrec",
        effect: "allow",
      };
      harness.toolBeforeHook(toolEvent);
      expect(permEvent["effect"]).toBe("allow");
      expect(toolEvent["effect"]).toBe("allow");
      const addTool = harness.tools.get("swarm_add");
      if (addTool === undefined) throw new Error("swarm_add tool not registered");
      const addRes = await addTool.execute(
        { runId: run.runId, name: "alice", brief: "hello", model: { id: "m", providerID: "p" } },
        { agent: "coordinator", sessionID: "ses_coordrec" },
      );
      const text = toolText(addRes);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = JSON.parse(text) as { members: Array<{ name: string }> };
      expect(parsed.members[0]?.name).toBe("alice");
    } finally {
      harness.cleanup();
    }
  });
});

describe("#977 late-settling registration dispose failures after cleanup stay silent", () => {
  test("late hook and tool.transform dispose throws are silent and do not mutate notes", async () => {
    const projectDir = freshProjectDir("977");
    const logs: string[] = [];
    let resolvePerm: ((registration: { dispose: () => void }) => void) | undefined;
    let resolveTransform: ((registration: { dispose: () => void }) => void) | undefined;
    let permDisposes = 0;
    let toolDisposes = 0;
    const cleanup = plugin.setup({
      location: { directory: projectDir },
      log: {
        info: () => {},
        warn: (message: string) => logs.push(`warn:${message}`),
      },
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: () => void }) => void) => {
          fn({ namespace: () => {}, add: () => {} });
          return new Promise((resolve) => {
            resolveTransform = resolve as (registration: { dispose: () => void }) => void;
          });
        },
        hook: () => ({ dispose() {} }),
      },
      permission: {
        hook: () =>
          new Promise((resolve) => {
            resolvePerm = resolve as (registration: { dispose: () => void }) => void;
          }),
      },
    } as unknown as PluginContext);
    cleanup();
    resolvePerm?.({
      dispose() {
        permDisposes += 1;
        throw new Error("late perm dispose boom");
      },
    });
    resolveTransform?.({
      dispose() {
        toolDisposes += 1;
        throw new Error("late tool dispose boom");
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(permDisposes).toBe(1);
    expect(toolDisposes).toBe(1);
    expect(logs.filter((line) => line.includes("dispose boom"))).toEqual([]);
    expect(logs.filter((line) => line.includes("dispose failed"))).toEqual([]);
    const notes = cleanup();
    expect(notes.filter((note) => note.includes("dispose failed"))).toEqual([]);
    expect(permDisposes).toBe(1);
    expect(toolDisposes).toBe(1);
  });
});

describe("#978 unsupported $dynamicRef/$recursiveRef fail the finish gate loudly", () => {
  test("dynamicRef and recursiveRef schemas fail while $ref control also fails", async () => {
    const projectDir = freshProjectDir("978");
    const reply = JSON.stringify({ anything: 1 });
    const dynamic = await runWorkflowSchema(projectDir, { $dynamicRef: "#meta" }, reply);
    expect(dynamic.status).toBe("failed");
    expect(dynamic.error).toContain("unsupported JSON Schema keyword $dynamicRef");
    const recursive = await runWorkflowSchema(projectDir, { $recursiveRef: "#" }, reply);
    expect(recursive.status).toBe("failed");
    expect(recursive.error).toContain("unsupported JSON Schema keyword $recursiveRef");
    const control = await runWorkflowSchema(projectDir, { $ref: "#/d" }, reply);
    expect(control.status).toBe("failed");
    expect(control.error).toContain("unsupported JSON Schema keyword $ref");
  });
});

describe("#979 effort-resolved variant respects the 1024-byte persisted model-ref cap", () => {
  test("bound/self swarm_model and swarm_add reject over-cap variants before host calls", async () => {
    const projectDir = freshProjectDir("979");
    const big = "v".repeat(1100);
    const harness = setupHarness(projectDir, {
      models: [
        { id: "old-model", providerID: "old-prov", variants: [{ id: big }] },
        { id: "m", providerID: "p", variants: [{ id: "low" }, { id: big }] },
      ],
    });
    try {
      const run = core.createRun(projectDir, { goal: "g" });
      core.addMember(run.runDir, {
        name: "alice",
        model: { id: "old-model", providerID: "old-prov" },
      });
      core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
      const swarmModel = harness.tools.get("swarm_model");
      const swarmAdd = harness.tools.get("swarm_add");
      if (swarmModel === undefined || swarmAdd === undefined) throw new Error("tools missing");

      const bound = await swarmModel.execute(
        { runId: run.runId, name: "alice", effort: big },
        COORD,
      );
      expect(toolText(bound)).toContain(
        "model.variant must be at most 1024 bytes (persisted JSON string bytes, got 1100)",
      );
      expect(harness.sessionCalls.filter((call) => call.method === "switchModel")).toHaveLength(0);
      expect(core.getMember(run.runDir, "alice").model).toEqual({
        id: "old-model",
        providerID: "old-prov",
      });

      const self = await swarmModel.execute(
        { runId: run.runId, model: { id: "m", providerID: "p" }, effort: big },
        COORD,
      );
      expect(toolText(self)).toContain(
        "model.variant must be at most 1024 bytes (persisted JSON string bytes, got 1100)",
      );
      expect(harness.sessionCalls.filter((call) => call.method === "switchModel")).toHaveLength(0);

      const added = await swarmAdd.execute(
        {
          runId: run.runId,
          name: "bob",
          brief: "hello",
          model: { id: "m", providerID: "p" },
          effort: big,
        },
        COORD,
      );
      expect(toolText(added)).toContain(
        "model.variant must be at most 1024 bytes (persisted JSON string bytes, got 1100)",
      );
      expect(harness.sessionCalls.filter((call) => call.method === "create")).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });
});

describe("#981 tool schema descriptions disclose persisted JSON string byte semantics", () => {
  test("byte-capped schema descriptions say persisted JSON string bytes, not raw UTF-8 bytes", async () => {
    const projectDir = freshProjectDir("981");
    const harness = setupHarness(projectDir);
    try {
      const description = (toolName: string, path: string[]): string => {
        const tool = harness.tools.get(toolName);
        if (tool === undefined) throw new Error(`${toolName} missing`);
        let schema: Record<string, unknown> = tool.input as unknown as Record<string, unknown>;
        for (const segment of path) {
          const properties = schema["properties"] as Record<string, Record<string, unknown>> | undefined;
          const next = properties?.[segment];
          if (next === undefined) throw new Error(`${toolName}.${path.join(".")} missing`);
          schema = next;
        }
        return typeof schema["description"] === "string" ? schema["description"] : "";
      };
      const persistedJsonDescriptions = [
        description("swarm_add", ["model", "id"]),
        description("swarm_add", ["model", "providerID"]),
        description("swarm_add", ["model", "variant"]),
        description("run_create", ["goal"]),
        description("board_post", ["text"]),
        description("swarm_title", ["title"]),
        description("swarm_channel", ["topic"]),
      ];
      for (const text of persistedJsonDescriptions) {
        expect(text).toContain("persisted JSON string bytes");
        expect(text).not.toContain("UTF-8 bytes");
      }
      const utf8Descriptions = [
        description("swarm_prompt", ["text"]),
        description("workflow_run", ["script"]),
      ];
      for (const text of utf8Descriptions) {
        expect(text).toContain("UTF-8 bytes");
        expect(text).not.toContain("persisted JSON string bytes");
      }
      const goalSchema = harness.tools.get("run_create")?.input.properties["goal"];
      expect(goalSchema?.description ?? "").toContain("characters");
      const runCreate = harness.tools.get("run_create");
      if (runCreate === undefined) throw new Error("run_create missing");
      const over = await runCreate.execute({ goal: '"'.repeat(40000) }, COORD);
      expect(toolText(over)).toContain("persisted JSON string bytes, got 80000");
    } finally {
      harness.cleanup();
    }
  });
});

describe("#982 board schemas admit runtime-valid normalized channel and blank member inputs", () => {
  test("board_read.member accepts blank and board_post.channel accepts normalized forms", async () => {
    const projectDir = freshProjectDir("982");
    const harness = setupHarness(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "g" });
      core.createChannel(run.runDir, { name: "extra" });
      const boardRead = harness.tools.get("board_read");
      const boardPost = harness.tools.get("board_post");
      if (boardRead === undefined || boardPost === undefined) throw new Error("board tools missing");
      const memberSchema = boardRead.input.properties["member"];
      expect(memberSchema?.pattern).toBeDefined();
      const memberPattern = new RegExp(memberSchema?.pattern ?? "", "u");
      expect(memberPattern.test("")).toBe(true);
      expect(memberPattern.test("   ")).toBe(true);
      expect(memberPattern.test("alice")).toBe(true);
      expect(memberSchema?.minLength ?? 0).toBe(0);
      for (const member of ["", "   "]) {
        const res = await boardRead.execute(
          { runId: run.runId, member },
          { agent: "coordinator", sessionID: "s1" },
        );
        expect(toolText(res)).toBe("[]");
      }
      const channelSchema = boardPost.input.properties["channel"];
      expect(channelSchema?.pattern).toBeDefined();
      const channelPattern = new RegExp(channelSchema?.pattern ?? "", "u");
      for (const accepted of ["extra", "@#extra", " extra ", " @#extra "]) {
        expect(channelPattern.test(accepted)).toBe(true);
      }
      expect(channelPattern.test("")).toBe(false);
      expect(channelPattern.test("9bad")).toBe(false);
      for (const channel of ["@#extra", " extra "]) {
        const res = await boardPost.execute(
          {
            runId: run.runId,
            from: "coordinator",
            text: "hi",
            channel,
          },
          { agent: "coordinator", sessionID: "s1" },
        );
        expect(parseToolJson(res)["channel"]).toBe("extra");
      }
    } finally {
      harness.cleanup();
    }
  });
});

describe("#996 JSON Schema regexes are Unicode-aware for astral code points", () => {
  test("pattern, patternProperties and propertyNames accept one-code-point emoji", async () => {
    const projectDir = freshProjectDir("996");
    const emoji = JSON.stringify("😀");
    const dot = await runWorkflowSchema(projectDir, { type: "string", pattern: "^.$" }, emoji);
    expect(dot.status).toBe("completed");
    expect(dot.result).toBe("😀");
    const codepoint = await runWorkflowSchema(
      projectDir,
      { type: "string", pattern: "^\\u{1F600}$" },
      emoji,
    );
    expect(codepoint.status).toBe("completed");
    expect(codepoint.result).toBe("😀");
    const patternProps = await runWorkflowSchema(
      projectDir,
      { type: "object", patternProperties: { "^.$": { type: "number" } }, additionalProperties: false },
      JSON.stringify({ "😀": 1 }),
    );
    expect(patternProps.status).toBe("completed");
    expect(patternProps.result).toEqual({ "😀": 1 });
    const propertyNames = await runWorkflowSchema(
      projectDir,
      { type: "object", propertyNames: { pattern: "^.$" } },
      JSON.stringify({ "😀": 1 }),
    );
    expect(propertyNames.status).toBe("completed");
    expect(propertyNames.result).toEqual({ "😀": 1 });
  });
});

describe("#998 unquoted positional args are data, not re-parsed shell syntax", () => {
  test("benign metacharacter arguments allow while real positional mutations still deny", () => {
    const projectDir = freshProjectDir("998");
    const harness = setupHarness(projectDir);
    try {
      if (harness.permissionHook === undefined) throw new Error("permission hook not captured");
      const effectOf = (resources: unknown): string => {
        const event: Record<string, unknown> = {
          agent: "verifier",
          action: "shell",
          tool: "shell",
          resources,
          effect: "allow",
        };
        harness.permissionHook?.(event);
        return typeof event["effect"] === "string" ? event["effect"] : "";
      };
      expect(effectOf("sh -c 'true $1' _ '> out.txt'")).toBe("allow");
      expect(effectOf("sh -c 'true $1' _ '$(sed -i s/a/b/ f)'")).toBe("allow");
      expect(effectOf("sh -c 'true $1' _ 'x; touch pwn'")).toBe("allow");
      expect(effectOf("sh -c 'sed -i s/a/b/ f'")).toBe("deny");
      expect(effectOf("sh -c '$1' _ 'sed -i s/a/b/ f'")).toBe("deny");
      expect(effectOf("sh -c 'eval \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("deny");
    } finally {
      harness.cleanup();
    }
  });
});

describe("#1021 board_wait channel filter uses normalized channel comparison", () => {
  test("stored channel \" @#Ops \" matches a wait on channel ops", async () => {
    const projectDir = freshProjectDir("1021");
    const harness = setupHarness(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "channel filter probe" });
      core.addMember(run.runDir, { name: "alice", role: "worker" });
      writeFileSync(
        join(run.runDir, "board.jsonl"),
        JSON.stringify({
          seq: 1,
          from: "coordinator",
          text: "@alice hi",
          mentions: ["alice"],
          channel: " @#Ops ",
          channels: [],
          kind: "message",
        }) + "\n",
      );
      expect(core.readBoardForChannel(run.runDir, "ops", 0)).toHaveLength(1);
      const callCtx = { sessionID: "sess-alice", agent: "worker" };
      const boardRead = harness.tools.get("board_read");
      const boardWait = harness.tools.get("board_wait");
      if (boardRead === undefined || boardWait === undefined) throw new Error("board tools missing");
      const rd = await boardRead.execute(
        { runId: run.runId, member: "alice", channel: "ops", sinceSeq: 0 },
        callCtx,
      );
      const readMessages = JSON.parse(toolText(rd)) as Array<Record<string, unknown>>;
      expect(readMessages).toHaveLength(1);
      expect(readMessages[0]?.["seq"]).toBe(1);
      const wt = await boardWait.execute(
        { runId: run.runId, member: "alice", channel: "ops", sinceSeq: 0, timeoutMs: 0 },
        callCtx,
      );
      const waited = parseToolJson(wt);
      expect(waited["outcome"]).toBe("wake");
      const messages = waited["messages"] as Array<Record<string, unknown>>;
      expect(messages).toHaveLength(1);
      expect(messages[0]?.["seq"]).toBe(1);
    } finally {
      harness.cleanup();
    }
  });
});

describe("#1090 pre-aborted board_wait does not bind or write a park receipt", () => {
  test("aborted wait leaves member record untouched and a live wait still binds", async () => {
    const projectDir = freshProjectDir("1090");
    const harness = setupHarness(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "abort test" });
      core.addMember(run.runDir, { name: "alice", role: "worker" });
      const before = core.getMember(run.runDir, "alice");
      const boardWait = harness.tools.get("board_wait");
      if (boardWait === undefined) throw new Error("board_wait missing");
      const aborted = await boardWait.execute(
        { runId: run.runId, member: "alice", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_abort", signal: { aborted: true } },
      );
      expect(parseToolJson(aborted)).toEqual({
        outcome: "aborted",
        messages: [],
        headSeq: 0,
      });
      const afterAbort = core.getMember(run.runDir, "alice");
      expect(afterAbort.sessionID).toBe(before.sessionID);
      expect(afterAbort.parkedSinceSeq).toBe(before.parkedSinceSeq);
      expect(afterAbort.state).toBe(before.state);
      const live = await boardWait.execute(
        { runId: run.runId, member: "alice", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "ses_live" },
      );
      expect(parseToolJson(live)["outcome"]).toBe("timeout");
      const afterLive = core.getMember(run.runDir, "alice");
      expect(afterLive.sessionID).toBe("ses_live");
      expect(afterLive.parkedSinceSeq).toBe(0);
    } finally {
      harness.cleanup();
    }
  });
});
