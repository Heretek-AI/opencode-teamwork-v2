import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// 2026-12-27 R3 cluster P3 plugin-tools:
// #1119 board_read/board_wait channel filter normalization parity
// #1129 swarm_add bound-resume explicit role/model/effort conflicts
// #1131 swarm_kill clears workflow session tracking after confirmed remove
// #1135 sharded group addressing for swarm_kill/swarm_model (base name, all)
// #1136 swarm_add/swarm_model model selector strings
// #1137 swarm_add rejects standing-role/shard names and role coordinator
// #1138 swarm_title rolls back / preflights board append failures
// #1156 swarm_add.channels maxItems 64 + bounded O(n) validation
// #1158 swarm_status escapes control chars from host session.get model metadata
// #1160 board_read limit/seqs/since/status parameters and default limit
// #1270 board_post/board_wait do not persist binding/receipt on board failure
// #1267 (already fixed by P2 #1128) guard: no side effects on unknown channel

const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p3-pt-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-r3-p3-pt-config-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;

const tempDirs: string[] = [];
const cleanups: SetupCleanup[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

const COORD: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord" };

function freshProjectDir(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-r3-p3-pt-${label}-`));
  tempDirs.push(root);
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  return project;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJson(result: ToolResult): Record<string, unknown> {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

function parseArray(result: ToolResult): unknown[] {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  const parsed: unknown = JSON.parse(text);
  expect(Array.isArray(parsed)).toBe(true);
  return parsed as unknown[];
}

function hasControlChars(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface Tracker {
  created: string[];
  prompts: Array<{ sessionID: string; text: string }>;
  removed: string[];
  switches: Array<{ sessionID: string; model: unknown }>;
  warnings: string[];
}

interface HarnessOptions {
  models?: unknown[];
  modelDefault?: unknown;
  session?: Record<string, HostFn>;
  model?: Record<string, HostFn>;
}

interface Harness {
  tools: Map<string, ToolDefinition>;
  tracker: Tracker;
}

let sessionSeq = 0;

function setupPlugin(projectDir: string, options: HarnessOptions = {}): Harness {
  const tools = new Map<string, ToolDefinition>();
  const tracker: Tracker = {
    created: [],
    prompts: [],
    removed: [],
    switches: [],
    warnings: [],
  };
  const session: Record<string, HostFn> = {
    create: async () => {
      sessionSeq += 1;
      const id = `ses_${sessionSeq}`;
      tracker.created.push(id);
      return { id };
    },
    prompt: async (arg?: unknown) => {
      const record = asRecord(arg);
      tracker.prompts.push({
        sessionID: String(record["sessionID"] ?? ""),
        text: String(record["text"] ?? ""),
      });
      return {};
    },
    wait: async () => ({}),
    get: async (arg?: unknown) => ({
      id: String(asRecord(arg)["sessionID"] ?? ""),
      model: { id: "m", providerID: "p" },
      outcome: "succeeded",
      tokens: { input: 0, output: 0, reasoning: 0 },
      time: { busy: false, idle: true },
    }),
    context: async () => [],
    interrupt: async () => ({ interrupted: true }),
    remove: async (arg?: unknown) => {
      tracker.removed.push(String(asRecord(arg)["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      const record = asRecord(arg);
      tracker.switches.push({
        sessionID: String(record["sessionID"] ?? ""),
        model: record["model"],
      });
      return {};
    },
  };
  for (const [key, fn] of Object.entries(options.session ?? {})) session[key] = fn;
  const model: Record<string, HostFn> = {
    list: async () => ({
      data: options.models ?? [{ id: "m", providerID: "p", variants: [{ id: "high" }] }],
    }),
    default: async () => options.modelDefault ?? ({ data: { id: "m", providerID: "p" } }),
  };
  for (const [key, fn] of Object.entries(options.model ?? {})) model[key] = fn;
  const ctx: PluginContext = {
    location: { directory: projectDir },
    log: {
      info: () => {},
      warn: (...args: unknown[]) => {
        tracker.warnings.push(args.map((arg) => String(arg)).join(" "));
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
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  cleanups.push(cleanup);
  return { tools, tracker };
}

function tool(harness: Harness, name: string): ToolDefinition {
  const found = harness.tools.get(name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found;
}

async function addMemberViaTool(
  harness: Harness,
  runDir: string,
  runId: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return await tool(harness, "swarm_add").execute({ runId, ...args }, COORD);
}

describe("#1119 board_read/board_wait channel filter normalization parity", () => {
  test("board_read and board_wait accept #ops and @@#ops spellings core/CLI accept", async () => {
    const projectDir = freshProjectDir("1119");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { runId: "run-chan", goal: "channel parity" });
    core.createChannel(run.runDir, { name: "ops" });
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "hello ops", channel: "ops" });
    core.addMember(run.runDir, { name: "alice", role: "worker" });
    const read = tool(harness, "board_read");
    for (const spelling of ["ops", "OPS", "@#ops", "#ops", "@@#ops"]) {
      const result = await read.execute({ runId: run.runId, sinceSeq: 0, channel: spelling }, COORD);
      const messages = parseArray(result);
      expect(messages).toHaveLength(1);
      expect(asRecord(messages[0])["text"]).toBe("hello ops");
    }
    const wait = tool(harness, "board_wait");
    for (const spelling of ["#ops", "@@#ops"]) {
      const result = await wait.execute(
        { runId: run.runId, member: "alice", sinceSeq: 2, timeoutMs: 0, channel: spelling },
        COORD,
      );
      const payload = parseJson(result);
      expect(payload["outcome"]).toBe("timeout");
      const readBack = parseArray(
        await read.execute({ runId: run.runId, sinceSeq: 0, channel: spelling }, COORD),
      );
      expect(readBack).toHaveLength(1);
    }
  });
});

describe("#1129 swarm_add bound-resume explicit role/model/effort conflicts", () => {
  test("bound member refuses conflicting role/model/effort or applies no silent drop", async () => {
    const projectDir = freshProjectDir("1129");
    const harness = setupPlugin(projectDir, {
      modelDefault: null,
      session: {
        get: async () => ({ outcome: "succeeded", tokens: {} }),
      },
    });
    const run = core.createRun(projectDir, { goal: "bound resume" });

    parseJson(await addMemberViaTool(harness, run.runDir, run.runId, { name: "dave", brief: "hi" }));
    const dave = core.getMember(run.runDir, "dave");
    expect(dave.role).toBe("worker");
    expect(dave.model).toBeNull();

    const roleConflict = await addMemberViaTool(harness, run.runDir, run.runId, {
      name: "dave",
      brief: "hi",
      role: "monitor",
    });
    const roleText = textOf(roleConflict);
    expect(roleText.startsWith("ERROR:")).toBe(true);
    expect(roleText).toContain("role conflict");
    expect(roleText).toContain("worker");
    expect(roleText).toContain("monitor");
    expect(core.getMember(run.runDir, "dave").role).toBe("worker");

    // Idempotent same-role retry remains success.
    const sameRole = parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "dave",
        brief: "hi",
        role: "worker",
      }),
    );
    expect(asRecord((sameRole["members"] as unknown[])[0])["resumed"]).toBe(true);

    // Explicit model change on bound resume is APPLIED (switchModel + registry).
    const modelChange = parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "dave",
        brief: "hi",
        model: { id: "m2", providerID: "p2" },
      }),
    );
    const daveMember = asRecord((modelChange["members"] as unknown[])[0]);
    expect(daveMember["resumed"]).toBe(true);
    expect(daveMember["model"]).toEqual({ id: "m2", providerID: "p2" });
    expect(core.getMember(run.runDir, "dave").model).toEqual({ id: "m2", providerID: "p2" });
    const daveSession = core.getMember(run.runDir, "dave").sessionID;
    expect(harness.tracker.switches).toEqual([
      { sessionID: daveSession ?? "", model: { id: "m2", providerID: "p2" } },
    ]);

    // Identical retry does not re-switch.
    const sameModel = parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "dave",
        brief: "hi",
        model: { id: "m2", providerID: "p2" },
      }),
    );
    expect(asRecord((sameModel["members"] as unknown[])[0])["resumed"]).toBe(true);
    expect(harness.tracker.switches).toHaveLength(1);

    // Explicit effort change on bound resume is APPLIED to the stored model.
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "frank",
        brief: "hi",
        model: { id: "m", providerID: "p" },
      }),
    );
    expect(core.getMember(run.runDir, "frank").model).toEqual({ id: "m", providerID: "p" });
    harness.tracker.switches.length = 0;
    const effortChange = parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "frank",
        brief: "hi",
        effort: "high",
      }),
    );
    const frankMember = asRecord((effortChange["members"] as unknown[])[0]);
    expect(frankMember["resumed"]).toBe(true);
    expect(frankMember["model"]).toEqual({ id: "m", providerID: "p", variant: "high" });
    expect(core.getMember(run.runDir, "frank").model).toEqual({
      id: "m",
      providerID: "p",
      variant: "high",
    });
    expect(harness.tracker.switches).toEqual([
      { sessionID: core.getMember(run.runDir, "frank").sessionID ?? "", model: { id: "m", providerID: "p", variant: "high" } },
    ]);
  });
});

describe("#1131 swarm_kill clears workflow session tracking", () => {
  test("workflow settle does not re-remove a session killed inside the workflow", async () => {
    const projectDir = freshProjectDir("1131");
    const live = new Set<string>();
    const removeCalls: string[] = [];
    let counter = 0;
    const harness = setupPlugin(projectDir, {
      session: {
        create: async () => {
          counter += 1;
          const id = `ses_${counter}`;
          live.add(id);
          return { id };
        },
        remove: async (arg?: unknown) => {
          const sessionID = String(asRecord(arg)["sessionID"] ?? "");
          if (!live.has(sessionID)) {
            removeCalls.push(`${sessionID}:404`);
            throw new Error(`404 Not Found: ${sessionID}`);
          }
          live.delete(sessionID);
          removeCalls.push(`${sessionID}:ok`);
          return {};
        },
      },
    });
    const run = core.createRun(projectDir, { goal: "swarm kill inside workflow" });
    const spec = {
      steps: [
        { call: ["swarm_add", { runId: run.runId, name: "alice", brief: "do work" }] },
        { call: ["swarm_kill", { runId: run.runId, name: "alice" }] },
      ],
    };
    const out = parseJson(
      await tool(harness, "workflow_run").execute(
        { description: "add then kill", runId: run.runId, script: JSON.stringify(spec) },
        COORD,
      ),
    );
    expect(out["status"]).toBe("completed");
    expect(removeCalls).toEqual(["ses_1:ok"]);
    expect(harness.tracker.warnings.filter((line) => line.includes("cleanup remove"))).toEqual([]);
    const retry = parseJson(
      await tool(harness, "workflow_status").execute(
        { workflowId: String(out["workflowId"]), cancel: true },
        COORD,
      ),
    );
    expect(retry["status"]).toBe("completed");
    expect(removeCalls).toEqual(["ses_1:ok"]);
    expect(harness.tracker.warnings.filter((line) => line.includes("404"))).toEqual([]);
  });
});

describe("#1135 sharded group addressing for swarm_kill/swarm_model", () => {
  test("swarm_kill base name kills every shard in the group", async () => {
    const projectDir = freshProjectDir("1135-kill");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "group kill" });
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "grp",
        brief: "shared",
        tasks: ["slice one", "slice two"],
      }),
    );
    expect(core.listMembers(run.runDir).map((member) => member.name)).toEqual([
      "coordinator",
      "grp-1",
      "grp-2",
    ]);
    const kill = parseJson(
      await tool(harness, "swarm_kill").execute({ runId: run.runId, name: "grp" }, COORD),
    );
    expect(kill["outcome"]).toBe("killed");
    expect(kill["name"]).toBe("grp");
    const killedMembers = kill["members"];
    expect(Array.isArray(killedMembers)).toBe(true);
    expect((killedMembers as unknown[]).length).toBe(2);
    expect(core.getMember(run.runDir, "grp-1").state).toBe("killed");
    expect(core.getMember(run.runDir, "grp-2").state).toBe("killed");
    expect(harness.tracker.removed).toHaveLength(2);
  });

  test("swarm_model base name switches every group shard, all switches live workers", async () => {
    const projectDir = freshProjectDir("1135-model");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "group model" });
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "grp",
        brief: "shared",
        tasks: ["slice one", "slice two"],
      }),
    );
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "solo",
        brief: "solo",
        model: { id: "m", providerID: "p" },
      }),
    );
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "dead",
        brief: "dead",
        model: { id: "m", providerID: "p" },
      }),
    );
    core.markMemberKilled(run.runDir, "dead");
    const targetModel = { id: "m2", providerID: "p2" };

    const groupResult = parseJson(
      await tool(harness, "swarm_model").execute(
        { runId: run.runId, name: "grp", model: targetModel },
        COORD,
      ),
    );
    expect(groupResult["switched"]).toBe("grp");
    expect(core.getMember(run.runDir, "grp-1").model).toEqual(targetModel);
    expect(core.getMember(run.runDir, "grp-2").model).toEqual(targetModel);
    expect(core.getMember(run.runDir, "solo").model).not.toEqual(targetModel);

    harness.tracker.switches.length = 0;
    const allResult = parseJson(
      await tool(harness, "swarm_model").execute(
        { runId: run.runId, name: "all", model: { id: "m3", providerID: "p3" } },
        COORD,
      ),
    );
    expect(allResult["switched"]).toBe("all");
    const allModel = { id: "m3", providerID: "p3" };
    expect(core.getMember(run.runDir, "grp-1").model).toEqual(allModel);
    expect(core.getMember(run.runDir, "grp-2").model).toEqual(allModel);
    expect(core.getMember(run.runDir, "solo").model).toEqual(allModel);
    expect(core.getMember(run.runDir, "dead").model).not.toEqual(allModel);
    expect(core.getMember(run.runDir, "coordinator").model).toBeNull();
    expect(harness.tracker.switches.map((call) => call.sessionID).sort()).toEqual(
      [
        core.getMember(run.runDir, "grp-1").sessionID ?? "",
        core.getMember(run.runDir, "grp-2").sessionID ?? "",
        core.getMember(run.runDir, "solo").sessionID ?? "",
      ].sort(),
    );
  });
});

describe("#1136 swarm_add/swarm_model accept model selector strings", () => {
  test("string model ids/display names resolve against live ctx.model.list", async () => {
    const projectDir = freshProjectDir("1136");
    const models = [
      {
        id: "gemini-helium-medium",
        providerID: "google",
        name: "Gemini Helium Medium",
        variants: [{ id: "high" }],
      },
      {
        id: "gemini-other",
        providerID: "google",
        displayName: "Other Display",
        variants: [],
      },
    ];
    const harness = setupPlugin(projectDir, { models });
    const run = core.createRun(projectDir, { goal: "model strings" });
    const add = tool(harness, "swarm_add");
    const modelProp = add.input.properties["model"];
    const modelType = modelProp?.["type"];
    expect(
      modelType === "string" || (Array.isArray(modelType) && modelType.includes("string")),
    ).toBe(true);

    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "alpha",
        brief: "work",
        model: "gemini-helium-medium",
      }),
    );
    expect(core.getMember(run.runDir, "alpha").model).toEqual({
      id: "gemini-helium-medium",
      providerID: "google",
    });

    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "beta",
        brief: "work",
        model: "Other Display",
      }),
    );
    expect(core.getMember(run.runDir, "beta").model).toEqual({
      id: "gemini-other",
      providerID: "google",
    });
    const creates = harness.tracker.created;
    expect(creates.length).toBe(2);

    const switched = parseJson(
      await tool(harness, "swarm_model").execute(
        { runId: run.runId, name: "alpha", model: "Gemini Helium Medium" },
        COORD,
      ),
    );
    expect(switched["switched"]).toBe("alpha");
    expect(switched["model"]).toEqual({ id: "gemini-helium-medium", providerID: "google" });
    expect(harness.tracker.switches.slice(-1)).toEqual([
      {
        sessionID: core.getMember(run.runDir, "alpha").sessionID ?? "",
        model: { id: "gemini-helium-medium", providerID: "google" },
      },
    ]);

    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "gamma",
        brief: "work",
        model: "gemini-helium-medium",
        effort: "high",
      }),
    );
    expect(core.getMember(run.runDir, "gamma").model).toEqual({
      id: "gemini-helium-medium",
      providerID: "google",
      variant: "high",
    });

    const unknown = await addMemberViaTool(harness, run.runDir, run.runId, {
      name: "delta",
      brief: "work",
      model: "not-a-listed-model",
    });
    expect(textOf(unknown).startsWith("ERROR:")).toBe(true);
    expect(harness.tracker.created.length).toBe(3);
  });
});

describe("#1137 swarm_add standing-role/shard names and role coordinator", () => {
  test("refuses unusable standing-role/shard names and coordinator role with zero side effects", async () => {
    const projectDir = freshProjectDir("1137");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "standing names" });
    for (const [name, role] of [
      ["narrator-1", "worker"],
      ["monitor-1", "worker"],
      ["verifier-1", "worker"],
    ] as Array<[string, string]>) {
      const result = await addMemberViaTool(harness, run.runDir, run.runId, {
        name,
        brief: "work",
        role,
      });
      const text = textOf(result);
      expect(text.startsWith("ERROR:")).toBe(true);
    }
    expect(harness.tracker.created).toEqual([]);
    expect(core.listMembers(run.runDir).map((member) => member.name)).toEqual(["coordinator"]);

    // Wire-consistently control: coordinator-role under a non-reserved name
    // stays creatable (existing spawn-denial contract) and can post/wait as
    // its own member name.
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "deputy",
        brief: "lead work",
        role: "coordinator",
      }),
    );
    const deputy = core.getMember(run.runDir, "deputy");
    const deputyCtx = { agent: deputy.agent, sessionID: deputy.sessionID };
    expect(textOf(await tool(harness, "board_post").execute({ runId: run.runId, from: "deputy", text: "hi" }, deputyCtx)).startsWith("ERROR:")).toBe(false);
    expect(parseJson(await tool(harness, "board_wait").execute({ runId: run.runId, member: "deputy", sinceSeq: 0, timeoutMs: 0 }, deputyCtx))["outcome"]).toBe("wake");

    // Controls: standing roles under consistent identities still succeed.
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "narr",
        brief: "refresh view",
        role: "narrator",
      }),
    );
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "verifier-1",
        brief: "run tests",
        role: "verifier",
      }),
    );
    parseJson(
      await addMemberViaTool(harness, run.runDir, run.runId, {
        name: "monitor",
        brief: "watch stalls",
        role: "monitor",
      }),
    );
    expect(harness.tracker.created.length).toBe(4);
  });
});

describe("#1138 swarm_title failure does not leave partial run.json title", () => {
  test("corrupt board leaves previous/unset run.json title unchanged", async () => {
    const projectDir = freshProjectDir("1138");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "title partial" });
    parseJson(
      await tool(harness, "swarm_title").execute({ runId: run.runId, title: "old-title" }, COORD),
    );
    writeFileSync(join(run.runDir, "board.jsonl"), "not-json-garbage\n");
    const result = await tool(harness, "swarm_title").execute(
      { runId: run.runId, title: "new-title-after-board-failure" },
      COORD,
    );
    const text = textOf(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text).toContain("invalid JSON on board line 1");
    expect(core.loadRun(run.runDir).title).toBe("old-title");

    const fresh = core.createRun(projectDir, { goal: "title unset partial" });
    writeFileSync(join(fresh.runDir, "board.jsonl"), "not-json-garbage\n");
    const freshResult = await tool(harness, "swarm_title").execute(
      { runId: fresh.runId, title: "unset-title-after-failure" },
      COORD,
    );
    expect(textOf(freshResult).startsWith("ERROR:")).toBe(true);
    expect(core.loadRun(fresh.runDir).title).toBeUndefined();
  });
});

describe("#1156 swarm_add.channels schema cap and bounded validation", () => {
  test("schema declares maxItems 64 and over-cap arrays fail before dedupe in O(n)", async () => {
    const projectDir = freshProjectDir("1156");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "channels cap" });
    const add = tool(harness, "swarm_add");
    expect(add.input.properties["channels"]?.maxItems).toBe(64);

    const many = Array.from({ length: 65 }, (_, index) => `chan${String(index).padStart(2, "0")}`);
    const cap = await add.execute(
      {
        runId: run.runId,
        name: "dave",
        brief: "hi",
        model: { id: "m", providerID: "p" },
        channels: many,
      },
      COORD,
    );
    const capText = textOf(cap);
    expect(capText.startsWith("ERROR:")).toBe(true);
    expect(capText).toContain("at most 64 channels (got 65)");
    expect(capText).not.toContain("addMember step failed");
    expect(harness.tracker.created).toEqual([]);

    const duplicated = Array.from({ length: 65 }, () => "chan00");
    const dupText = textOf(
      await add.execute(
        {
          runId: run.runId,
          name: "dave",
          brief: "hi",
          model: { id: "m", providerID: "p" },
          channels: duplicated,
        },
        COORD,
      ),
    );
    expect(dupText).toContain("at most 64 channels (got 65)");

    const huge = Array.from({ length: 50000 }, (_, index) => `c${String(index).padStart(6, "0")}`);
    const start = performance.now();
    const hugeResult = await add.execute(
      {
        runId: run.runId,
        name: "load",
        brief: "hi",
        model: { id: "m", providerID: "p" },
        channels: huge,
      },
      COORD,
    );
    const elapsed = performance.now() - start;
    expect(textOf(hugeResult)).toContain("at most 64 channels (got 50000)");
    expect(elapsed).toBeLessThan(800);
    expect(harness.tracker.created).toEqual([]);
  });
});

describe("#1158 swarm_status escapes host model metadata control chars", () => {
  test("member line escapes ESC/C1 from session.get model id", async () => {
    const projectDir = freshProjectDir("1158");
    const hostModel = { id: "host\u001b[2Jmodel\u0085next", providerID: "p" };
    const harness = setupPlugin(projectDir, {
      session: {
        get: async (arg?: unknown) => ({
          id: asRecord(arg)["sessionID"],
          agent: "worker",
          model: hostModel,
          tokens: {},
          outcome: "succeeded",
          time: { idle: 1 },
        }),
      },
    });
    const run = core.createRun(projectDir, { goal: "status controls" });
    core.addMember(run.runDir, { name: "alice", role: "worker" });
    core.bindMemberSession(run.runDir, "alice", "ses_alice", "worker");
    const result = await tool(harness, "swarm_status").execute({ runId: run.runId }, COORD);
    const line = textOf(result)
      .split("\n")
      .find((entry) => entry.startsWith("alice "));
    expect(line).toBeDefined();
    expect(hasControlChars(line ?? "")).toBe(false);
    expect(line).toContain("model=host\\x1b[2Jmodel\\x85next");
  });
});

describe("#1160 board_read agy limit/seqs/since/status params and default bound", () => {
  test("supports limit/seqs/since/status with default recent-20 limit", async () => {
    const projectDir = freshProjectDir("1160");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { runId: "r1", goal: "read params" });
    core.addMember(run.runDir, { name: "alice", role: "worker" });
    core.updateMember(run.runDir, "alice", { state: "waiting", parkedSinceSeq: 3, lastPostSeq: 2 });
    for (let index = 1; index <= 25; index += 1) {
      core.appendBoardMessage(run.runDir, {
        from: "coordinator",
        text: `msg ${index}`,
        channel: "main",
      });
    }
    const read = tool(harness, "board_read");
    const props = read.input.properties;
    for (const key of ["limit", "seqs", "since", "status"]) {
      expect(Object.hasOwn(props, key)).toBe(true);
    }
    const seqsOf = (result: ToolResult): number[] =>
      parseArray(result).map((message) => Number(asRecord(message)["seq"]));
    const tail = parseArray(await read.execute({ runId: run.runId }, COORD));
    expect(tail).toHaveLength(20);
    expect(seqsOf({ content: [{ type: "text", text: JSON.stringify(tail) }] })).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 6),
    );

    expect(seqsOf(await read.execute({ runId: run.runId, limit: 5 }, COORD))).toEqual([
      21, 22, 23, 24, 25,
    ]);
    expect(seqsOf(await read.execute({ runId: run.runId, since: 20 }, COORD))).toEqual([
      21, 22, 23, 24, 25,
    ]);
    expect(seqsOf(await read.execute({ runId: run.runId, since: 5, limit: 3 }, COORD))).toEqual([
      6, 7, 8,
    ]);
    expect(seqsOf(await read.execute({ runId: run.runId, seqs: [1, 99, 5] }, COORD))).toEqual([
      1, 5,
    ]);

    const roster = parseArray(await read.execute({ runId: run.runId, status: true }, COORD));
    const alice = asRecord(roster.find((entry) => asRecord(entry)["name"] === "alice"));
    expect(alice["state"]).toBe("waiting");
    expect(alice["parkedSinceSeq"]).toBe(3);
    expect(alice["lastPostSeq"]).toBe(2);
    expect(roster.some((entry) => asRecord(entry)["text"] === "msg 25")).toBe(false);

    for (const bad of [
      { limit: -1 },
      { limit: 1.5 },
      { since: -1 },
      { seqs: "1" },
      { seqs: [1.5] },
      { status: "yes" },
    ]) {
      const result = await read.execute({ runId: run.runId, ...bad }, COORD);
      expect(textOf(result).startsWith("ERROR:")).toBe(true);
    }
  });
});

describe("#1270 board_post/board_wait do not mutate members on board failure", () => {
  test("corrupt board fails without persisting bindings or park receipt", async () => {
    const projectDir = freshProjectDir("1270-corrupt");
    const harness = setupPlugin(projectDir, { session: {}, model: {} });
    const run = core.createRun(projectDir, { goal: "binding before board failure" });
    core.addMember(run.runDir, { name: "alice", role: "worker" });
    core.addMember(run.runDir, { name: "bob", role: "worker" });
    appendFileSync(join(run.runDir, "board.jsonl"), "corrupt line\n");
    const membersBefore = readFileSync(join(run.runDir, "members.json"), "utf8");

    const post = await tool(harness, "board_post").execute(
      { runId: run.runId, from: "alice", text: "hello" },
      { agent: "worker", sessionID: "sess_alice" },
    );
    const postText = textOf(post);
    expect(postText.startsWith("ERROR:")).toBe(true);
    expect(postText).toContain("invalid JSON on board line 1");
    const alice = core.getMember(run.runDir, "alice");
    expect(alice.sessionID).toBeNull();
    expect(alice.agent).toBeNull();

    const wait = await tool(harness, "board_wait").execute(
      { runId: run.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
      { agent: "worker", sessionID: "sess_bob" },
    );
    const waitText = textOf(wait);
    expect(waitText.startsWith("ERROR:")).toBe(true);
    expect(waitText).toContain("invalid JSON on board line 1");
    const bob = core.getMember(run.runDir, "bob");
    expect(bob.sessionID).toBeNull();
    expect(bob.agent).toBeNull();
    expect(bob.parkedSinceSeq).toBeNull();
    expect(readFileSync(join(run.runDir, "members.json"), "utf8")).toBe(membersBefore);
  });

  test("missing board fails without persisting bindings or park receipt", async () => {
    const projectDir = freshProjectDir("1270-missing");
    const harness = setupPlugin(projectDir, { session: {}, model: {} });
    const run = core.createRun(projectDir, { goal: "missing board failure" });
    core.addMember(run.runDir, { name: "alice", role: "worker" });
    core.addMember(run.runDir, { name: "bob", role: "worker" });
    rmSync(join(run.runDir, "board.jsonl"));
    const membersBefore = readFileSync(join(run.runDir, "members.json"), "utf8");

    const postText = textOf(
      await tool(harness, "board_post").execute(
        { runId: run.runId, from: "alice", text: "hello" },
        { agent: "worker", sessionID: "sess_alice" },
      ),
    );
    expect(postText.startsWith("ERROR:")).toBe(true);
    expect(postText).toContain("board missing");
    expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();

    const waitText = textOf(
      await tool(harness, "board_wait").execute(
        { runId: run.runId, member: "bob", sinceSeq: 0, timeoutMs: 0 },
        { agent: "worker", sessionID: "sess_bob" },
      ),
    );
    expect(waitText.startsWith("ERROR:")).toBe(true);
    expect(waitText).toContain("board missing");
    const bob = core.getMember(run.runDir, "bob");
    expect(bob.sessionID).toBeNull();
    expect(bob.parkedSinceSeq).toBeNull();
    expect(readFileSync(join(run.runDir, "members.json"), "utf8")).toBe(membersBefore);
  });
});

describe("#1267 guard: already fixed by P2 #1128 channel validation before side effects", () => {
  test("unknown channel on a fan-out leaves no member/session/board side effects", async () => {
    const projectDir = freshProjectDir("1267");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "swarm_add preflight" });
    core.addMember(run.runDir, { name: "team-1", role: "worker" });
    const result = await addMemberViaTool(harness, run.runDir, run.runId, {
      name: "team",
      brief: "work shard",
      tasks: 2,
      channels: ["ghost"],
    });
    expect(textOf(result).startsWith("ERROR:")).toBe(true);
    expect(textOf(result)).toContain("unknown channel: ghost");
    const team1 = core.getMember(run.runDir, "team-1");
    expect(team1.sessionID).toBeNull();
    expect(harness.tracker.created).toEqual([]);
    expect(harness.tracker.prompts).toEqual([]);
    expect(core.readBoard(run.runDir, 0)).toEqual([]);
  });
});

describe("PR #1283 review: case-insensitive model selector ambiguity", () => {
  test("duplicate case-insensitive display names are rejected as ambiguous", async () => {
    const projectDir = freshProjectDir("selector-ambiguity");
    const harness = setupPlugin(projectDir, {
      models: [
        { id: "a", providerID: "p", displayName: "Fast" },
        { id: "b", providerID: "p", displayName: "FAST" },
      ],
    });
    const run = core.createRun(projectDir, { goal: "ambiguity" });
    const result = await addMemberViaTool(harness, run.runDir, run.runId, {
      name: "alpha",
      brief: "work",
      model: "fast",
    });
    expect(textOf(result).startsWith("ERROR:")).toBe(true);
    expect(textOf(result)).toContain("ambiguous");
    expect(harness.tracker.created).toEqual([]);
  });
});
