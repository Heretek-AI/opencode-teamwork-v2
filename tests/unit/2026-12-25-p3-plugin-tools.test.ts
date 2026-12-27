import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  PluginContext,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store/config BEFORE dynamically importing core and plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-plugin-tools-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-p3-plugin-tools-config-"));
const tempDirs: string[] = [xdgDir, configDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;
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

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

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

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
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
