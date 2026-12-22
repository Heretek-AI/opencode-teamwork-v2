import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin (core
// reads XDG_DATA_HOME at call time, but set it early regardless).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-plugin-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-plugin-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const plugin = (await import("../../src/plugin/index.ts")).default;

beforeAll(() => {
  process.env["XDG_DATA_HOME"] = xdgDir;
});

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  namespaces: Array<{ name: string; description: string }>;
  permissionHandlers: Map<string, HookHandler>;
  beforeHandlers: HookHandler[];
}

function fakeContext(options?: { throwOnPermissionHook?: boolean }): Captured {
  const tools: ToolDefinition[] = [];
  const namespaces: Array<{ name: string; description: string }> = [];
  const permissionHandlers = new Map<string, HookHandler>();
  const beforeHandlers: HookHandler[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) =>
        fn({
          namespace: (ns) => namespaces.push(ns),
          add: (tool) => tools.push(tool),
        }),
      execute: {
        before: (handler: HookHandler) => beforeHandlers.push(handler),
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (options?.throwOnPermissionHook) throw new Error("boom-permission");
        permissionHandlers.set(name, handler);
      },
    },
  };
  return { ctx, tools, namespaces, permissionHandlers, beforeHandlers };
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

function extractMessages(parsed: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
  if (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { messages?: unknown }).messages)) {
    return (parsed as { messages: Array<Record<string, unknown>> }).messages;
  }
  throw new Error(`expected message array, got: ${JSON.stringify(parsed)}`);
}

const EXPECTED_TOOLS = [
  "ping",
  "run_create",
  "run_list",
  "board_post",
  "board_read",
  "board_wait",
  "view_write",
  "plan_write",
] as const;

describe("plugin scaffold (GROUND_TRUTH §9 shape)", () => {
  test("default export is a plain object with id + setup, not a callable", () => {
    expect(typeof plugin).toBe("object");
    expect(plugin.id).toBe("opencode-teamwork");
    expect(typeof plugin.setup).toBe("function");
  });

  test("setup registers the teamwork namespace and all 8 tools with strict schemas", () => {
    const { ctx, tools, namespaces } = fakeContext();
    const cleanup = plugin.setup(ctx);
    expect(typeof cleanup).toBe("function");
    expect(namespaces).toEqual([{ name: "teamwork", description: expect.any(String) }]);
    expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOLS]);
    for (const tool of tools) {
      expect(tool.options).toEqual({ namespace: "teamwork", codemode: false });
      expect(tool.input.type).toBe("object");
      expect(tool.input.additionalProperties).toBe(false);
    }
    expect(toolByName(tools, "board_post").input.required).toEqual(["runId", "from", "text"]);
    expect(toolByName(tools, "board_wait").input.required).toEqual(["runId", "member", "sinceSeq"]);
    expect(toolByName(tools, "view_write").input.required).toEqual(["runId", "view"]);
    expect(toolByName(tools, "plan_write").input.required).toEqual(["runId", "plan"]);
    expect(toolByName(tools, "run_create").input.required ?? []).toEqual([]);
    expect(toolByName(tools, "board_read").input.required).toEqual(["runId"]);
  });

  test("ping execute replies pong, echoing an optional message", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const execute = toolByName(tools, "ping").execute;
    const plain = await execute({});
    expect(plain.content).toEqual([{ type: "text", text: "pong" }]);
    const echoed = await execute({ message: "hi" });
    expect(echoed.content).toEqual([{ type: "text", text: "pong:hi" }]);
  });

  test("ping rejects invalid message type and unknown fields with ERROR content", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const execute = toolByName(tools, "ping").execute;
    expectError(await execute({ message: 42 }));
    expectError(await execute({ bogus: true }));
  });
});

