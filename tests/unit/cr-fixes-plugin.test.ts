import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import {
  addMember,
  appendBoardMessage,
  createChannel,
  createMemberWorkspace,
  createRun,
  getMember,
} from "../../src/core/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin (core
// reads XDG_DATA_HOME at call time, but set it early regardless).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-cr488-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-cr488-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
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

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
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
