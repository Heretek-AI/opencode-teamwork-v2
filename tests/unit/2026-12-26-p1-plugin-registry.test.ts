import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

// #818: cross-setup isolation of the plugin tool execute registry used by
// workflow `call_tool` fallback dispatch and host bare-name alias resolution.
// Isolate the XDG store BEFORE importing core and the plugin (mirrors sibling
// plugin suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-1226-p1-registry-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const { listRunsDetailed } = await import("../../src/core/index.ts");
const { default: plugin } = await import("../../src/plugin/index.ts");

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProject(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-1226-p1-registry-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorOf(out: Record<string, unknown>): { name: string; message: string } {
  const record = asRecord(out["error"]);
  return { name: String(record["name"] ?? ""), message: String(record["message"] ?? "") };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

type AddOutcome = "accept" | "reject" | "throw";

interface SetupHarness {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
}

function setupPlugin(
  projectDir: string,
  outcomeFor: (tool: ToolDefinition) => AddOutcome = () => "accept",
): SetupHarness {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            const outcome = outcomeFor(tool);
            if (outcome === "throw") throw new Error(`host rejected ${tool.name}`);
            if (outcome === "reject") return false;
            tools.push(tool);
            return true;
          },
        });
      },
      hook: () => {},
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup };
}

const COORDINATOR: ToolCallContext = { agent: "coordinator", sessionID: "ses_registry" };

async function runWorkflow(
  workflowRun: ToolDefinition,
  description: string,
  steps: unknown[],
  callCtx: ToolCallContext = COORDINATOR,
): Promise<Record<string, unknown>> {
  const result = await workflowRun.execute(
    { description, script: JSON.stringify({ steps }) },
    callCtx,
  );
  return asRecord(JSON.parse(resultText(result)));
}

async function callPing(
  workflowRun: ToolDefinition,
  message: string,
  callCtx: ToolCallContext = COORDINATOR,
): Promise<Record<string, unknown>> {
  return runWorkflow(
    workflowRun,
    `call-ping-${message}`,
    [{ call: ["ping", { message }] }, { return: { ok: true } }],
    callCtx,
  );
}

function expectPingCompleted(out: Record<string, unknown>, message: string): void {
  expect(out["status"]).toBe("completed");
  expect(Array.isArray(out["logs"])).toBe(true);
  expect((out["logs"] as unknown[]).map(String)).toContain(`step: pong:${message}`);
  expect(out["result"]).toEqual({ ok: true });
}

