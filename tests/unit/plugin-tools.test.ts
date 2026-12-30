// Consolidated plugin domain suite generated from chronological test shards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { addMember, appendBoardMessage, createChannel, createMemberWorkspace, createRun, getMember, listRuns, readBoard, updateMember } from "../../src/core/index.ts";
import { type HookHandler, type PluginContext, type SetupCleanup, type ToolCallContext, type ToolDefinition, type ToolEditor, type ToolResult } from "../../src/plugin/index.ts";

const __ENV_KEYS = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "TEAMWORK_HOST_TIMEOUT_MS", "TEAMWORK_TRANSFORM_WATCHDOG_MS", "HOME"] as const;
type __EnvKey = (typeof __ENV_KEYS)[number];
type __EnvSnapshot = Record<__EnvKey, string | undefined>;
function __snapshotEnv(): __EnvSnapshot {
  const snapshot = {} as __EnvSnapshot;
  for (const key of __ENV_KEYS) snapshot[key] = process.env[key];
  return snapshot;
}
function __applyEnv(snapshot: __EnvSnapshot): void {
  for (const key of __ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const __originalEnv = __snapshotEnv();
const __sharedRoot = mkdtempSync(join(tmpdir(), "teamwork-plugin-tools-"));
const __sharedXdg = join(__sharedRoot, "xdg-data");
const __sharedConfig = join(__sharedRoot, "xdg-config");
mkdirSync(__sharedXdg, { recursive: true });
mkdirSync(__sharedConfig, { recursive: true });
process.env["XDG_DATA_HOME"] = __sharedXdg;
process.env["XDG_CONFIG_HOME"] = __sharedConfig;
const __sharedEnv = __snapshotEnv();

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const core = await import("../../src/core/index.ts");

// Shared helpers used across suites in this domain file.
function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

describe("tool validation caps, swarm_add, text bytes, cleanup", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store/config BEFORE dynamically importing core and plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-plugin-tools-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-p3-plugin-tools-config-"));
const tempDirs: string[] = [xdgDir, configDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const worktreeRoot = fileURLToPath(new URL("../..", import.meta.url));
const pluginUrl = pathToFileURL(join(worktreeRoot, "src/plugin/index.ts")).href;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-p3-plugin-tools-${label}-`));
  tempDirs.push(dir);
  return dir;
}

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface Fixture {
  tools: ToolDefinition[];
  session: Record<string, HostFn>;
  model: Record<string, HostFn>;
  calls: HostCall[];
  created: string[];
  removed: string[];
  prompts: Array<Record<string, unknown>>;
  warnings: string[];
  infos: string[];
  cleanup: () => string[];
}

let fixtureSessionSequence = 0;

function createFixture(projectDir: string): Fixture {
  const tools: ToolDefinition[] = [];
  const calls: HostCall[] = [];
  const created: string[] = [];
  const removed: string[] = [];
  const prompts: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const record = (
    api: "session" | "model",
    method: string,
    arg: unknown,
  ): Record<string, unknown> => {
    calls.push({ api, method, arg });
    return asRecord(arg);
  };
  const session: Record<string, HostFn> = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      fixtureSessionSequence += 1;
      const id = `ses_p3tools_${fixtureSessionSequence}`;
      created.push(id);
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("session", "prompt", arg);
      prompts.push(input);
      return { id: `msg_${String(input["sessionID"] ?? "")}` };
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      return {
        id: String(input["sessionID"] ?? ""),
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async (arg?: unknown) => {
      record("session", "context", arg);
      return [];
    },
    wait: async (arg?: unknown) => {
      record("session", "wait", arg);
      return {};
    },
    interrupt: async (arg?: unknown) => {
      record("session", "interrupt", arg);
      return { interrupted: true };
    },
    remove: async (arg?: unknown) => {
      const input = record("session", "remove", arg);
      removed.push(String(input["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("session", "switchModel", arg);
      return {};
    },
  };
  const model: Record<string, HostFn> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: [{ id: "m", providerID: "p", variants: [] }] };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: { id: "m", providerID: "p" } };
    },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: {
      info: (message: unknown) => {
        infos.push(String(message));
      },
      debug: () => {},
      warn: (message: unknown) => {
        warnings.push(String(message));
      },
      error: (message: unknown) => {
        warnings.push(String(message));
      },
    },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, session, model, calls, created, removed, prompts, warnings, infos, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function expectSuccessText(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  return asRecord(JSON.parse(expectSuccessText(result)));
}

const COORD: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3tools_coord" };

function workerCtx(sessionID: string): ToolCallContext {
  return { agent: "worker", sessionID };
}

describe("#690 board_post rejections leave the author unbound", () => {
  test("mention-cap rejection does not bind alice or write the board", async () => {
    const projectDir = freshProjectDir("690-mentions");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-690-mentions" });
      core.addMember(run.runDir, { name: "alice" });
      const text = Array.from({ length: 65 }, (_, index) => `@m${index + 1}`).join(" ");
      expect(text.length).toBe(315);
      const result = await toolByName(fixture.tools, "board_post").execute(
        { runId: run.runId, from: "alice", text },
        workerCtx("ses_690_mentions"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/mention/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("channel-cap rejection does not bind alice or write the board", async () => {
    const projectDir = freshProjectDir("690-channels");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-690-channels" });
      core.addMember(run.runDir, { name: "alice" });
      const text = Array.from({ length: 65 }, (_, index) => `@#c${index + 1}`).join(" ");
      const result = await toolByName(fixture.tools, "board_post").execute(
        { runId: run.runId, from: "alice", text },
        workerCtx("ses_690_channels"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/channel/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("unknown home channel rejection does not bind alice or write the board", async () => {
    const projectDir = freshProjectDir("690-unknown");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-690-unknown" });
      core.addMember(run.runDir, { name: "alice" });
      const result = await toolByName(fixture.tools, "board_post").execute(
        { runId: run.runId, from: "alice", text: "hi", channel: "nope" },
        workerCtx("ses_690_unknown"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/unknown channel: nope/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("archived home channel rejection does not bind alice or write the board", async () => {
    const projectDir = freshProjectDir("690-archived");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-690-archived" });
      core.addMember(run.runDir, { name: "alice" });
      core.createChannel(run.runDir, { name: "old", topic: "", creator: "coordinator" });
      core.archiveChannel(run.runDir, "old");
      const result = await toolByName(fixture.tools, "board_post").execute(
        { runId: run.runId, from: "alice", text: "hi", channel: "old" },
        workerCtx("ses_690_archived"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/archived/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#691 board_post from validation mirrors member rules", () => {
  test("uppercase from is rejected before binding and leaves a legitimate session usable", async () => {
    const projectDir = freshProjectDir("691-uppercase");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-691-uppercase" });
      core.addMember(run.runDir, { name: "alice" });
      const post = toolByName(fixture.tools, "board_post").execute;

      const badResult = await post(
        { runId: run.runId, from: "ALICE", text: "hi" },
        workerCtx("ses_691_W"),
      );
      const badText = expectError(badResult);
      expect(badText).toMatch(/member name|invalid/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);

      const legitResult = await post(
        { runId: run.runId, from: "alice", text: "hi" },
        workerCtx("ses_691_A"),
      );
      const parsed = expectSuccessJson(legitResult);
      expect(parsed["from"]).toBe("alice");
      expect(parsed["seq"]).toBe(1);
      expect(core.getMember(run.runDir, "alice").sessionID).toBe("ses_691_A");
      expect(core.readBoard(run.runDir, 0)).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  test("board_post from schema declares MEMBER_PATTERN and maxLength 24", async () => {
    const projectDir = freshProjectDir("691-schema");
    const fixture = createFixture(projectDir);
    try {
      const postTool = toolByName(fixture.tools, "board_post");
      const fromSchema = postTool.input.properties["from"];
      expect(fromSchema).toBeDefined();
      expect(fromSchema?.pattern).toBe("^[a-z0-9][a-z0-9_-]{0,23}$");
      expect(fromSchema?.maxLength).toBe(24);
      expect(fromSchema?.minLength).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });

  test("over-length from is rejected and leaves alice unbound", async () => {
    const projectDir = freshProjectDir("691-length");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-691-length" });
      core.addMember(run.runDir, { name: "alice" });
      const result = await toolByName(fixture.tools, "board_post").execute(
        { runId: run.runId, from: "a".repeat(25), text: "hi" },
        workerCtx("ses_691_long"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/member name|invalid|from/i);
      expect(core.getMember(run.runDir, "alice").sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#692 board_wait and board_read reject unsafe sinceSeq without side effects", () => {
  test("board_wait unsafe sinceSeq leaves alice unbound with no receipt mutations", async () => {
    const projectDir = freshProjectDir("692-wait");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-692-wait" });
      core.addMember(run.runDir, { name: "alice" });
      const before = core.getMember(run.runDir, "alice");
      const wait = toolByName(fixture.tools, "board_wait").execute;
      const result = await wait(
        { runId: run.runId, member: "alice", sinceSeq: 9007199254740992, timeoutMs: 0 },
        COORD,
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/safe integer|sinceSeq/i);
      const after = core.getMember(run.runDir, "alice");
      expect(after.sessionID).toBeNull();
      expect(after.state).toBe(before.state);
      expect(after.parkedSinceSeq ?? null).toBe(before.parkedSinceSeq ?? null);
      expect(core.readBoard(run.runDir, 0)).toEqual([]);

      const second = await wait(
        { runId: run.runId, member: "alice", sinceSeq: 0, timeoutMs: 0 },
        workerCtx("ses_692_B"),
      );
      const secondText = expectSuccessText(second);
      expect(secondText.startsWith("ERROR:")).toBe(false);
      expect(core.getMember(run.runDir, "alice").sessionID).toBe("ses_692_B");
    } finally {
      fixture.cleanup();
    }
  });

  test("board_wait and board_read schemas declare the safe-integer sinceSeq maximum", async () => {
    const projectDir = freshProjectDir("692-schema");
    const fixture = createFixture(projectDir);
    try {
      const waitSinceSeq = toolByName(fixture.tools, "board_wait").input.properties["sinceSeq"];
      const readSinceSeq = toolByName(fixture.tools, "board_read").input.properties["sinceSeq"];
      for (const schema of [waitSinceSeq, readSinceSeq]) {
        expect(schema).toBeDefined();
        expect(schema?.type).toBe("integer");
        expect(schema?.minimum).toBe(0);
        expect(schema?.maximum).toBe(9007199254740991);
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("board_read unsafe sinceSeq is rejected with no receipt or binding side effects", async () => {
    const projectDir = freshProjectDir("692-read");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-692-read" });
      core.addMember(run.runDir, { name: "alice" });
      core.appendBoardMessage(run.runDir, { from: "coordinator", text: "seed message" });
      const before = core.getMember(run.runDir, "alice");
      const result = await toolByName(fixture.tools, "board_read").execute(
        { runId: run.runId, member: "alice", sinceSeq: 9007199254740992 },
        workerCtx("ses_692_read"),
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/safe integer|sinceSeq/i);
      const after = core.getMember(run.runDir, "alice");
      expect(after.sessionID).toBeNull();
      expect(after.lastReadSeq).toBe(before.lastReadSeq);
      expect(core.readBoard(run.runDir, 0)).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#696 swarm_channel enforces topic maxLength across all ops", () => {
  test("over-cap topic is rejected for list, subscribe, unsubscribe, archive and create", async () => {
    const projectDir = freshProjectDir("696-topic");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-696-topic" });
      core.addMember(run.runDir, { name: "alice" });
      core.createChannel(run.runDir, { name: "ops", topic: "", creator: "coordinator" });
      const channel = toolByName(fixture.tools, "swarm_channel").execute;
      const topic = "t".repeat(2000);

      const listError = expectError(
        await channel({ runId: run.runId, op: "list", topic }, COORD),
      );
      expect(listError).toMatch(/topic/i);
      expect(core.loadMembers(run.runDir).channels.map((entry) => entry.name)).toEqual([
        "main",
        "ops",
      ]);

      const subError = expectError(
        await channel(
          { runId: run.runId, op: "subscribe", name: "ops", topic, member: "alice" },
          COORD,
        ),
      );
      expect(subError).toMatch(/topic/i);
      expect(core.getMember(run.runDir, "alice").channels).not.toContain("ops");

      const validSub = expectSuccessJson(
        await channel({ runId: run.runId, op: "subscribe", name: "ops", member: "alice" }, COORD),
      );
      expect(validSub["op"]).toBe("subscribe");
      expect(core.getMember(run.runDir, "alice").channels).toContain("ops");

      const unsubError = expectError(
        await channel(
          { runId: run.runId, op: "unsubscribe", name: "ops", topic, member: "alice" },
          COORD,
        ),
      );
      expect(unsubError).toMatch(/topic/i);
      expect(core.getMember(run.runDir, "alice").channels).toContain("ops");

      const archiveError = expectError(
        await channel({ runId: run.runId, op: "archive", name: "ops", topic }, COORD),
      );
      expect(archiveError).toMatch(/topic/i);
      const ops = core.loadMembers(run.runDir).channels.find((entry) => entry.name === "ops");
      expect(ops?.archived).toBe(false);

      const createError = expectError(
        await channel({ runId: run.runId, op: "create", name: "newchan", topic }, COORD),
      );
      expect(createError).toMatch(/topic/i);
      expect(core.loadMembers(run.runDir).channels.map((entry) => entry.name)).toEqual([
        "main",
        "ops",
      ]);

      const control = expectSuccessJson(await channel({ runId: run.runId, op: "list" }, COORD));
      const channels = Array.isArray(control["channels"]) ? control["channels"] : [];
      expect(channels.map((entry) => asRecord(entry)["name"])).toEqual(["main", "ops"]);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#697 swarm_add enforces role maxLength 32 on bound resume and new members", () => {
  test("bound-resume swarm_add rejects a 40-char role without changing state or re-prompting", async () => {
    const projectDir = freshProjectDir("697-bound");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-697-bound" });
      const add = toolByName(fixture.tools, "swarm_add").execute;
      const first = await add(
        {
          runId: run.runId,
          name: "alice",
          brief: "work",
          role: "worker",
          model: { id: "m", providerID: "p" },
        },
        COORD,
      );
      expectSuccessJson(first);
      const bound = core.getMember(run.runDir, "alice");
      expect(bound.sessionID).not.toBeNull();
      expect(bound.role).toBe("worker");
      const promptsAfterFirst = fixture.prompts.length;
      const createdAfterFirst = fixture.created.length;
      expect(promptsAfterFirst).toBeGreaterThanOrEqual(1);

      const longRole = "r".repeat(40);
      const resumed = await add(
        {
          runId: run.runId,
          name: "alice",
          brief: "work",
          role: longRole,
          model: { id: "m", providerID: "p" },
        },
        COORD,
      );
      const errorText = expectError(resumed);
      expect(errorText).toMatch(/role/i);
      const after = core.getMember(run.runDir, "alice");
      expect(after.role).toBe("worker");
      expect(after.sessionID).toBe(bound.sessionID);
      expect(fixture.prompts.length).toBe(promptsAfterFirst);
      expect(fixture.created.length).toBe(createdAfterFirst);
    } finally {
      fixture.cleanup();
    }
  });

  test("new-member swarm_add rejects a 40-char role before creating side effects", async () => {
    const projectDir = freshProjectDir("697-new");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-697-new" });
      const result = await toolByName(fixture.tools, "swarm_add").execute(
        {
          runId: run.runId,
          name: "bob",
          brief: "work",
          role: "r".repeat(40),
          model: { id: "m", providerID: "p" },
        },
        COORD,
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/role/i);
      expect(core.listMembers(run.runDir).map((member) => member.name)).toEqual(["coordinator"]);
      expect(fixture.created).toHaveLength(0);
      expect(fixture.prompts).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#698 swarm_title rejected caps do not persist partial title mutations", () => {
  test("mention-cap rejection leaves run.json title unset and the board empty", async () => {
    const projectDir = freshProjectDir("698-mentions");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-698-mentions" });
      const title = Array.from({ length: 65 }, (_, index) => `@m${index + 1}`).join(" ");
      expect(title.length).toBe(315);
      const result = await toolByName(fixture.tools, "swarm_title").execute(
        { runId: run.runId, title },
        COORD,
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/mention/i);
      const runJson = asRecord(JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")));
      expect(runJson["title"]).toBeUndefined();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("channel-cap rejection leaves run.json title unset and the board empty", async () => {
    const projectDir = freshProjectDir("698-channels");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-698-channels" });
      const title = Array.from({ length: 65 }, (_, index) => `@#c${index + 1}`).join(" ");
      const result = await toolByName(fixture.tools, "swarm_title").execute(
        { runId: run.runId, title },
        COORD,
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/channel/i);
      const runJson = asRecord(JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")));
      expect(runJson["title"]).toBeUndefined();
      expect(core.readBoard(run.runDir, 0)).toEqual([]);
      expect(readFileSync(join(run.runDir, "board.jsonl")).length).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("valid title control persists the title and posts the [title] notice", async () => {
    const projectDir = freshProjectDir("698-control");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-698-control" });
      const title = "Ship the release";
      const parsed = expectSuccessJson(
        await toolByName(fixture.tools, "swarm_title").execute(
          { runId: run.runId, title },
          COORD,
        ),
      );
      expect(parsed["title"]).toBe(title);
      expect(parsed["seq"]).toBe(1);
      const runJson = asRecord(JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")));
      expect(runJson["title"]).toBe(title);
      const board = core.readBoard(run.runDir, 0);
      expect(board).toHaveLength(1);
      expect(board[0]?.from).toBe("coordinator");
      expect(board[0]?.text).toBe(`[title] ${title}`);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#715 Unicode code point limits and byte-semantics disclosures", () => {
  test("ping counts Unicode code points rather than UTF-16 code units", async () => {
    const projectDir = freshProjectDir("715-ping");
    const fixture = createFixture(projectDir);
    try {
      const ping = toolByName(fixture.tools, "ping").execute;
      const emoji = "😀";
      const r513 = await ping({ message: emoji.repeat(513) }, COORD);
      expect(resultText(r513)).toBe(`pong:${emoji.repeat(513)}`);
      const r1024 = await ping({ message: emoji.repeat(1024) }, COORD);
      expect(resultText(r1024)).toBe(`pong:${emoji.repeat(1024)}`);
      const r1025 = await ping({ message: emoji.repeat(1025) }, COORD);
      const errorText = expectError(r1025);
      expect(errorText).toMatch(/characters/i);
      expect(errorText).toContain("1025");
      expect(errorText).not.toContain("2050");
    } finally {
      fixture.cleanup();
    }
  });

  test("workflow_run description counts Unicode code points", async () => {
    const projectDir = freshProjectDir("715-workflow");
    const fixture = createFixture(projectDir);
    try {
      const workflowRun = toolByName(fixture.tools, "workflow_run").execute;
      const script = JSON.stringify({ steps: [] });
      const emoji = "😀";
      const r513 = await workflowRun({ description: emoji.repeat(513), script }, COORD);
      const success513 = expectSuccessJson(r513);
      expect(success513["status"]).toBe("completed");
      const r1024 = await workflowRun({ description: emoji.repeat(1024), script }, COORD);
      const success1024 = expectSuccessJson(r1024);
      expect(success1024["status"]).toBe("completed");
      const r1025 = await workflowRun({ description: emoji.repeat(1025), script }, COORD);
      const errorText = expectError(r1025);
      expect(errorText).toMatch(/characters/i);
      expect(errorText).toContain("1025");
      expect(errorText).not.toContain("2050");
    } finally {
      fixture.cleanup();
    }
  });

  test("swarm_prompt schema discloses UTF-8 byte semantics for text", async () => {
    const projectDir = freshProjectDir("715-prompt-schema");
    const fixture = createFixture(projectDir);
    try {
      const promptTool = toolByName(fixture.tools, "swarm_prompt");
      const textSchema = promptTool.input.properties["text"];
      const description = textSchema?.description ?? "";
      expect(description).toMatch(/UTF-8 bytes/);
      expect(description).toMatch(/characters/);
      expect(description).not.toMatch(/persisted JSON string bytes/);
      expect(textSchema?.maxLength).toBe(65536);
    } finally {
      fixture.cleanup();
    }
  });

  test("swarm_prompt rejects oversized multibyte text with an accurate bytes error", async () => {
    const projectDir = freshProjectDir("715-prompt-runtime");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-715-prompt" });
      core.addMember(run.runDir, { name: "alice" });
      core.bindMemberSession(run.runDir, "alice", "ses_715_alice_bound", "worker", {
        role: "worker",
      });
      const prompt = toolByName(fixture.tools, "swarm_prompt").execute;

      const tooBig = await prompt(
        { runId: run.runId, name: "alice", text: "😀".repeat(32768) },
        COORD,
      );
      const errorText = expectError(tooBig);
      expect(errorText).toMatch(/bytes/i);
      expect(errorText).toContain("131072");
      expect(fixture.prompts).toHaveLength(0);

      const control = await prompt(
        { runId: run.runId, name: "alice", text: "a".repeat(65536) },
        COORD,
      );
      const parsed = expectSuccessJson(control);
      expect(parsed["outcome"]).toBe("prompted");
      expect(fixture.prompts).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#718 direct swarm_add discard clears workflow-depth active marker", () => {
  test("bind-failure cleanup clears the depth-active marker after confirmed removal", async () => {
    const projectDir = freshProjectDir("718-marker");
    const fixture = createFixture(projectDir);
    try {
      const run = core.createRun(projectDir, { goal: "p3-718-marker" });
      fixture.session["create"] = async (arg?: unknown) => {
        fixture.calls.push({ api: "session", method: "create", arg });
        core.markMemberKilled(run.runDir, "leaky");
        fixture.created.push("ses_leak_1");
        return { id: "ses_leak_1" };
      };
      const result = await toolByName(fixture.tools, "swarm_add").execute(
        {
          runId: run.runId,
          name: "leaky",
          brief: "hello brief",
          model: { id: "m", providerID: "p" },
        },
        COORD,
      );
      const errorText = expectError(result);
      expect(errorText).toMatch(/bind step failed/i);
      expect(fixture.removed).toContain("ses_leak_1");
      expect(core.listPendingSessionRemovals(run.runDir)).toEqual([]);
      const activePath = join(
        xdgDir,
        "opencode",
        "teamwork",
        core.projectKeyForProjectDir(projectDir),
        "workflow-depth-active.json",
      );
      const activeRaw = existsSync(activePath) ? readFileSync(activePath, "utf8") : "";
      expect(activeRaw.includes("ses_leak_1")).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("#782 setup handles rejected tool.transform Promise without unhandled rejection", () => {
  test("rejected transform Promise degrades loudly and cleanup notes the failure", () => {
    const root = mkdtempSync(join(tmpdir(), "teamwork-p3-782-"));
    tempDirs.push(root);
    const projectDir = join(root, "project");
    mkdirSync(projectDir, { recursive: true });
    const probePath = join(root, "probe.ts");
    const probeSource = `
const warnings = [];
const infos = [];
const unhandled = [];
const originalWarn = console.warn;
const originalInfo = console.info;
console.warn = (...args) => { warnings.push(args.map((arg) => String(arg)).join(" ")); };
console.info = (...args) => { infos.push(args.map((arg) => String(arg)).join(" ")); };
process.on("unhandledRejection", (reason) => { unhandled.push(String(reason)); });
const { default: plugin } = await import(${JSON.stringify(pluginUrl)});
const cleanup = plugin.setup({
  location: { directory: process.env["PROBE_PROJECT"] ?? "" },
  tool: {
    transform: () => Promise.reject(new Error("host transform registration rejected")),
  },
  permission: { hook: () => Promise.resolve({ dispose() {} }) },
});
const setupReturned = typeof cleanup === "function";
await new Promise((resolve) => setTimeout(resolve, 120));
const notes = cleanup().filter((note) => !note.startsWith("cleanup:"));
console.warn = originalWarn;
console.info = originalInfo;
process.stdout.write("PROBE_RESULT:" + JSON.stringify({ setupReturned, warnings, infos, unhandled, notes }) + "\\n");
`;
    writeFileSync(probePath, probeSource, "utf8");
    const result = spawnSync(process.execPath, [probePath], {
      cwd: root,
      env: {
        ...process.env,
        XDG_DATA_HOME: join(root, "xdg"),
        XDG_CONFIG_HOME: join(root, "config"),
        PROBE_PROJECT: projectDir,
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    if (result.error !== undefined) throw result.error;
    expect(result.status, `transform probe failed: ${result.stderr}`).toBe(0);
    const line = result.stdout
      .split("\n")
      .reverse()
      .find((entry) => entry.startsWith("PROBE_RESULT:"));
    if (line === undefined) {
      throw new Error(`missing PROBE_RESULT: stdout=${result.stdout} stderr=${result.stderr}`);
    }
    const payload = JSON.parse(line.slice("PROBE_RESULT:".length)) as Record<string, unknown>;
    expect(payload["setupReturned"]).toBe(true);
    const unhandled = Array.isArray(payload["unhandled"])
      ? (payload["unhandled"] as unknown[]).map(String)
      : ["<missing unhandled field>"];
    expect(unhandled).toEqual([]);
    const warnings = Array.isArray(payload["warnings"])
      ? (payload["warnings"] as unknown[]).map(String)
      : [];
    const warningText = warnings.join("\n");
    expect(warningText).toContain("[teamwork] WARN: tool registration degraded");
    expect(warningText).toContain("host transform registration rejected");
    const notes = Array.isArray(payload["notes"])
      ? (payload["notes"] as unknown[]).map(String)
      : [];
    expect(notes.some((note) => /tool registration degraded/i.test(note))).toBe(true);
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("monitor_wait dormant(done) excludes monitor posts (#916)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

type ToolDef = {
  name: string;
  execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }>;
};

let root = "";
let prevXdg: string | undefined;

function setupPlugin(opts?: {
  onSessionGet?: (input: unknown) => Promise<unknown>;
}) {
  const projDir = join(root, "proj");
  const tools = new Map<string, ToolDef>();
  const ctx = {
    location: { directory: projDir },
    tool: {
      transform(fn: (editor: { namespace: () => void; add: (def: ToolDef) => void }) => void) {
        fn({
          namespace() {},
          add(def: ToolDef) {
            tools.set(def.name, def);
          },
        });
      },
    },
    permission: { evaluate: () => {} },
    session: opts?.onSessionGet ? { get: opts.onSessionGet } : {},
  };
  plugin.setup(ctx as never);
  return { projDir, tools };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tw-p3-plugin-"));
  prevXdg = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = join(root, "xdg");
  mkdirSync(join(root, "xdg"), { recursive: true });
  mkdirSync(join(root, "proj"), { recursive: true });
});

afterEach(() => {
  if (prevXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = prevXdg;
  rmSync(root, { recursive: true, force: true });
});

describe("monitor_wait dormant(done) excludes monitor posts (#916)", () => {
  test("returns dormant(done) when a monitor post follows coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "monitor", text: "@coordinator [stall] prior alert" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("returns dormant(done) when monitor-N or role=monitor posts follow coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "monitor-1",
      role: "worker",
      sessionID: "ses_m1",
      workspace: { mode: "inherit" },
    });
    addMember(runDir, {
      name: "watchdog",
      role: "monitor",
      sessionID: "ses_watch",
      workspace: { mode: "inherit" },
    });
    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "monitor-1", text: "@coordinator [stall] numbered monitor" });
    appendBoardMessage(runDir, { from: "watchdog", text: "@coordinator [stall] role monitor" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("returns dormant(done) on fresh post-scan check when [done] then monitor post land during quota scan", async () => {
    let runDir = "";
    let injected = false;
    const { projDir, tools } = setupPlugin({
      onSessionGet: async () => {
        if (!injected && runDir !== "") {
          injected = true;
          appendBoardMessage(runDir, {
            from: "coordinator",
            kind: "done",
            text: "[done] @coordinator",
          });
          appendBoardMessage(runDir, {
            from: "monitor",
            text: "@coordinator [stall] mid-scan alert",
          });
        }
        return { data: {} };
      },
    });
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "worker-1",
      role: "worker",
      sessionID: "ses_w1",
      workspace: { mode: "inherit" },
    });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(injected).toBe(true);
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("does not return dormant(done) when a non-monitor member posts after coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "worker-1",
      role: "worker",
      sessionID: "ses_w1",
      workspace: { mode: "inherit" },
    });
    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "worker-1", text: "follow-up question after done" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    const parsed = JSON.parse(res.content[0]!.text) as { outcome: string; reason?: string };
    expect(parsed.outcome).not.toBe("dormant");
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("tool schema caps, board validation, wait/bind cleanup", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Regression suite for remediation cycle 2026-12-27-r2, cluster P3 plugin-tools.
// Isolate the XDG store/config before importing core and the plugin.
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-pt-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-pt-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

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
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("board views, swarm groups, model resolution, workspace cleanup", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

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
  test("a verifier reports under whatever name the coordinator gave it, and nobody else can", async () => {
    const projectDir = freshProjectDir("checker");
    const harness = setupPlugin(projectDir);
    const run = core.createRun(projectDir, { goal: "names" });
    parseJson(await addMemberViaTool(harness, run.runDir, run.runId, { name: "checker", brief: "check it", role: "verifier" }));
    const checker = core.getMember(run.runDir, "checker");
    const report = (from: string, ctx: Record<string, unknown>) =>
      tool(harness, "board_post").execute({ runId: run.runId, from, kind: "done", text: "[done] PASS" }, ctx);
    const checkerCtx = { agent: checker.agent, sessionID: checker.sessionID };
    expect(parseJson(await report("checker", checkerCtx))["from"]).toBe("checker");
    expect(textOf(await report("tester", checkerCtx))).toStartWith("ERROR:");
    expect(textOf(await report("checker", { agent: "verifier", sessionID: "ses_other" }))).toStartWith("ERROR:");
  });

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
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("CR fixes: late session removal, wake breakers, effort/variant, kill dirt, shell redirect", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin (core
// reads XDG_DATA_HOME at call time, but set it early regardless).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-cr488-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-cr488-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

const tempRoots: string[] = [];

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const TEST_GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

function scrubbedTestGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of TEST_GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function makeGitProject(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: dir, env: scrubbedTestGitEnv(), encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "CR488"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n", "utf8");
  git(["add", "seed.txt"]);
  git(["commit", "-qm", "seed"]);
  return dir;
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  permissionHandlers: Map<string, HookHandler>;
  host: HostControl;
}

interface HostControl {
  calls: Array<{ api: "session" | "model"; method: string; arg: unknown }>;
  sessions: Map<string, Record<string, unknown>>;
  removedSessions: Set<string>;
  listResult: unknown;
  defaultResult: unknown;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    removedSessions: new Set(),
    listResult: {
      data: [
        { id: "group/muse-x", providerID: "magpie", variants: [{ id: "low" }, { id: "high" }] },
        { id: "plain-1", providerID: "acme", variants: [] },
      ],
    },
    defaultResult: { data: { id: "group/muse-x", providerID: "magpie" } },
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  const argRecord = (arg: unknown): Record<string, unknown> =>
    arg !== null && typeof arg === "object" && !Array.isArray(arg) ? (arg as Record<string, unknown>) : {};
  const record = (method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api: "session", method, arg });
    return argRecord(arg);
  };
  return {
    create: async (arg?: unknown) => {
      const input = record("create", arg);
      fakeSessionCounter += 1;
      const id = `ses_488fake_${fakeSessionCounter}`;
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } },
        outcome: "succeeded",
        time: { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      record("context", arg);
      return [];
    },
    interrupt: async (arg?: unknown) => {
      record("interrupt", arg);
      return { interrupted: true };
    },
    wait: async (arg?: unknown) => {
      record("wait", arg);
      return {};
    },
    remove: async (arg?: unknown) => {
      const input = record("remove", arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removedSessions.add(sessionID);
      host.sessions.delete(sessionID);
      return {};
    },
    switchModel: async (arg?: unknown) => {
      const input = record("switchModel", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      if (existing !== undefined) existing["model"] = input["model"];
      else host.sessions.set(sessionID, { id: sessionID, model: input["model"] });
      return {};
    },
  };
}

function fakeModelApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "list", arg });
      return host.listResult;
    },
    default: async (arg?: unknown) => {
      host.calls.push({ api: "model", method: "default", arg });
      return host.defaultResult;
    },
  };
}

function fakeContext(options?: { withHostApi?: boolean; projectDir?: string }): Captured {
  const tools: ToolDefinition[] = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const host = newHostControl();
  const ctx: PluginContext = {
    location: { directory: options?.projectDir ?? projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        });
      },
      hook: (name: string) => {
        if (name !== "execute.before") throw new Error(`unexpected tool hook name: ${name}`);
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        permissionHandlers.set(name, handler);
      },
    },
    ...(options?.withHostApi === true ? { session: fakeSessionApi(host), model: fakeModelApi(host) } : {}),
  };
  return { ctx, tools, permissionHandlers, host };
}

function setupPlugin(options?: { withHostApi?: boolean; projectDir?: string }): Captured {
  const captured = fakeContext(options);
  plugin.setup(captured.ctx);
  return captured;
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function parseJsonText(result: ToolResult): unknown {
  return JSON.parse(resultText(result)) as unknown;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 5));
  }
}

function seedCoordinatorModelHigh(captured: Captured): Record<string, unknown> {
  captured.host.sessions.set("ses_488_coord_model", {
    id: "ses_488_coord_model",
    agent: "coordinator",
    model: { providerID: "magpie", id: "group/muse-x", variant: "high" },
  });
  return { agent: "coordinator", sessionID: "ses_488_coord_model" };
}

describe("CodeRabbit PR #488 plugin findings", () => {
  describe("Finding #12 (Minor): late session.create after host-call timeout", () => {
    test("#12 workflow_run removes a late-resolving session.create after the host timeout", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
      const originalCreate = sessionApi["create"];
      if (originalCreate === undefined) throw new Error("fake session.create missing");
      let lateCreated = false;
      sessionApi["create"] = (arg?: unknown) => {
        const input =
          arg !== null && typeof arg === "object" && !Array.isArray(arg)
            ? (arg as Record<string, unknown>)
            : {};
        return new Promise<unknown>((resolve) => {
          setTimeout(() => {
            const id = "ses_late_wf";
            captured.host.sessions.set(id, {
              id,
              agent: input["agent"],
              model: input["model"],
              location: input["location"],
            });
            lateCreated = true;
            resolve({ id, agent: input["agent"], location: input["location"] });
          }, 160);
        });
      };
      const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "40";
      try {
        const raced = await Promise.race([
          toolByName(captured.tools, "workflow_run").execute(
            {
              description: "cr488-12-late-create",
              script: JSON.stringify({
                steps: [{ agent: { prompt: "late create test", schema: { type: "object" } } }],
              }),
            },
            { agent: "coordinator", sessionID: "ses_488_coord_wf" },
          ),
          new Promise<"STILL_PENDING">((resolve) => setTimeout(() => resolve("STILL_PENDING"), 1500)),
        ]);
        if (raced === "STILL_PENDING") throw new Error("workflow_run did not settle within 1500ms");
        const out = parseJsonText(raced) as Record<string, unknown>;
        expect(out["status"]).toBe("failed");
        const error = out["error"] as { message?: unknown } | undefined;
        expect(String(error?.message ?? "")).toContain("timed out");
        const tracked = Array.isArray(out["sessions"]) ? (out["sessions"] as unknown[]) : [];
        expect(tracked).not.toContain("ses_late_wf");
        expect(await waitFor(() => lateCreated, 600)).toBe(true);
        expect(await waitFor(() => captured.host.removedSessions.has("ses_late_wf"), 800)).toBe(true);
        const removeCall = captured.host.calls.find(
          (call) =>
            call.api === "session" &&
            call.method === "remove" &&
            (call.arg as Record<string, unknown> | undefined)?.["sessionID"] === "ses_late_wf",
        );
        expect(removeCall).toBeDefined();
      } finally {
        sessionApi["create"] = originalCreate;
        if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
        else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
      }
    });

    test("#12 swarm_add removes a late-resolving session.create after the host timeout", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
      const originalCreate = sessionApi["create"];
      if (originalCreate === undefined) throw new Error("fake session.create missing");
      const handle = createRun(projectDir, { goal: "cr488-12-add-late-create" });
      let lateCreated = false;
      sessionApi["create"] = (arg?: unknown) => {
        const input =
          arg !== null && typeof arg === "object" && !Array.isArray(arg)
            ? (arg as Record<string, unknown>)
            : {};
        return new Promise<unknown>((resolve) => {
          setTimeout(() => {
            const id = "ses_late_add";
            captured.host.sessions.set(id, {
              id,
              agent: input["agent"],
              model: input["model"],
              location: input["location"],
            });
            lateCreated = true;
            resolve({ id, agent: input["agent"], location: input["location"] });
          }, 160);
        });
      };
      const previousTimeout = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "40";
      try {
        const raced = await Promise.race([
          toolByName(captured.tools, "swarm_add").execute(
            { runId: handle.runId, name: "late", brief: "late create test" },
            { agent: "coordinator", sessionID: "ses_488_coord_add" },
          ),
          new Promise<"STILL_PENDING">((resolve) => setTimeout(() => resolve("STILL_PENDING"), 1500)),
        ]);
        if (raced === "STILL_PENDING") throw new Error("swarm_add did not settle within 1500ms");
        const text = expectError(raced);
        expect(text).toContain("timed out");
        expect(getMember(handle.runDir, "late").sessionID).toBeNull();
        expect(await waitFor(() => lateCreated, 600)).toBe(true);
        expect(await waitFor(() => captured.host.removedSessions.has("ses_late_add"), 800)).toBe(true);
        const removeCall = captured.host.calls.find(
          (call) =>
            call.api === "session" &&
            call.method === "remove" &&
            (call.arg as Record<string, unknown> | undefined)?.["sessionID"] === "ses_late_add",
        );
        expect(removeCall).toBeDefined();
      } finally {
        sessionApi["create"] = originalCreate;
        if (previousTimeout === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
        else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previousTimeout;
      }
    });

    test("#12 control: on-time swarm_add create binds and tracks the session without removing it", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const handle = createRun(projectDir, { goal: "cr488-12-on-time-control" });
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "bounded", brief: "on-time create" },
        { agent: "coordinator", sessionID: "ses_488_coord_ok" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:"), text).toBe(false);
      const parsed = parseJsonText(result) as { members: Array<Record<string, unknown>> };
      const sessionID = String(parsed.members[0]?.["sessionID"] ?? "");
      expect(sessionID.length).toBeGreaterThan(0);
      expect(getMember(handle.runDir, "bounded").sessionID).toBe(sessionID);
      expect(captured.host.sessions.has(sessionID)).toBe(true);
      expect(captured.host.removedSessions.has(sessionID)).toBe(false);
    });
  });

  describe("Finding #13 (Minor): @all breaker ignores independent channel/any-post wakes", () => {
    async function tripAllBreaker(
      wait: ToolDefinition["execute"],
      runDir: string,
      runId: string,
      member: string,
      callCtx: Record<string, unknown>,
    ): Promise<number> {
      let since = 0;
      for (let index = 0; index < 3; index += 1) {
        const posted = appendBoardMessage(runDir, {
          from: "coordinator",
          text: `@all breaker ping ${index}`,
        });
        const out = parseJsonText(
          await wait({ runId, member, sinceSeq: since, timeoutMs: 0 }, callCtx),
        ) as { outcome: string; headSeq: number };
        expect(out.outcome).toBe("wake");
        expect(out.headSeq).toBeGreaterThanOrEqual(posted.seq);
        since = out.headSeq;
      }
      return since;
    }

    test("#13 channel-routed @all post wakes after breaker budget and resets it", async () => {
      const captured = setupPlugin();
      const wait = toolByName(captured.tools, "board_wait").execute;
      const handle = createRun(projectDir, { goal: "cr488-13-channel-wake" });
      createChannel(handle.runDir, { name: "reviews" });
      addMember(handle.runDir, { name: "bob", channels: ["reviews"] });
      const bobCtx = { agent: "worker", sessionID: "ses_488_bob_channel" };
      let since = await tripAllBreaker(wait, handle.runDir, handle.runId, "bob", bobCtx);

      const channelPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all @#reviews status",
      });
      const channelWake = parseJsonText(
        await wait({ runId: handle.runId, member: "bob", sinceSeq: since, timeoutMs: 0 }, bobCtx),
      ) as { outcome: string; headSeq: number; messages: Array<{ seq: number }>; breaker?: string };
      expect(channelWake.outcome, `expected wake, got ${JSON.stringify(channelWake)}`).toBe("wake");
      expect(channelWake.messages.map((message) => message.seq)).toContain(channelPost.seq);
      since = channelWake.headSeq;

      const freshPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all fresh kickoff after channel",
      });
      const fresh = parseJsonText(
        await wait({ runId: handle.runId, member: "bob", sinceSeq: since, timeoutMs: 0 }, bobCtx),
      ) as { outcome: string; messages: Array<{ seq: number }> };
      expect(fresh.outcome).toBe("wake");
      expect(fresh.messages.map((message) => message.seq)).toContain(freshPost.seq);
    });

    test("#13 mentionsOnly:false any-post wake after breaker budget resets it", async () => {
      const captured = setupPlugin();
      const wait = toolByName(captured.tools, "board_wait").execute;
      const handle = createRun(projectDir, { goal: "cr488-13-anypost-wake" });
      addMember(handle.runDir, { name: "alice" });
      const aliceCtx = { agent: "worker", sessionID: "ses_488_alice_anypost" };
      let since = await tripAllBreaker(wait, handle.runDir, handle.runId, "alice", aliceCtx);

      const anyPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all update",
      });
      const woken = parseJsonText(
        await wait(
          { runId: handle.runId, member: "alice", sinceSeq: since, timeoutMs: 0, mentionsOnly: false },
          aliceCtx,
        ),
      ) as { outcome: string; headSeq: number; messages: Array<{ seq: number }> };
      expect(woken.outcome, `expected wake, got ${JSON.stringify(woken)}`).toBe("wake");
      expect(woken.messages.map((message) => message.seq)).toContain(anyPost.seq);
      since = woken.headSeq;

      const freshPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all fresh kickoff after any-post",
      });
      const fresh = parseJsonText(
        await wait({ runId: handle.runId, member: "alice", sinceSeq: since, timeoutMs: 0 }, aliceCtx),
      ) as { outcome: string; messages: Array<{ seq: number }> };
      expect(fresh.outcome).toBe("wake");
      expect(fresh.messages.map((message) => message.seq)).toContain(freshPost.seq);
    });

    test("#13 control: @all-only post after budget stays suppressed; direct mention resets", async () => {
      const captured = setupPlugin();
      const wait = toolByName(captured.tools, "board_wait").execute;
      const handle = createRun(projectDir, { goal: "cr488-13-control" });
      addMember(handle.runDir, { name: "carol" });
      const carolCtx = { agent: "worker", sessionID: "ses_488_carol_ctrl" };
      let since = await tripAllBreaker(wait, handle.runDir, handle.runId, "carol", carolCtx);

      const suppressedPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all one too many",
      });
      const suppressed = parseJsonText(
        await wait({ runId: handle.runId, member: "carol", sinceSeq: since, timeoutMs: 0 }, carolCtx),
      ) as { outcome: string; headSeq: number; messages: unknown[]; breaker?: string };
      expect(suppressed.outcome).toBe("timeout");
      expect(suppressed.breaker).toBe("all-ack-loop");
      expect(suppressed.messages).toEqual([]);
      expect(suppressed.headSeq).toBeGreaterThanOrEqual(suppressedPost.seq);
      since = suppressed.headSeq;

      const directPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@carol real brief",
      });
      const direct = parseJsonText(
        await wait({ runId: handle.runId, member: "carol", sinceSeq: since, timeoutMs: 0 }, carolCtx),
      ) as { outcome: string; headSeq: number; messages: Array<{ seq: number }> };
      expect(direct.outcome).toBe("wake");
      expect(direct.messages.map((message) => message.seq)).toContain(directPost.seq);
      since = direct.headSeq;

      const freshPost = appendBoardMessage(handle.runDir, {
        from: "coordinator",
        text: "@all fresh kickoff",
      });
      const fresh = parseJsonText(
        await wait({ runId: handle.runId, member: "carol", sinceSeq: since, timeoutMs: 0 }, carolCtx),
      ) as { outcome: string; messages: Array<{ seq: number }> };
      expect(fresh.outcome).toBe("wake");
      expect(fresh.messages.map((message) => message.seq)).toContain(freshPost.seq);
    });
  });

  describe("Finding #14 (Minor): inherited variant before explicit effort", () => {
    test("#14 swarm_add with explicit effort discards the inherited caller variant", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const coordCtx = seedCoordinatorModelHigh(captured);
      const handle = createRun(projectDir, { goal: "cr488-14-effort-inherit" });
      const result = await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "alpha", brief: "effort inherit test", effort: "low" },
        coordCtx,
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:"), text).toBe(false);
      const parsed = parseJsonText(result) as { members: Array<Record<string, unknown>> };
      const member = parsed.members[0];
      const sessionID = String(member?.["sessionID"] ?? "");
      const expected = { id: "group/muse-x", providerID: "magpie", variant: "low" };
      expect(member?.["model"]).toEqual(expected);
      expect(getMember(handle.runDir, "alpha").model).toEqual(expected);
      expect(captured.host.sessions.get(sessionID)?.["model"]).toEqual(expected);
    });

    test("#14 swarm_add control: explicit variant+effort conflict still refused; inherited variant kept without effort", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const coordCtx = seedCoordinatorModelHigh(captured);
      const handle = createRun(projectDir, { goal: "cr488-14-add-controls" });
      const add = toolByName(captured.tools, "swarm_add").execute;

      const conflict = expectError(
        await add(
          {
            runId: handle.runId,
            name: "conflict",
            brief: "explicit conflict",
            model: { providerID: "magpie", id: "group/muse-x", variant: "high" },
            effort: "low",
          },
          coordCtx,
        ),
      );
      expect(conflict).toContain("conflict");
      expect(conflict).toContain("pass one or the other");
      expect(() => getMember(handle.runDir, "conflict")).toThrow();

      const inheritedResult = await add(
        { runId: handle.runId, name: "inherit", brief: "inherit high" },
        coordCtx,
      );
      const inheritedText = resultText(inheritedResult);
      expect(inheritedText.startsWith("ERROR:"), inheritedText).toBe(false);
      const inherited = parseJsonText(inheritedResult) as { members: Array<Record<string, unknown>> };
      const sessionID = String(inherited.members[0]?.["sessionID"] ?? "");
      const expectedHigh = { id: "group/muse-x", providerID: "magpie", variant: "high" };
      expect(inherited.members[0]?.["model"]).toEqual(expectedHigh);
      expect(getMember(handle.runDir, "inherit").model).toEqual(expectedHigh);
      expect(captured.host.sessions.get(sessionID)?.["model"]).toEqual(expectedHigh);
    });

    test("#1436 retrying swarm_add with another effort replaces the stored variant", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const handle = createRun(projectDir, { goal: "1436-effort-retry" });
      const model = { id: "group/muse-x", providerID: "magpie" };
      addMember(handle.runDir, { name: "alpha", role: "worker", model: { ...model, variant: "high" } });
      const text = resultText(await toolByName(captured.tools, "swarm_add").execute(
        { runId: handle.runId, name: "alpha", brief: "retry", effort: "low" },
        { agent: "coordinator", sessionID: "ses_effort_retry" },
      ));
      expect(text).not.toStartWith("ERROR:");
      expect(getMember(handle.runDir, "alpha").model).toEqual({ ...model, variant: "low" });
    });

    test("#14 swarm_model controls: declared variant discarded for effort; explicit conflict refused", async () => {
      const captured = setupPlugin({ withHostApi: true });
      const handle = createRun(projectDir, { goal: "cr488-14-model-controls" });
      const coordCtx = { agent: "coordinator", sessionID: "ses_488_coord_swarm_model" };
      const modelTool = toolByName(captured.tools, "swarm_model").execute;
      addMember(handle.runDir, {
        name: "declared",
        parentMember: "coordinator",
        model: { providerID: "magpie", id: "group/muse-x", variant: "high" },
      });
      const switched = parseJsonText(
        await modelTool({ runId: handle.runId, name: "declared", effort: "low" }, coordCtx),
      ) as Record<string, unknown>;
      expect(switched["switched"]).toBe("declared");
      const expectedLow = { id: "group/muse-x", providerID: "magpie", variant: "low" };
      expect(switched["model"]).toEqual(expectedLow);
      expect(getMember(handle.runDir, "declared").model).toEqual(expectedLow);

      addMember(handle.runDir, { name: "explicitconflict", parentMember: "coordinator" });
      const conflict = expectError(
        await modelTool(
          {
            runId: handle.runId,
            name: "explicitconflict",
            model: { providerID: "magpie", id: "group/muse-x", variant: "high" },
            effort: "low",
          },
          coordCtx,
        ),
      );
      expect(conflict).toContain("conflict");
      expect(conflict).toContain("pass one or the other");
    });
  });

  describe("Finding #15 (Major): workspace dirty race after subtree stop", () => {
    async function setupParentChildTree(
      captured: Captured,
      gitDir: string,
      goal: string,
    ): Promise<{ runDir: string; runId: string; parentWs: string; childWs: string }> {
      const handle = createRun(gitDir, { goal });
      const result = await toolByName(captured.tools, "swarm_add").execute(
        {
          runId: handle.runId,
          name: "parent",
          brief: "parent brief",
          workspace: { mode: "share" },
        },
        { agent: "coordinator", sessionID: "ses_488_coord_race" },
      );
      const text = resultText(result);
      expect(text.startsWith("ERROR:"), text).toBe(false);
      const parsed = parseJsonText(result) as { members: Array<Record<string, unknown>> };
      const parentWs = String(parsed.members[0]?.["workspace"] ?? "");
      expect(parentWs.length).toBeGreaterThan(0);
      addMember(handle.runDir, {
        name: "child",
        role: "worker",
        parentMember: "parent",
        sessionID: "ses_child_race",
        agent: "worker",
      });
      const childWorkspace = createMemberWorkspace(handle.runDir, gitDir, "child", "share");
      if (childWorkspace.path === undefined) throw new Error("child workspace path missing");
      return { runId: handle.runId, runDir: handle.runDir, parentWs, childWs: childWorkspace.path };
    }

    function installLateChildWrite(
      captured: Captured,
      childWs: string,
    ): { restore: () => void; getWritten: () => boolean } {
      const sessionApi = captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
      const originalInterrupt = sessionApi["interrupt"];
      if (originalInterrupt === undefined) throw new Error("fake session.interrupt missing");
      let written = false;
      sessionApi["interrupt"] = async (arg?: unknown) => {
        const input =
          arg !== null && typeof arg === "object" && !Array.isArray(arg)
            ? (arg as Record<string, unknown>)
            : {};
        const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : "";
        if (sessionID === "ses_child_race" && !written) {
          writeFileSync(join(childWs, "late-child-work.txt"), "late child work\n", "utf8");
          written = true;
        }
        return originalInterrupt(arg);
      };
      return {
        restore: () => {
          sessionApi["interrupt"] = originalInterrupt;
        },
        getWritten: () => written,
      };
    }

    test("#15 non-force swarm_kill retains child workspace dirtied during interrupt/wait", async () => {
      const gitDir = makeGitProject("teamwork-cr488-15-red-");
      let restore: (() => void) | undefined;
      try {
        const captured = setupPlugin({ withHostApi: true, projectDir: gitDir });
        const tree = await setupParentChildTree(captured, gitDir, "cr488-15-late-child");
        const late = installLateChildWrite(captured, tree.childWs);
        restore = late.restore;
        const result = await toolByName(captured.tools, "swarm_kill").execute(
          { runId: tree.runId, name: "parent" },
          { agent: "coordinator", sessionID: "ses_488_coord_kill" },
        );
        expect(late.getWritten()).toBe(true);
        expect(existsSync(tree.childWs), "child workspace was removed despite late uncommitted work").toBe(true);
        expect(readFileSync(join(tree.childWs, "late-child-work.txt"), "utf8")).toBe("late child work\n");
        const text = resultText(result);
        let parsed: Record<string, unknown> | null = null;
        if (!text.startsWith("ERROR:")) parsed = parseJsonText(result) as Record<string, unknown>;
        const errorRefusal = text.startsWith("ERROR:") && /refus|uncommitted|dirty/i.test(text);
        const jsonRetained =
          parsed !== null &&
          (parsed["workspaceRemoved"] === false ||
            /refus|uncommitted|dirty/i.test(String(parsed["detail"] ?? "")));
        expect(
          errorRefusal || jsonRetained,
          `expected refused/retained workspace outcome, got: ${text}`,
        ).toBe(true);
      } finally {
        restore?.();
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    test("#15 control: force swarm_kill still removes workspaces despite a late child write", async () => {
      const gitDir = makeGitProject("teamwork-cr488-15-force-");
      let restore: (() => void) | undefined;
      try {
        const captured = setupPlugin({ withHostApi: true, projectDir: gitDir });
        const tree = await setupParentChildTree(captured, gitDir, "cr488-15-force-late-child");
        const late = installLateChildWrite(captured, tree.childWs);
        restore = late.restore;
        const result = await toolByName(captured.tools, "swarm_kill").execute(
          { runId: tree.runId, name: "parent", force: true },
          { agent: "coordinator", sessionID: "ses_488_coord_kill_force" },
        );
        expect(late.getWritten()).toBe(true);
        const forced = parseJsonText(result) as Record<string, unknown>;
        expect(forced["outcome"]).toBe("killed");
        expect(forced["workspaceRemoved"]).toBe(true);
        expect(existsSync(tree.childWs)).toBe(false);
        expect(existsSync(tree.parentWs)).toBe(false);
      } finally {
        restore?.();
        rmSync(gitDir, { recursive: true, force: true });
      }
    });

    test("#15 control: pre-existing dirty child still refuses non-force kill atomically", async () => {
      const gitDir = makeGitProject("teamwork-cr488-15-predirty-");
      try {
        const captured = setupPlugin({ withHostApi: true, projectDir: gitDir });
        const tree = await setupParentChildTree(captured, gitDir, "cr488-15-predirty");
        writeFileSync(join(tree.childWs, "pre-dirty.txt"), "wip\n", "utf8");
        const refused = expectError(
          await toolByName(captured.tools, "swarm_kill").execute(
            { runId: tree.runId, name: "parent" },
            { agent: "coordinator", sessionID: "ses_488_coord_kill_predirty" },
          ),
        );
        expect(refused).toMatch(/uncommitted|dirty/i);
        expect(getMember(tree.runDir, "parent").state).not.toBe("killed");
        expect(getMember(tree.runDir, "child").state).not.toBe("killed");
        expect(existsSync(tree.parentWs)).toBe(true);
        expect(existsSync(tree.childWs)).toBe(true);
        expect(readFileSync(join(tree.childWs, "pre-dirty.txt"), "utf8")).toBe("wip\n");
      } finally {
        rmSync(gitDir, { recursive: true, force: true });
      }
    });
  });

  describe("Finding #16 (Minor): verifier shell redirection regex quote/escape awareness", () => {
    function setupPermissionHandler(): HookHandler {
      const captured = setupPlugin();
      const handler = captured.permissionHandlers.get("evaluate");
      if (!handler) throw new Error("permission evaluate handler not registered");
      return handler;
    }

    function shellEvent(cmd: string): Record<string, unknown> {
      return { agent: "verifier", action: "shell", resources: [cmd], effect: "allow" };
    }

    test("#16 allows quoted/escaped operators and permitted redirection targets", () => {
      const handler = setupPermissionHandler();
      for (const cmd of [
        "grep -n '=>' src/plugin/index.ts",
        'grep -n "a > b" src/plugin/index.ts',
        "echo a \\> b",
        "bun test 2>&1",
        "bun test > /tmp/out.txt",
        "bun test >/dev/null",
      ]) {
        const event = shellEvent(cmd);
        handler(event);
        expect(event["effect"], `verifier shell must allow: ${cmd}`).toBe("allow");
      }
    });

    test("#16 control: denies real file redirections including quoted targets", () => {
      const handler = setupPermissionHandler();
      for (const cmd of [
        "printf ok > result.txt",
        "printf ok >> result.txt",
        'printf ok > "result.txt"',
        "grep -n '=>' src/plugin/index.ts > out.txt",
      ]) {
        const event = shellEvent(cmd);
        handler(event);
        expect(event["effect"], `verifier shell must deny: ${cmd}`).toBe("deny");
      }
    });
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("board channel semantics and standing-role posting", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// P2 Wave cluster channels-board: plugin-level parity tests for #588 (default
// board read/post channel semantics + prompt exposure), #609 (double-@
// standing-role forgery), #605 (worker forging standing-role shard authors on
// unbound records).

const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-plugin-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-plugin-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface PluginHarness {
  tools: ToolDefinition[];
  byName: (name: string) => ToolDefinition;
  resultText: (result: ToolResult) => string;
  parseObject: (result: ToolResult) => Record<string, unknown>;
  parseArray: (result: ToolResult) => Array<Record<string, unknown>>;
  expectError: (result: ToolResult) => string;
}

function setupPlugin(): PluginHarness {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
  };
  plugin.setup(ctx);

  const byName = (name: string): ToolDefinition => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`tool missing: ${name}`);
    return tool;
  };
  const resultText = (result: ToolResult): string => result.content.map((item) => item.text).join("\n");
  const expectError = (result: ToolResult): string => {
    const text = resultText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    return text;
  };
  return {
    tools,
    byName,
    resultText,
    parseObject: (result) => JSON.parse(resultText(result)) as Record<string, unknown>,
    parseArray: (result) => JSON.parse(resultText(result)) as Array<Record<string, unknown>>,
    expectError,
  };
}

describe("P2 #588: board default channel semantics and prompt exposure", () => {
  test("board_post defaults to the caller's first subscribed channel; coordinator/unsubscribed land in main", async () => {
    const h = setupPlugin();
    const handle = createRun(projectDir, { goal: "p2-588-default-post" });
    createChannel(handle.runDir, { name: "ops" });
    createChannel(handle.runDir, { name: "dev" });
    createChannel(handle.runDir, { name: "extra" });
    addMember(handle.runDir, { name: "alpha", role: "worker", channels: ["ops", "dev"] });
    addMember(handle.runDir, { name: "gamma", role: "worker" });

    const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_588_coord" };
    const alphaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_alpha" };
    const gammaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_gamma" };
    const post = async (
      input: Record<string, unknown>,
      callCtx: ToolCallContext,
    ): Promise<Record<string, unknown>> =>
      h.parseObject(await h.byName("board_post").execute(input, callCtx));

    const extra = await post(
      { runId: handle.runId, from: "coordinator", text: "extra chatter", channel: "extra" },
      coordCtx,
    );
    expect(extra["channel"]).toBe("extra");
    const main = await post(
      { runId: handle.runId, from: "coordinator", text: "main status" },
      coordCtx,
    );
    expect(main["channel"]).toBe("main");
    const ops = await post(
      { runId: handle.runId, from: "coordinator", text: "@alpha ops brief", channel: "ops" },
      coordCtx,
    );
    expect(ops["channel"]).toBe("ops");

    const alphaMessage = await post(
      { runId: handle.runId, from: "alpha", text: "alpha status" },
      alphaCtx,
    );
    expect(alphaMessage["channel"]).toBe("ops");
    const alphaDone = await post(
      { runId: handle.runId, from: "alpha", text: "[done] brief=#3 completed", kind: "done" },
      alphaCtx,
    );
    expect(alphaDone["channel"]).toBe("ops");
    expect(alphaDone["kind"]).toBe("done");

    const gammaMessage = await post(
      { runId: handle.runId, from: "gamma", text: "gamma status" },
      gammaCtx,
    );
    expect(gammaMessage["channel"]).toBe("main");
  });

  test("board_read without channel returns a member's own view; standing roles see every channel; '*' stays all", async () => {
    const h = setupPlugin();
    const handle = createRun(projectDir, { goal: "p2-588-default-read" });
    createChannel(handle.runDir, { name: "ops" });
    createChannel(handle.runDir, { name: "extra" });
    addMember(handle.runDir, { name: "alpha", role: "worker", channels: ["ops"] });
    addMember(handle.runDir, { name: "monitor", role: "monitor" });
    addMember(handle.runDir, { name: "narrator-1", role: "narrator" });

    const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_588_read_coord" };
    const alphaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_read_alpha" };
    const post = async (input: Record<string, unknown>, callCtx: ToolCallContext): Promise<void> => {
      h.parseObject(await h.byName("board_post").execute(input, callCtx));
    };
    await post(
      { runId: handle.runId, from: "coordinator", text: "extra area chatter", channel: "extra" },
      coordCtx,
    );
    await post({ runId: handle.runId, from: "coordinator", text: "main status", channel: "main" }, coordCtx);
    await post(
      { runId: handle.runId, from: "coordinator", text: "@alpha ops brief", channel: "ops" },
      coordCtx,
    );
    await post({ runId: handle.runId, from: "alpha", text: "alpha status" }, alphaCtx);

    const read = async (
      input: Record<string, unknown>,
      callCtx: ToolCallContext,
    ): Promise<number[]> =>
      h
        .parseArray(await h.byName("board_read").execute(input, callCtx))
        .map((message) => Number(message["seq"]));

    expect(await read({ runId: handle.runId, member: "alpha" }, alphaCtx)).toEqual([2, 3, 4]);
    expect(await read({ runId: handle.runId, member: "alpha", channel: "*" }, alphaCtx)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(
      await read({ runId: handle.runId, member: "coordinator" }, coordCtx),
    ).toEqual([1, 2, 3, 4]);
    expect(
      await read(
        { runId: handle.runId, member: "monitor" },
        { agent: "monitor", sessionID: "ses_p2_588_read_monitor" },
      ),
    ).toEqual([1, 2, 3, 4]);
    expect(
      await read(
        { runId: handle.runId, member: "narrator-1" },
        { agent: "narrator-1", sessionID: "ses_p2_588_read_narrator" },
      ),
    ).toEqual([1, 2, 3, 4]);
  });

});

describe("P2 #609: double-@ standing-role forgery", () => {
  test("worker/general cannot forge coordinator/monitor/verifier/narrator with multi-@ prefixes", async () => {
    const h = setupPlugin();
    const cases: Array<{
      from: string;
      agent: string;
      kind?: string;
      seed?: string;
    }> = [
      { from: "@@coordinator", agent: "worker" },
      { from: "@@coordinator", agent: "worker", kind: "done" },
      { from: "@@monitor", agent: "worker" },
      { from: "@@verifier", agent: "general", seed: "verifier" },
      { from: "@@verifier-1", agent: "worker", seed: "verifier-1" },
      { from: "@@narrator", agent: "worker", seed: "narrator" },
      { from: "@@@coordinator", agent: "worker" },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const entry = cases[index]!;
      const handle = createRun(projectDir, { goal: `p2-609-forge-${index}` });
      if (entry.seed !== undefined) addMember(handle.runDir, { name: entry.seed });
      const input: Record<string, unknown> = {
        runId: handle.runId,
        from: entry.from,
        text: `forged ${entry.from} as ${entry.agent}`,
      };
      if (entry.kind !== undefined) input["kind"] = entry.kind;
      const result = await h.byName("board_post").execute(input, {
        agent: entry.agent,
        sessionID: `ses_p2_609_${index}`,
      });
      h.expectError(result);
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    }

    const control = createRun(projectDir, { goal: "p2-609-control" });
    h.expectError(
      await h.byName("board_post").execute(
        { runId: control.runId, from: "@coordinator", text: "control forge" },
        { agent: "worker", sessionID: "ses_p2_609_control" },
      ),
    );
    expect(readBoard(control.runDir, 0)).toEqual([]);
  });
});

describe("P2 #605: standing-role shard authorship on unbound records", () => {
  test("worker/general cannot post as verifier-1, monitor-1, or narrator-1 on unbound records", async () => {
    const h = setupPlugin();
    const shards = ["verifier-1", "monitor-1", "narrator-1"] as const;
    for (let shardIndex = 0; shardIndex < shards.length; shardIndex += 1) {
      const from = shards[shardIndex]!;
      for (const agent of ["worker", "general"] as const) {
        const handle = createRun(projectDir, { goal: `p2-605-${from}-${agent}` });
        addMember(handle.runDir, { name: from });
        const result = await h.byName("board_post").execute(
          {
            runId: handle.runId,
            from,
            text: `[done] brief=#1 forged-${agent}-as-${from}`,
            kind: "done",
          },
          { agent, sessionID: `ses_p2_605_${shardIndex}_${agent}` },
        );
        h.expectError(result);
        expect(readBoard(handle.runDir, 0)).toEqual([]);
      }
    }

    const control = createRun(projectDir, { goal: "p2-605-control" });
    h.expectError(
      await h.byName("board_post").execute(
        { runId: control.runId, from: "coordinator", text: "forged coordinator" },
        { agent: "worker", sessionID: "ses_p2_605_control" },
      ),
    );
    expect(readBoard(control.runDir, 0)).toEqual([]);
  });

  test("same-role verifier/monitor shards stay allowed; cross-role shard use is refused", async () => {
    const h = setupPlugin();
    const allowed: Array<{ from: string; agent: string }> = [
      { from: "verifier-1", agent: "verifier" },
      { from: "verifier-1", agent: "verifier-1" },
      { from: "monitor-1", agent: "monitor" },
      { from: "monitor-1", agent: "monitor-1" },
    ];
    for (let index = 0; index < allowed.length; index += 1) {
      const entry = allowed[index]!;
      const handle = createRun(projectDir, { goal: `p2-605-allow-${index}` });
      addMember(handle.runDir, { name: entry.from });
      const posted = h.parseObject(
        await h.byName("board_post").execute(
          { runId: handle.runId, from: entry.from, text: "legit shard post" },
          { agent: entry.agent, sessionID: `ses_p2_605_allow_${index}` },
        ),
      );
      expect(typeof posted["seq"]).toBe("number");
      expect(posted["from"]).toBe(entry.from);
    }

    const cross: Array<{ from: string; agent: string }> = [
      { from: "monitor-1", agent: "verifier" },
      { from: "verifier-1", agent: "monitor" },
    ];
    for (let index = 0; index < cross.length; index += 1) {
      const entry = cross[index]!;
      const handle = createRun(projectDir, { goal: `p2-605-cross-${index}` });
      addMember(handle.runDir, { name: entry.from });
      h.expectError(
        await h.byName("board_post").execute(
          { runId: handle.runId, from: entry.from, text: "cross role shard" },
          { agent: entry.agent, sessionID: `ses_p2_605_cross_${index}` },
        ),
      );
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    }
  });
});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

describe("monitor_wait timeout, quota and stall behavior (#560/#603)", () => {
  let __sectionEnv = __sharedEnv;
  beforeEach(() => { __applyEnv(__sectionEnv); });
  afterEach(() => { __applyEnv(__sharedEnv); });

// Isolate the XDG store in a temp dir BEFORE importing the plugin, mirroring
// tests/unit/plugin.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-monitor-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-monitor-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface P2Host {
  getCalls: unknown[];
  get: (arg?: unknown) => Promise<unknown>;
}

interface Captured {
  tools: ToolDefinition[];
  host: P2Host;
}

/** Minimal fake host: only `ctx.session.get` is needed by monitor_wait. */
function createCaptured(getImpl: (arg?: unknown) => Promise<unknown>): Captured {
  const tools: ToolDefinition[] = [];
  const host: P2Host = {
    getCalls: [],
    get: async (arg?: unknown) => {
      host.getCalls.push(arg);
      return getImpl(arg);
    },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session: { get: host.get },
  };
  plugin.setup(ctx);
  return { tools, host };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

interface MonitorOutcome {
  outcome: string;
  reason?: string;
  seq?: number;
  report?: {
    stalled?: boolean;
    cause?: string;
    waitingOn?: string[];
    citeSeqs?: number[];
    sinceSeq?: number | null;
    summary?: string;
  };
}

function parseMonitor(result: ToolResult): MonitorOutcome {
  return JSON.parse(resultText(result)) as MonitorOutcome;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Set TEAMWORK_HOST_TIMEOUT_MS for one test and always restore it. */
async function withHostTimeoutEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  process.env["TEAMWORK_HOST_TIMEOUT_MS"] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previous;
  }
}

/** Capture console.warn lines emitted while the scan reports best-effort failures. */
async function withCapturedWarns<T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

const monitorCtx = { agent: "monitor", sessionID: "ses_p2_monitor" };

function addQuotaMembers(
  runDir: string,
  names: readonly string[],
  sessionPrefix: string,
  state?: "working",
): void {
  for (const name of names) {
    addMember(runDir, {
      name,
      sessionID: `${sessionPrefix}${name}`,
      agent: "worker",
      quotaRemaining: 100,
    });
    if (state !== undefined) updateMember(runDir, name, { state });
  }
}

function quotaPosts(runDir: string): ReturnType<typeof readBoard> {
  return readBoard(runDir, 0).filter(
    (message) => message.from === "monitor" && message.text.includes("[quota]"),
  );
}

function stallPosts(runDir: string): ReturnType<typeof readBoard> {
  return readBoard(runDir, 0).filter(
    (message) => message.from === "monitor" && message.text.includes("[stall]"),
  );
}

describe("P2 plugin-monitor regressions (#560, #603)", () => {
  test("monitor_wait enforces per-call timeoutMs budget when hung session.get stalls quota scan (#560)", async () => {
    const { tools, host } = createCaptured(() => new Promise<never>(() => {}));
    const run = createRun(projectDir, { goal: "p2-560-hung-budget" });
    addQuotaMembers(run.runDir, ["alpha", "beta", "gamma"], "ses_p2_hung_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;
    const timeoutMs = 150;

    const measured = await withHostTimeoutEnv("500", async () =>
      withCapturedWarns(async () => {
        const started = Date.now();
        const outcome = parseMonitor(
          await wait({ runId: run.runId, timeoutMs }, monitorCtx),
        );
        return { outcome, elapsed: Date.now() - started };
      }),
    );
    const { outcome, elapsed } = measured.value;

    expect(outcome.outcome).toBe("timeout");
    expect(outcome.report?.stalled).toBe(false);
    expect(host.getCalls.length).toBeGreaterThan(0);
    // Pre-fix: serial scan awaits 3 * TEAMWORK_HOST_TIMEOUT_MS = ~1500ms.
    expect(elapsed).toBeLessThan(timeoutMs + 300);
  }, 10_000);

  test("monitor_wait quota scan is bounded/parallel and still delivers every [quota] alert (#560)", async () => {
    const names = ["alpha", "beta", "gamma", "delta"];
    // No lookup answers before all have started: a serial scan would never alert.
    let started = 0;
    const allStarted = Promise.withResolvers<void>();
    const { tools, host } = createCaptured(async () => {
      started += 1;
      if (started === names.length) allStarted.resolve();
      await allStarted.promise;
      return {
        tokens: { input: 80, output: 30, reasoning: 5, cache: { read: 999, write: 999 } },
        outcome: "succeeded",
      };
    });
    const run = createRun(projectDir, { goal: "p2-560-parallel-scan" });
    addQuotaMembers(run.runDir, names, "ses_p2_slow_");

    const wait = toolByName(tools, "monitor_wait").execute;
    const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 8_000 }, monitorCtx));

    expect(outcome.outcome).toBe("alerted");
    expect(outcome.report?.stalled).toBe(true);
    expect(host.getCalls).toHaveLength(4);
    const posted = quotaPosts(run.runDir);
    expect(posted).toHaveLength(4);
    for (const name of names) {
      expect(posted.some((message) => message.text.startsWith(`@${name} [quota]`))).toBe(true);
    }
    expect(stallPosts(run.runDir)).toHaveLength(1);
  }, 10_000);

  test("monitor_wait timeoutMs=0 bounds hung quota scan to one immediate slice (#560)", async () => {
    const { tools, host } = createCaptured(() => new Promise<never>(() => {}));
    const run = createRun(projectDir, { goal: "p2-560-timeout0-hung" });
    addQuotaMembers(run.runDir, ["alpha", "beta", "gamma"], "ses_p2_zero_hung_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;

    const measured = await withHostTimeoutEnv("1000", async () =>
      withCapturedWarns(async () => {
        const started = Date.now();
        const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
        return { outcome, elapsed: Date.now() - started };
      }),
    );
    const { outcome, elapsed } = measured.value;

    expect(outcome.outcome).toBe("timeout");
    expect(outcome.report?.stalled).toBe(false);
    expect(host.getCalls.length).toBeGreaterThan(0);
    // Pre-fix: serial scan awaits 3 * TEAMWORK_HOST_TIMEOUT_MS = ~3000ms.
    expect(elapsed).toBeLessThan(700);
  }, 10_000);

  test("monitor_wait timeoutMs=0 still posts quota alerts with instant session.get (#560)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 80, output: 30, reasoning: 5, cache: { read: 999, write: 999 } },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-560-timeout0-instant" });
    addQuotaMembers(run.runDir, ["alpha", "beta"], "ses_p2_zero_instant_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;

    const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
    expect(outcome.outcome).toBe("timeout");
    const posted = quotaPosts(run.runDir);
    expect(posted).toHaveLength(2);
    expect(posted.some((message) => message.text.startsWith("@alpha [quota]"))).toBe(true);
    expect(posted.some((message) => message.text.startsWith("@beta [quota]"))).toBe(true);
  });

  test("monitor_wait stays active across 6 quiet slices while a member is working (#603)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-603-working-quiet" });
    addMember(run.runDir, { name: "alice" });
    updateMember(run.runDir, "alice", { state: "working" });
    const wait = toolByName(tools, "monitor_wait").execute;

    for (let slice = 1; slice <= 6; slice += 1) {
      const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
      // Pre-fix: slice 5 returns {outcome:"dormant", reason:"quiet-ticks"}.
      expect(outcome.outcome).toBe("timeout");
      expect(outcome.reason).toBeUndefined();
      expect(outcome.report?.stalled).toBe(false);
    }
  }, 10_000);

  test("one stall is reported at most three times although each alert sets the coordinator to work", async () => {
    const { tools } = createCaptured(async () => ({ tokens: { input: 1, output: 1, reasoning: 0 }, outcome: "succeeded" }));
    const run = createRun(projectDir, { goal: "p2-stall-cap" });
    addMember(run.runDir, { name: "checker" });
    updateMember(run.runDir, "checker", { state: "waiting" });
    const wait = toolByName(tools, "monitor_wait").execute;
    const slices = async (count: number): Promise<void> => {
      for (let slice = 0; slice < count; slice += 1) {
        updateMember(run.runDir, "coordinator", { state: slice % 2 === 0 ? "waiting" : "working" });
        await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx);
      }
    };
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@checker run the tests" });
    await slices(24);
    expect(stallPosts(run.runDir)).toHaveLength(3);

    // Something happened since, so this is another stall.
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@checker are you there?" });
    await slices(2);
    expect(stallPosts(run.runDir)).toHaveLength(4);
  }, 10_000);

  test("queued [stall] alert still delivers after several working monitor slices (#603)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-603-working-then-stall" });
    addMember(run.runDir, { name: "alice" });
    updateMember(run.runDir, "alice", { state: "working" });
    const wait = toolByName(tools, "monitor_wait").execute;

    for (let slice = 1; slice <= 6; slice += 1) {
      const quiet = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
      expect(quiet.outcome).toBe("timeout");
      expect(quiet.report?.stalled).toBe(false);
    }

    updateMember(run.runDir, "alice", { state: "waiting" });
    appendBoardMessage(run.runDir, {
      from: "coordinator",
      text: "@alice finish the build and report",
    });

    const alerted = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
    expect(alerted.outcome).toBe("alerted");
    expect(alerted.report?.stalled).toBe(true);
    const posted = stallPosts(run.runDir);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.text.startsWith("@coordinator [stall] ")).toBe(true);
  }, 10_000);

});
  __sectionEnv = __snapshotEnv();
  __applyEnv(__sharedEnv);
});

afterAll(() => {
  __applyEnv(__originalEnv);
  rmSync(__sharedRoot, { recursive: true, force: true });
});