describe("run + board roundtrip (temp XDG store)", () => {
  test("run_create -> board_post -> board_read roundtrips; run_list sees the run", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);

    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "ship the plugin" }),
    ) as { runId?: unknown; path?: unknown };
    expect(typeof created.runId).toBe("string");
    expect(created.runId).toMatch(/^[a-z0-9-]{1,40}$/);
    expect(typeof created.path).toBe("string");
    expect(created.path).toContain(created.runId as string);
    const runId = created.runId as string;

    const posted = parseJsonText(
      await toolByName(tools, "board_post").execute({
        runId,
        from: "coordinator",
        text: "@alice first brief",
      }),
    ) as { seq?: unknown; text?: unknown };
    expect(posted.text).toBe("@alice first brief");
    expect(typeof posted.seq).toBe("number");

    const read = extractMessages(
      parseJsonText(await toolByName(tools, "board_read").execute({ runId })),
    );
    expect(read).toHaveLength(1);
    expect(read[0]?.["text"]).toBe("@alice first brief");
    expect(read[0]?.["from"]).toBe("coordinator");

    const listed = parseJsonText(await toolByName(tools, "run_list").execute({}));
    const runs = Array.isArray(listed) ? listed : (listed as { runs: unknown[] }).runs;
    expect(Array.isArray(runs)).toBe(true);
    expect(
      (runs as Array<Record<string, unknown>>).some(
        (run) => run["runId"] === runId,
      ),
    ).toBe(true);
  });

  test("board_wait wake filtering: @own and @all wake, others and own posts do not", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({}),
    ) as { runId: string };
    const runId = created.runId;
    const post = toolByName(tools, "board_post").execute;
    await post({ runId, from: "coordinator", text: "@alice hello alice" });
    await post({ runId, from: "coordinator", text: "@bob for bob only" });
    await post({ runId, from: "coordinator", text: "@all news for everyone" });
    await post({ runId, from: "alice", text: "@alice talking to myself" });

    const woken = extractMessages(
      parseJsonText(
        await toolByName(tools, "board_wait").execute({ runId, member: "alice", sinceSeq: 0 }),
      ),
    );
    const texts = woken.map((message) => String(message["text"]));
    expect(texts).toContain("@alice hello alice");
    expect(texts).toContain("@all news for everyone");
    expect(texts).not.toContain("@bob for bob only");
    expect(texts).not.toContain("@alice talking to myself");

    const none = extractMessages(
      parseJsonText(
        await toolByName(tools, "board_wait").execute({ runId, member: "alice", sinceSeq: 999 }),
      ),
    );
    expect(none).toEqual([]);
  });

  test("view_write and plan_write delegate §8 validation to core and succeed on valid shapes", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "artifacts" }),
    ) as { runId: string };
    const runId = created.runId;

    const view = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-21T00:00:00.000Z",
      headline: "building the plugin",
      phase: { label: "build", index: 1, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "ship it",
      running_summary: "in progress",
      threads: [{ id: "main", state: "active" }],
      reel: { frames: ["first", "second"] },
    };
    const viewResult = parseJsonText(
      await toolByName(tools, "view_write").execute({ runId, view }, { agent: "narrator" }),
    ) as { ok?: unknown };
    expect(viewResult.ok).toBe(true);

    const plan = {
      goal: { title: "ship the rebuilt plugin", line: "one line goal" },
      tasks: { alice: "do the thing" },
      threads: [{ id: "main", title: "main thread", goal: "main goal", tasks: ["t1"] }],
    };
    const planResult = parseJsonText(
      await toolByName(tools, "plan_write").execute({ runId, plan }, { agent: "coordinator" }),
    ) as { ok?: unknown };
    expect(planResult.ok).toBe(true);

    // Invalid shapes are core's call: fail closed with ERROR content.
    // Authorize first (narrator) so this exercises core validation, not the
    // agent gate (CodeRabbit #111); unknown-agent denial is tested below.
    const invalidViewText = expectError(
      await toolByName(tools, "view_write").execute({ runId, view: {} }, { agent: "narrator" }),
    );
    // Prove core validation (not the agent gate) rejected it: exact message.
    expect(invalidViewText).toBe('ERROR: view is missing required key "version"');
    expect(invalidViewText).not.toContain("view_write denied");
    // Authorize first (coordinator) so this exercises core validation, not the agent gate (#113).
    const invalidPlanText = expectError(
      await toolByName(tools, "plan_write").execute({ runId, plan: {} }, { agent: "coordinator" }),
    );
    expect(invalidPlanText).toContain("plan is missing required key");
  });
});