describe("#818 per-setup tool execute registry isolation", () => {
  test("rejected ping add in setup 2 does not delete setup 1's fallback handler", async () => {
    const p1 = freshProject("p1-reject");
    const p2 = freshProject("p2-reject");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "before"), "before");

      setup2 = setupPlugin(p2, (tool) => (tool.name === "ping" ? "reject" : "accept"));
      const wf2 = toolByName(setup2.tools, "workflow_run");

      // Before #818: setup 2's rejected ping add deleted the process-global
      // registry entry, breaking setup 1's fallback dispatch.
      expectPingCompleted(await callPing(wf1, "after"), "after");

      // Setup 2 itself rejected ping, so its own dispatch stays unknown.
      const setup2Ping = await callPing(wf2, "rejected");
      expect(setup2Ping["status"]).toBe("failed");
      expect(errorOf(setup2Ping).message).toContain("unknown tool ping");
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("throwing add in setup 2 does not delete setup 1's fallback handler", async () => {
    const p1 = freshProject("p1-throw");
    const p2 = freshProject("p2-throw");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "before"), "before");

      setup2 = setupPlugin(p2, () => "throw");
      expect(setup2.tools).toEqual([]);

      // Before #818: every throwing add pruned the shared registry entry,
      // wiping setup 1's handlers even though setup 2 registered nothing.
      expectPingCompleted(await callPing(wf1, "after"), "after");
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("setup 2 overwrite does not divert setup 1 workflow run_create into another project", async () => {
    const p1 = freshProject("p1-registry");
    const p2 = freshProject("p2-registry");
    const setup1 = setupPlugin(p1);
    const setup2 = setupPlugin(p2);
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const wf2 = toolByName(setup2.tools, "workflow_run");

      const out1 = await runWorkflow(wf1, "create-run-p1", [
        { call: ["run_create", { goal: "goal-in-p1" }] },
        { return: { ok: true } },
      ]);
      expect(out1["status"]).toBe("completed");
      expect(out1["result"]).toEqual({ ok: true });

      const out2 = await runWorkflow(wf2, "create-run-p2", [
        { call: ["run_create", { goal: "goal-in-p2" }] },
        { return: { ok: true } },
      ]);
      expect(out2["status"]).toBe("completed");
      expect(out2["result"]).toEqual({ ok: true });

      // Before #818: both run_create calls dispatched through setup 2's
      // overwritten handler and landed in p2's store.
      expect(listRunsDetailed(p1).runs.map((run) => run.goal)).toEqual(["goal-in-p1"]);
      expect(listRunsDetailed(p2).runs.map((run) => run.goal)).toEqual(["goal-in-p2"]);

      // The captured setup 1 run_list handler stays bound to p1.
      const listResult = await toolByName(setup1.tools, "run_list").execute({}, COORDINATOR);
      const listing = asRecord(JSON.parse(resultText(listResult)));
      const listedRuns = Array.isArray(listing["runs"]) ? (listing["runs"] as unknown[]) : [];
      expect(listedRuns.map((run) => asRecord(run)["goal"])).toEqual(["goal-in-p1"]);
    } finally {
      setup2.cleanup();
      setup1.cleanup();
    }
  });

  test("cleanup releases only the unloading setup's registry entries", async () => {
    const p1 = freshProject("p1-cleanup");
    const p2 = freshProject("p2-cleanup");
    const setup1 = setupPlugin(p1);
    const setup2 = setupPlugin(p2);
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const wf2 = toolByName(setup2.tools, "workflow_run");
      expectPingCompleted(await callPing(wf1, "s1-live"), "s1-live");
      expectPingCompleted(await callPing(wf2, "s2-live"), "s2-live");

      setup2.cleanup();

      // Setup 2's registry entries are released on unload...
      const wf2After = await callPing(wf2, "s2-after-cleanup");
      expect(wf2After["status"]).toBe("failed");
      expect(errorOf(wf2After).message).toContain("unknown tool ping");

      // ...while setup 1's registry and handlers remain intact.
      expectPingCompleted(await callPing(wf1, "s1-after-s2-cleanup"), "s1-after-s2-cleanup");

      setup1.cleanup();
      const wf1After = await callPing(wf1, "s1-after-cleanup");
      expect(wf1After["status"]).toBe("failed");
      expect(errorOf(wf1After).message).toContain("unknown tool ping");
    } finally {
      setup2.cleanup();
      setup1.cleanup();
    }
  });

  test("setup 2 rejection keeps setup 1's bare-name host tool.call alias resolution", async () => {
    const p1 = freshProject("p1-host");
    const p2 = freshProject("p2-host");
    const setup1 = setupPlugin(p1);
    let setup2: SetupHarness | undefined;
    try {
      const wf1 = toolByName(setup1.tools, "workflow_run");
      const hostCalls: string[] = [];
      const catalog = new Map<string, ToolDefinition>();
      for (const tool of setup1.tools) catalog.set(`teamwork_${tool.name}`, tool);
      const hostCall = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        hostCalls.push(name);
        const hit = catalog.get(name);
        if (hit === undefined) throw new Error(`No tool named "${name}" is available to this call.`);
        return await hit.execute(args, { agent: "coordinator", sessionID: "ses_host" });
      };
      const hostCtx: ToolCallContext = {
        agent: "coordinator",
        sessionID: "ses_host",
        tool: { call: hostCall },
      };

      setup2 = setupPlugin(p2, (tool) => (tool.name === "ping" ? "reject" : "accept"));

      // Before #818: setup 2's rejected add removed ping from the shared
      // registry, so setup 1's workflow forwarded bare "ping" to the host
      // catalog instead of resolving the teamwork_ping alias.
      expectPingCompleted(await callPing(wf1, "host", hostCtx), "host");
      expect(hostCalls).toEqual(["teamwork_ping"]);
    } finally {
      setup2?.cleanup();
      setup1.cleanup();
    }
  });

  test("duplicate transform re-fire in one setup keeps its own registry entries", async () => {
    const projectDir = freshProject("duplicate-refire");
    const tools: ToolDefinition[] = [];
    const seen = new Set<string>();
    const makeEditor = (rejectDuplicates: boolean): ToolEditor => ({
      namespace: () => {},
      add: (tool: ToolDefinition) => {
        if (rejectDuplicates && seen.has(tool.name)) throw new Error(`duplicate ${tool.name}`);
        seen.add(tool.name);
        tools.push(tool);
      },
    });
    const ctx: PluginContext = {
      location: { directory: projectDir },
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          fn(makeEditor(false));
          fn(makeEditor(true));
        },
        hook: () => {},
      },
      permission: { hook: () => {} },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    };
    const cleanup = plugin.setup(ctx);
    try {
      const wf = toolByName(tools, "workflow_run");
      expectPingCompleted(await callPing(wf, "refire"), "refire");
    } finally {
      cleanup();
    }
  });
});
