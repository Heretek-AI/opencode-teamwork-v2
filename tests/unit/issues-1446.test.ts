import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { addMember, createChannel, createRun, listRuns, markMemberKilled } from "../../src/core/index.ts";

/** Issue #1446, the parts outside the verifier's shell parser. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "issue-1446-")));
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
const caller = { agent: "coordinator", sessionID: "ses_1446_coord" };
let counter = 0;

function host(model: Json = { id: "m", providerID: "p" }, session: Json = {}) {
  const tools = new Map<string, ToolDefinition>();
  const permission: HookHandler[] = [];
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: (_name: string, handler: HookHandler) => (permission.push(handler), { dispose: () => {} }) },
    session: {
      create: async () => ({ id: `ses_1446_${(counter += 1)}` }),
      prompt: async () => ({}),
      wait: async () => ({}),
      get: async () => ({ model: { id: "m", providerID: "p" }, outcome: "succeeded", tokens: { input: 1, output: 1 } }),
      context: async () => [{ role: "assistant", content: "{}" }],
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
      ...session,
    },
    model: { list: async () => ({ data: [model] }), default: async () => ({ data: { id: "m", providerID: "p" } }) },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const close = plugin.setup(ctx as never);
  open.push(close);
  const call = async (name: string, input: Json, as: Json = caller): Promise<string> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await tool.execute(input, as as never)).content.map((entry) => entry.text).join("\n");
  };
  const effect = (event: Json): unknown => {
    const judged: Json = { effect: "allow", ...event };
    for (const handler of permission) handler(judged as never);
    return judged["effect"];
  };
  return { call, effect, close };
}

let run: ReturnType<typeof createRun>;
beforeEach(() => {
  run = createRun(projectDir, { goal: "issue 1446" });
});

test("a refused start leaves no run behind", async () => {
  const h = host();
  const before = listRuns(projectDir).length;
  const refused: Json[] = [{ projectWorkspace: "relative/dir" }, { route: "teamwork_swe" }, { objectives: ["x".repeat(200_000)] }];
  for (const extra of refused) {
    expect(await h.call("start", { goal: "g", ...extra }, { agent: "build" })).toStartWith("ERROR:");
  }
  expect(listRuns(projectDir)).toHaveLength(before);
  expect(await h.call("start", { goal: "g" }, { agent: "build" })).not.toStartWith("ERROR:");
});

test("read-only swarm roles may not edit, whatever the host's own rules say", () => {
  const h = host();
  for (const agent of ["narrator", "monitor", "verifier"]) {
    for (const action of ["edit", "write", "apply_patch"]) {
      expect(h.effect({ action, agent, sessionID: "ses_x", resources: ["view.json"] })).toBe("deny");
    }
    expect(h.effect({ action: "read", agent, sessionID: "ses_x", resources: ["view.json"] })).toBe("allow");
  }
  expect(h.effect({ action: "edit", agent: "worker", sessionID: "ses_x", resources: ["a.ts"] })).toBe("allow");
});

test("an unusable quota field does not hide another spelling", async () => {
  const shown = async (quota: Json) => await host({ id: "m", providerID: "p", ...quota }).call("swarm_models", {});
  expect(await shown({ quotaRemaining: "", quota_remaining: 9 })).toContain("quota_remaining=9 ");
  expect(await shown({ quotaRemaining: {}, quota: { remaining: null, quota_remaining: "55" }, quotaResets: "", quota_resets: "noon" })).toContain(
    "quota_remaining=55 quota_resets=noon",
  );
});

test("killing twice answers in the same shape, and an inherit workspace is not called removed", async () => {
  const h = host();
  addMember(run.runDir, { name: "free", role: "worker" } as never);
  const kill = async () => JSON.parse(await h.call("swarm_kill", { runId: run.runId, name: "free" })) as Json;
  const first = await kill();
  const second = await kill();
  expect(first).toMatchObject({ outcome: "killed", sessionID: null, workspaceRemoved: false });
  expect(second).toEqual({ ...first, alreadyKilled: true });
});

test("a killed member may not change its channels", async () => {
  const h = host();
  createChannel(run.runDir, { name: "build" });
  addMember(run.runDir, { name: "narrator", role: "narrator", sessionID: "ses_narr", agent: "narrator" } as never);
  const subscribe = async () => await h.call("swarm_channel", { runId: run.runId, op: "subscribe", name: "build" }, { agent: "narrator", sessionID: "ses_narr" });
  expect(await subscribe()).not.toStartWith("ERROR:");
  markMemberKilled(run.runDir, "narrator");
  expect(await subscribe()).toContain("is killed");
});

test("a schema with empty prefixItems is refused", async () => {
  const script = JSON.stringify({ steps: [{ agent: { prompt: "go", schema: { type: "array", prefixItems: [] } } }] });
  expect(await host().call("workflow_run", { description: "w", script })).toContain("prefixItems must be a non-empty array");
});

/** The sessions whose depth record is marked as in use, from the project's store. */
function activeDepths(): string {
  const store = process.env["XDG_DATA_HOME"] ?? "";
  return readdirSync(store, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith("workflow-depth-active.json"))
    .map((path) => readFileSync(join(store, path), "utf8"))
    .join("\n");
}

test("unloading releases a swarm member's depth record, and a workflow's only once its session is gone", async () => {
  const swarm = host();
  const added = JSON.parse(await swarm.call("swarm_add", { runId: run.runId, name: "w1", brief: "go" })) as { members: Json[] };
  const memberSession = String(added.members[0]?.["sessionID"]);
  expect(activeDepths()).toContain(memberSession);
  swarm.close();
  expect(activeDepths()).not.toContain(memberSession);

  let removed: () => void = () => {};
  const removal = new Promise<void>((resolve) => (removed = resolve));
  let workflowSession = "";
  const busy = host(undefined, {
    create: async () => ({ id: (workflowSession = `ses_1446_wf_${(counter += 1)}`) }),
    wait: () => new Promise((resolve) => setTimeout(() => resolve({}), 60)),
    remove: async () => await removal,
  });
  const script = JSON.stringify({ steps: [{ agent: { prompt: "go", schema: { type: "object" }, opts: { model: { id: "m", providerID: "p" } } } }] });
  await busy.call("workflow_run", { description: "w", script, waitMsBeforeAsync: 20 });
  busy.close();
  expect(activeDepths()).toContain(workflowSession);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(activeDepths()).toContain(workflowSession);
  removed();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(activeDepths()).not.toContain(workflowSession);
});
