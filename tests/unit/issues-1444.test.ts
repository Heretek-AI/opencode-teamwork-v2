import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/plugin/index.ts";
import {
  addMember,
  appendBoardMessage,
  archiveChannel,
  createChannel,
  createRun,
  getMember,
  markMemberKilled,
  readBoard,
  subscribeMember,
  updateMember,
} from "../../src/core/index.ts";

/** Issue #1444: workflow accounting, swarm_add resume and fork, board channels, tool registration. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "issue-1444-")));
const projectDir = join(root, "project");
mkdirSync(projectDir, { recursive: true });
writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ subagent_depth: 5 }));
process.env["XDG_DATA_HOME"] = join(root, "xdg");

const plugin = (await import("../../src/plugin/index.ts")).default;
const open: Array<() => unknown> = [];

afterAll(() => {
  for (const close of open) close();
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
type HostCall = (input: Json) => unknown;
const caller = { agent: "coordinator", sessionID: "ses_1444_coord" };
const MODEL = { id: "m", providerID: "p" };
const SCHEMA = { type: "object" };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let counter = 0;

/** A host whose session calls can be replaced one by one; `tokens` is what `session.get` reports. */
function host(session: Record<string, HostCall> = {}, extra: { toolCall?: (name: string, args: Json) => unknown; models?: unknown; defaultModel?: unknown } = {}) {
  const tools = new Map<string, ToolDefinition>();
  const calls: Array<{ step: string; input: Json }> = [];
  const tokens = new Map<string, Json>();
  const defaults: Record<string, HostCall> = {
    create: () => ({ id: `ses_1444_${(counter += 1)}` }),
    prompt: () => ({}),
    wait: () => ({}),
    get: ({ sessionID }) => ({ id: sessionID, model: MODEL, outcome: "succeeded", time: { idle: 1 }, tokens: tokens.get(String(sessionID)) ?? { input: 1, output: 1 } }),
    context: () => [{ role: "assistant", content: "{}" }],
    interrupt: () => ({ interrupted: true }),
    remove: () => ({}),
    switchModel: () => ({}),
  };
  const api: Record<string, HostCall> = {};
  for (const [step, fn] of Object.entries({ ...defaults, ...session })) {
    api[step] = async (input: Json) => {
      calls.push({ step, input });
      return await fn(input);
    };
  }
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    session: api,
    model: {
      list: async () => extra.models ?? { data: [{ ...MODEL, variants: [] }] },
      default: async () => extra.defaultModel ?? { data: MODEL },
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  open.push(plugin.setup(ctx as never));
  // The host offers `tool.call` on the context of each tool call.
  const inCall = extra.toolCall === undefined ? {} : { tool: { call: async (name: string, args: Json) => extra.toolCall?.(name, args) } };
  const call = async (name: string, input: Json, as: Json = caller): Promise<string> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await tool.execute(input, { ...as, ...inCall } as never)).content.map((entry) => entry.text).join("\n");
  };
  const json = async (name: string, input: Json, as?: Json): Promise<Json> => {
    const text = await call(name, input, as);
    if (text.startsWith("ERROR:")) throw new Error(text);
    return JSON.parse(text) as Json;
  };
  const workflow = async (steps: unknown[], more: Json = {}): Promise<Json> =>
    await json("workflow_run", { description: `w${(counter += 1)}`, script: JSON.stringify({ steps }), ...more });
  const prompts = (): string[] => calls.filter((entry) => entry.step === "prompt").map((entry) => String(entry.input["text"]));
  return { call, json, workflow, calls, prompts, tokens };
}

const agent = (prompt: unknown, opts: Json = { model: MODEL }): Json => ({ agent: { prompt, schema: SCHEMA, opts } });
const errorOf = (result: Json): string => String((result["error"] as Json | undefined)?.["message"] ?? "");

let run: ReturnType<typeof createRun>;
beforeEach(() => {
  run = createRun(projectDir, { goal: "issue 1444" });
});