describe("fail-closed input validation", () => {
  test("invalid runId, missing fields, and unknown fields yield ERROR content (never throw)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const post = toolByName(tools, "board_post").execute;
    const read = toolByName(tools, "board_read").execute;
    const wait = toolByName(tools, "board_wait").execute;

    expectError(await post({ runId: "BAD!!/", from: "coordinator", text: "hi" }));
    expectError(await read({ runId: "../escape" }));
    expectError(await post({ runId: "valid-id-1" }));
    expectError(await post({ from: "coordinator", text: "hi" }));
    expectError(await wait({ runId: "valid-id-1", sinceSeq: 0 }));
    expectError(await wait({ runId: "valid-id-1", member: "alice", sinceSeq: -1 }));
    expectError(await wait({ runId: "valid-id-1", member: "alice", sinceSeq: 1.5 }));
    expectError(await toolByName(tools, "run_list").execute({ bogus: 1 }));
    expectError(await toolByName(tools, "run_create").execute({ goal: 7 }));
    // Well-formed id for a run that does not exist: core loadRun refuses.
    expectError(await read({ runId: "no-such-run" }));
  });
});

describe("hooks (best-effort, unverified deny-mutation — M4 proves)", () => {
  test("permission.evaluate denies shell for narrator/monitor only", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");

    const denied: Record<string, unknown> = { agent: "narrator", action: "shell", effect: "allow" };
    handler(denied);
    expect(denied["effect"]).toBe("deny");

    const deniedMonitor: Record<string, unknown> = { agent: "team/monitor", action: "shell", effect: "allow" };
    handler(deniedMonitor);
    expect(deniedMonitor["effect"]).toBe("deny");

    const workerShell: Record<string, unknown> = { agent: "alice", action: "shell", effect: "allow" };
    handler(workerShell);
    expect(workerShell["effect"]).toBe("allow");

    const narratorRead: Record<string, unknown> = { agent: "narrator", action: "read", effect: "allow" };
    handler(narratorRead);
    expect(narratorRead["effect"]).toBe("allow");
  });

  test("permission handler does not throw on a frozen event", () => {
    const { ctx, permissionHandlers } = fakeContext();
    plugin.setup(ctx);
    const handler = permissionHandlers.get("evaluate");
    if (!handler) throw new Error("permission evaluate handler not registered");
    const frozen = Object.freeze({ agent: "narrator", action: "shell", effect: "allow" });
    expect(() => handler(frozen)).not.toThrow();
  });

  test("tool.execute.before denies view_write from non-narrator/coordinator agents only", () => {
    const { ctx, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    expect(beforeHandlers.length).toBeGreaterThan(0);
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("tool.execute.before handler not registered");

    const workerView: Record<string, unknown> = { tool: "view_write", agent: "alice", effect: "allow" };
    handler(workerView);
    expect(workerView["effect"]).toBe("deny");

    const narratorView: Record<string, unknown> = { tool: "teamwork_view_write", agent: "narrator", effect: "allow" };
    handler(narratorView);
    expect(narratorView["effect"]).toBe("allow");

    const workerPost: Record<string, unknown> = { tool: "board_post", agent: "alice", effect: "allow" };
    handler(workerPost);
    expect(workerPost["effect"]).toBe("allow");
  });

  test("view_write fails closed for unknown/lookalike agents (F2/F4 regression)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "gate" }),
    ) as { runId: string };
    const view = {
      version: 1,
      as_of_seq: 1,
      updated_at: "2026-12-21T00:00:00.000Z",
      headline: "gate check",
      phase: { label: "build", index: 1, total: 1 },
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      goal: "ship it",
      running_summary: "in progress",
      threads: [{ id: "main", state: "active" }],
      reel: { frames: ["first", "second"] },
    };
    const viewWrite = toolByName(tools, "view_write");
    // No call context at all (agent unknown): previously allowed, now denied.
    expectError(await viewWrite.execute({ runId: created.runId, view }));
    // Lookalike agent names must not pass the exact-match allow gate.
    expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "worker-coordinator" }));
    expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "alice" }));
    // Exact narrator/coordinator identities still pass.
    const ok = parseJsonText(
      await viewWrite.execute({ runId: created.runId, view }, { agent: "narrator" }),
    ) as { ok?: unknown };
    expect(ok.ok).toBe(true);
  });

  test("board_post binds standing-role agents to their own member name (#113)", async () => {
    const { ctx, tools } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "identity" }),
    ) as { runId: string };
    const post = toolByName(tools, "board_post").execute;
    // Standing-role sessions must post as themselves (no spoofed authorship).
    const spoofed = expectError(
      await post({ runId: created.runId, from: "alice", text: "@alice fake brief" }, { agent: "coordinator" }),
    );
    expect(spoofed).toContain("board_post denied");
    expectError(
      await post({ runId: created.runId, from: "coordinator", text: "hi" }, { agent: "narrator" }),
    );
    // Exact role posting as itself passes (case-insensitive).
    const own = parseJsonText(
      await post({ runId: created.runId, from: "coordinator", text: "@alice brief" }, { agent: "Coordinator" }),
    ) as { seq?: unknown };
    expect(typeof own.seq).toBe("number");
    // Worker sessions keep instance member names (@alice wake routing).
    const workerPost = parseJsonText(
      await post({ runId: created.runId, from: "alice", text: "@coordinator [done] x" }, { agent: "worker" }),
    ) as { seq?: unknown };
    expect(typeof workerPost.seq).toBe("number");
    // Unknown/absent agent stays unconstrained (only exact standing roles
    // bind), matching the default-agent E2E flow.
    const unknownPost = parseJsonText(
      await post({ runId: created.runId, from: "coordinator", text: "@bob hi" }),
    ) as { seq?: unknown };
    expect(typeof unknownPost.seq).toBe("number");
  });

  test("plan_write fails closed for non-coordinator agents (#113)", async () => {
    const { ctx, tools, beforeHandlers } = fakeContext();
    plugin.setup(ctx);
    const created = parseJsonText(
      await toolByName(tools, "run_create").execute({ goal: "plan gate" }),
    ) as { runId: string };
    const plan = {
      goal: { title: "ship the rebuilt plugin", line: "one line goal" },
      tasks: { alice: "do the thing" },
      threads: [{ id: "main", title: "main thread", goal: "main goal", tasks: ["t1"] }],
    };
    const planWrite = toolByName(tools, "plan_write");
    // No call context (agent unknown): previously allowed, now denied.
    expectError(await planWrite.execute({ runId: created.runId, plan }));
    expectError(await planWrite.execute({ runId: created.runId, plan }, { agent: "narrator" }));
    expectError(await planWrite.execute({ runId: created.runId, plan }, { agent: "worker-coordinator" }));
    const ok = parseJsonText(
      await planWrite.execute({ runId: created.runId, plan }, { agent: "coordinator" }),
    ) as { ok?: unknown };
    expect(ok.ok).toBe(true);
    // The tool.execute.before hook mirrors the gate (best-effort).
    const handler = beforeHandlers[0];
    if (!handler) throw new Error("expected a tool.execute.before handler");
    const denied: Record<string, unknown> = { tool: "teamwork_plan_write", agent: "alice", effect: "allow" };
    handler(denied);
    expect(denied["effect"]).toBe("deny");
    const allowed: Record<string, unknown> = { tool: "plan_write", agent: "coordinator", effect: "allow" };
    handler(allowed);
    expect(allowed["effect"]).toBe("allow");
  });

  test("a throwing permission registrar does not break setup; cleanup returns notes", () => {
    const { ctx, tools } = fakeContext({ throwOnPermissionHook: true });
    let cleanup: ReturnType<typeof plugin.setup> | undefined;
    expect(() => {
      cleanup = plugin.setup(ctx);
    }).not.toThrow();
    expect(tools.map((tool) => tool.name)).toContain("ping");
    if (!cleanup) throw new Error("setup returned no cleanup");
    const notes = cleanup();
    expect(notes.join("\n")).toContain("permission");
    expect(notes.join("\n")).toContain("boom-permission");
    // Handlers are also exposed on the cleanup return for returning-hooks hosts.
    expect(typeof cleanup.hooks["permission.evaluate"]).toBe("function");
    expect(typeof cleanup.hooks["tool.execute.before"]).toBe("function");
  });
});