describe("#1444 workflow errors and templates", () => {
  test("the plugin's own permission denial counts as a denial", async () => {
    const h = host({}, { toolCall: () => "ERROR: teamwork permission denied: read-only role explorer may not edit" });
    expect(errorOf(await h.workflow([{ call: ["write", {}] }]))).toContain("call_tool write denied");
    const os = host({}, { toolCall: () => "ERROR: /etc/shadow: permission denied" });
    expect(errorOf(await os.workflow([{ call: ["read", {}] }]))).toContain("call_tool read failed");
  });

  test("a structured value keeps its full text in a template", async () => {
    const h = host();
    const big = { text: "x".repeat(900), end: "line one\nline two", output: "not alone" };
    await h.workflow([{ bindings: { big: { $args: true } } }, agent({ $template: "use {{big}}" })], { args: big });
    expect(h.prompts()[0]).toContain(JSON.stringify(big));
  });

  test("an agent without a schema is refused before its prompt is evaluated", async () => {
    const called: string[] = [];
    const h = host({}, { toolCall: (name) => (called.push(name), "ok") });
    const prompt = { $call: ["write", {}] };
    expect(errorOf(await h.workflow([{ agent: { prompt } }]))).toContain("schema is required");
    expect(errorOf(await h.workflow([{ agentMany: { items: [1], prompt } }]))).toContain("schema is required");
    expect(called).toEqual([]);
    expect((await h.workflow([{ agentMany: { items: [], prompt } }]))["status"]).toBe("completed");
  });

  test("agent names are trimmed", async () => {
    const h = host();
    await h.workflow([agent("go", { role: " worker ", model: MODEL, workspace: " inherit " })]);
    expect(h.calls.find((entry) => entry.step === "create")?.input["agent"]).toBe("worker");
  });

  test("a sibling's budget breach is the error the workflow reports", async () => {
    const h = host(
      { get: ({ sessionID }) => ({ id: sessionID, model: MODEL, outcome: "succeeded", tokens: { input: 500, output: 1 } }) },
      { toolCall: async (_name, args) => (args["item"] === "0" ? "go" : await new Promise((resolve) => setTimeout(() => resolve("late"), 400))) },
    );
    const many = {
      agentMany: {
        items: [0, 1],
        // The second item waits inside a tool call while the first one overspends.
        prompt: { $call: ["read", { item: { $template: "{{item}}" } }] },
        schema: SCHEMA,
        opts: { model: MODEL },
      },
    };
    const result = await h.workflow([{ budget: { limits: { max_tokens: 10 }, steps: [many] } }]);
    expect((result["error"] as Json)["name"]).toBe("BudgetExceeded");
  });
});

describe("#1444 workflow token accounting", () => {
  test("a reused session is charged for its own turn only", async () => {
    const reused = `ses_reused_${(counter += 1)}`;
    addMember(run.runDir, { name: "reused", role: "worker", sessionID: reused, agent: "worker" } as never);
    let spent = 1000;
    const h = host({
      prompt: () => ((spent += 20), {}),
      get: ({ sessionID }) => ({ id: sessionID, model: MODEL, outcome: "succeeded", tokens: { input: spent, output: 0 } }),
    });
    const steps = [{ budget: { limits: { max_tokens: 50 }, steps: [agent("again", { sessionID: reused }), { return: { $tokens_used: true } }] } }];
    const result = await h.workflow(steps, { runId: run.runId });
    expect(errorOf(result)).toBe("");
    expect(JSON.stringify(result["result"])).toContain("20");
    const over = [{ budget: { limits: { max_tokens: 10 }, steps: [agent("again", { sessionID: reused })] } }];
    expect((await h.workflow(over, { runId: run.runId }))["status"]).toBe("failed");
  });

  test("cache tokens reported under two names count once, and negative counts are ignored", async () => {
    const measure = async (tokens: Json): Promise<unknown> => {
      const h = host({ get: ({ sessionID }) => ({ id: sessionID, model: MODEL, outcome: "succeeded", tokens }) });
      return ((await h.workflow([agent("go"), { return: { $tokens_used: true } }]))["result"] as Json)["total_tokens"];
    };
    expect(await measure({ input: 10, output: 5, cache: { read: 7, write: 3 }, cache_read: 7, cache_write: 3 })).toBe(25);
    expect(await measure({ input: 10, output: 5, cache_read: 7 })).toBe(22);
    expect(await measure({ input: -10, output: 5 })).toBe(5);
  });
});

describe("#1444 trajectory", () => {
  test("object-shaped tools are found and a negative index is not used", async () => {
    const messages = [
      { type: "tool", tool: { name: "read" }, index: -4 },
      { type: "tool", tool: 7, toolName: "read" },
      { type: "assistant", parts: [{ tool: { name: "grep" } }] },
    ];
    const h = host({ context: () => messages });
    const read = await h.workflow([{ trajectory: { tools: ["read"] } }]);
    expect(read["result"]).toHaveLength(2);
    expect((await h.workflow([{ trajectory: { tools: ["grep"] } }]))["result"]).toHaveLength(1);
    expect((await h.workflow([{ trajectory: { min_index: 0, max_index: 0 } }]))["result"]).toHaveLength(1);
  });
});

describe("#1444 swarm_add", () => {
  test("a resumed member gets the newly declared flags", async () => {
    const h = host();
    const add = { runId: run.runId, name: "w1", brief: "do it" };
    await h.json("swarm_add", add);
    await h.json("swarm_add", { ...add, isolated: true, autoResume: true, maxAutoResumes: 2 });
    expect(getMember(run.runDir, "w1")).toMatchObject({ isolated: true, autoResume: true, maxAutoResumes: 2 });
  });

  test("a resume that prompts nobody reports no fork", async () => {
    const h = host({ context: () => [{ role: "user", content: "EARLIER TALK" }] });
    const add = { runId: run.runId, name: "w1", brief: "do it", fork: { sessionID: caller.sessionID } };
    const first = await h.json("swarm_add", add);
    expect((first["members"] as Json[])[0]?.["forkMode"]).toBe("context-injection");
    const again = await h.json("swarm_add", add);
    expect((again["members"] as Json[])[0]).toMatchObject({ resumed: true });
    expect((again["members"] as Json[])[0]?.["forkMode"]).toBeUndefined();
    expect(h.prompts()).toHaveLength(1);
  });

  test("a different brief on a new line after the name still blocks the resume", async () => {
    addMember(run.runDir, { name: "w1", role: "worker", sessionID: `ses_w1_${(counter += 1)}`, agent: "worker" } as never);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@w1\nsome other job" });
    const h = host();
    expect(await h.call("swarm_add", { runId: run.runId, name: "w1", brief: "do it" })).toStartWith("ERROR:");
  });

  test("one member's copied context does not reach a sibling the host forked", async () => {
    let forks = 0;
    const h = host({
      context: () => [{ role: "user", content: "EARLIER TALK" }],
      fork: () => {
        if ((forks += 1) === 1) throw new Error("busy");
        return { id: `ses_fork_${(counter += 1)}` };
      },
    });
    const added = await h.json("swarm_add", {
      runId: run.runId, name: "team", brief: "base", fork: { sessionID: caller.sessionID }, tasks: ["first", "second"],
    });
    expect((added["members"] as Json[]).map((member) => member["forkMode"])).toEqual(["context-injection", "native"]);
    expect(h.prompts()[0]).toContain("EARLIER TALK");
    expect(h.prompts()[1]).not.toContain("EARLIER TALK");
  });

  test("a fork that answers after its timeout is removed", async () => {
    const previous = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    process.env["TEAMWORK_HOST_TIMEOUT_MS"] = "200";
    try {
      const h = host({ fork: () => new Promise((resolve) => setTimeout(() => resolve({ id: "ses_late_fork" }), 500)) });
      await h.json("swarm_add", { runId: run.runId, name: "w1", brief: "go", fork: { sessionID: caller.sessionID } });
      await sleep(600);
      expect(h.calls.some((entry) => entry.step === "remove" && entry.input["sessionID"] === "ses_late_fork")).toBe(true);
    } finally {
      if (previous === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
      else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previous;
    }
  });

  test("a refused bind gives the workflow its agent slot back", async () => {
    let created = 0;
    const h = host({
      create: () => {
        // A kill that lands while the host creates the session makes the bind fail.
        if ((created += 1) === 1) markMemberKilled(run.runDir, "w1");
        return { id: `ses_bind_${(counter += 1)}` };
      },
    });
    // A nested workflow's failure comes back as its result, so the parent goes on.
    const nested = {
      description: "nested",
      runId: run.runId,
      script: JSON.stringify({ steps: [{ call: ["swarm_add", { runId: run.runId, name: "w1", brief: "go" }] }] }),
    };
    const steps = [{ budget: { limits: { max_agents: 1 }, steps: [{ call: ["workflow_run", nested] }, agent("still allowed")] } }];
    const result = await h.workflow(steps, { runId: run.runId });
    expect(errorOf(result)).toBe("");
    expect(h.prompts().at(-1)).toContain("still allowed");
    expect(h.calls.filter((entry) => entry.step === "remove").length).toBeGreaterThan(0);
  });

  test("a host that answers a plain false did not interrupt the member", async () => {
    const h = host({ interrupt: () => false });
    await h.json("swarm_add", { runId: run.runId, name: "w1", brief: "go" });
    expect(JSON.stringify(await h.json("swarm_kill", { runId: run.runId, name: "w1" }))).toContain('"interrupted":false');
  });
});

describe("#1444 board channels", () => {
  test("a post without a channel skips an archived one", async () => {
    const h = host();
    const sessionID = `ses_poster_${(counter += 1)}`;
    addMember(run.runDir, { name: "poster", role: "worker", sessionID, agent: "worker" } as never);
    for (const channel of ["old", "new"]) {
      createChannel(run.runDir, { name: channel });
      subscribeMember(run.runDir, "poster", channel);
    }
    updateMember(run.runDir, "poster", { channels: ["old", "new"] } as never);
    archiveChannel(run.runDir, "old");
    const as = { agent: "worker", sessionID };
    await h.json("board_post", { runId: run.runId, from: "poster", text: "hello" }, as);
    expect(readBoard(run.runDir, 0).at(-1)?.channel).toBe("new");
    expect(await h.call("board_post", { runId: run.runId, from: "poster", text: "hello", channel: "old" }, as)).toContain("archived");
    archiveChannel(run.runDir, "new");
    await h.json("board_post", { runId: run.runId, from: "poster", text: "again" }, as);
    expect(readBoard(run.runDir, 0).at(-1)?.channel ?? "main").toBe("main");
  });
});

describe("#1444 models", () => {
  test("a default model given as text is shown", async () => {
    expect(await host({}, { defaultModel: "p/m" }).call("swarm_models", {})).toContain("default: p/m");
    expect(await host({}, { defaultModel: { data: "p/m2" } }).call("swarm_models", {})).toContain("default: p/m2");
  });

  test("an exact name wins over an earlier entry that differs in case", async () => {
    const h = host({}, { models: { data: [{ ...MODEL, name: "FAST" }, { ...MODEL, name: "fast" }, { id: "n", providerID: "p", name: "Fast" }] } });
    const added = await h.json("swarm_add", { runId: run.runId, name: "w1", brief: "go", model: "fast" });
    expect((added["members"] as Json[])[0]?.["model"]).toMatchObject(MODEL);
  });
});

describe("#1444 tool registration", () => {
  test("no tool stays usable when two overlapping registrations both fail, whichever settles first", async () => {
    for (const order of [[0, 1], [1, 0]] as const) {
      const fires: Array<Array<(error: Error) => void>> = [[], []];
      const dispatch: { register?: (editor: unknown) => void } = {};
      const logs: string[] = [];
      const ctx = {
        location: { directory: projectDir },
        tool: {
          transform: (fn: (editor: unknown) => void) => {
            dispatch.register = fn;
            return { dispose: () => {} };
          },
          hook: () => ({ dispose: () => {} }),
        },
        permission: { hook: () => ({ dispose: () => {} }) },
        log: { info: (text: string) => logs.push(text), warn: (text: string) => logs.push(text), error: () => {}, debug: () => {} },
      };
      open.push(plugin.setup(ctx as never));
      for (const fire of [0, 1]) {
        dispatch.register?.({
          namespace: () => {},
          add: () => new Promise((_resolve, reject) => fires[fire]?.push(reject)),
        });
      }
      await sleep(10);
      for (const fire of order) {
        for (const reject of fires[fire] ?? []) reject(new Error("refused"));
        await sleep(10);
      }
      expect(logs.filter((line) => line.includes("registered 0 tools")).length).toBeGreaterThan(0);
    }
  });
});
