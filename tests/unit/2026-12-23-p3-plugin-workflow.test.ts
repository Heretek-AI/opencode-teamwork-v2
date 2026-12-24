import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  addMember,
  bindMemberSession,
  createRun,
  getMember,
  loadWorkflowSessionDepths,
  markMemberKilled,
  saveWorkflowSessionDepth,
  saveWorkflowSessionDepths,
} from "../../src/core/index.ts";

// #657 P3: (A) direct swarm_add discard failures persist durably and retry
// on a fresh setup; (B) agent finish gate is an allowlist (only the proven
// host success outcome completes); (C) workflow-depth provenance prunes
// provably-dead entries at the cap instead of bricking every spawn.
// Fake-host patterns mirror tests/unit/2026-12-23-p2-plugin-workflow.test.ts.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-657-xdg-"));
const emptyConfigDir = mkdtempSync(join(tmpdir(), "teamwork-p3-657-config-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-657-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = emptyConfigDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(emptyConfigDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface HostControl {
  calls: Array<{ method: string; sessionID: string }>;
  sessions: Map<string, Record<string, unknown>>;
  contexts: Map<string, unknown>;
  removedSessions: Set<string>;
  promptTexts: Map<string, string>;
  outcomeOverride: string | undefined;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    removedSessions: new Set(),
    promptTexts: new Map(),
    outcomeOverride: "succeeded",
  };
}

let fakeSessionCounter = 0;

function fakeSessionApi(host: HostControl): Record<string, (arg?: unknown) => Promise<unknown>> {
  const argRecord = (arg: unknown): Record<string, unknown> =>
    arg !== null && typeof arg === "object" && !Array.isArray(arg)
      ? (arg as Record<string, unknown>)
      : {};
  return {
    create: async (arg?: unknown) => {
      const input = argRecord(arg);
      fakeSessionCounter += 1;
      const id = `ses_p3_657_${fakeSessionCounter}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = argRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      const text = typeof input["text"] === "string" ? input["text"] : "";
      host.promptTexts.set(sessionID, text);
      host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: '"ok-value"' }]);
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = argRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return {
        id: sessionID,
        outcome: host.outcomeOverride,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } },
      };
    },
    context: async (arg?: unknown) => {
      const input = argRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return host.contexts.get(sessionID) ?? [{ role: "user", content: `context-${sessionID}` }];
    },
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async (arg?: unknown) => {
      const input = argRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.calls.push({ method: "remove", sessionID });
      host.removedSessions.add(sessionID);
      host.sessions.delete(sessionID);
      return {};
    },
    switchModel: async () => ({}),
  };
}

function fakeModelApi(): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async () => ({ data: [{ id: "plain-1", providerID: "acme", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
}

interface Captured {
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: HostControl;
  cleanup: () => string[];
}

function fakeContext(project: string, host: HostControl): { ctx: PluginContext; tools: ToolDefinition[] } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: project },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: (_ns: { name: string; description: string }) => {},
          add: (tool: ToolDefinition) => tools.push(tool),
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session: fakeSessionApi(host),
    model: fakeModelApi(),
  };
  return { ctx, tools };
}

function setupHost(project: string = projectDir, host: HostControl = newHostControl()): Captured {
  const { ctx, tools } = fakeContext(project, host);
  const cleanup = plugin.setup(ctx);
  return { ctx, tools, host, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(10);
  }
  return condition();
}

function sessionApiOf(captured: Captured): Record<string, (arg?: unknown) => Promise<unknown>> {
  return captured.ctx.session as Record<string, (arg?: unknown) => Promise<unknown>>;
}

function pendingRemovalsOnDisk(runDir: string): string[] {
  const path = join(runDir, "pending-session-removals.json");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { pending?: unknown };
  return Array.isArray(parsed.pending) ? parsed.pending.filter((v): v is string => typeof v === "string") : [];
}

describe("#657 P3 direct swarm_add discard durability", () => {
  test("bind-fail + remove-fail outside a workflow queues durably and a fresh setup retries removal", async () => {
    const host = newHostControl();
    const captured = setupHost(projectDir, host);
    let capturedSecond: Captured | undefined;
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_657_direct_root" };
      const run = createRun(projectDir, { goal: "p3 657 direct discard" });
      const sessionApi = sessionApiOf(captured);
      const origCreate = sessionApi["create"];
      const origRemove = sessionApi["remove"];
      if (origCreate === undefined || origRemove === undefined) throw new Error("fake api missing");
      let orphanID: string | null = null;
      sessionApi["create"] = async (arg?: unknown) => {
        const created = await origCreate(arg);
        const id = (created as Record<string, unknown>)["id"];
        orphanID = typeof id === "string" ? id : null;
        // Simulate the concurrent kill (#562 shape): the member is killed
        // before bind, so bindMemberSession refuses below.
        markMemberKilled(run.runDir, "leaky");
        return created;
      };
      const removeAttempts: string[] = [];
      sessionApi["remove"] = async (arg?: unknown) => {
        const sid = String((arg as Record<string, unknown>)["sessionID"] ?? "");
        removeAttempts.push(sid);
        host.calls.push({ method: "remove", sessionID: sid });
        throw new Error("remove boom");
      };
      const swarmAdd = toolByName(captured.tools, "swarm_add").execute;
      const res = await swarmAdd(
        { runId: run.runId, name: "leaky", brief: "hello brief", model: { id: "m", providerID: "p" } },
        coordCtx,
      );
      expect(resultText(res)).toContain("swarm_add bind step failed");
      expect(orphanID).not.toBeNull();
      const orphan = String(orphanID);
      expect(removeAttempts).toEqual([orphan]);
      expect(host.sessions.has(orphan)).toBe(true);
      // Durable queue: survives unload (cleanup below is the simulated unload).
      expect(pendingRemovalsOnDisk(run.runDir)).toContain(orphan);
      captured.cleanup();
      await sleep(50);
      expect(removeAttempts.filter((id) => id === orphan)).toHaveLength(1);
      expect(getMember(run.runDir, "leaky").state).toBe("killed");
      expect(getMember(run.runDir, "leaky").sessionID).toBeNull();

      // Fresh setup (simulated reload) against the same store/host: the
      // setup-time retry must attempt removal again and clear the record.
      capturedSecond = setupHost(projectDir, host);
      const retried = await waitFor(
        () => host.calls.filter((c) => c.method === "remove" && c.sessionID === orphan).length >= 2,
        4000,
      );
      expect(retried, "fresh setup did not retry the durable pending removal").toBe(true);
      await waitFor(() => pendingRemovalsOnDisk(run.runDir).length === 0, 4000);
      expect(pendingRemovalsOnDisk(run.runDir)).toEqual([]);
      expect(host.sessions.has(orphan)).toBe(false);
      expect(getMember(run.runDir, "leaky").state).toBe("killed");
    } finally {
      capturedSecond?.cleanup();
    }
  });
});

describe("#657 P3 agent finish gate allowlist", () => {
  const cases: Array<{ label: string; outcome: string | undefined; completes: boolean }> = [
    { label: "succeeded", outcome: "succeeded", completes: true },
    { label: "Succeeded (family)", outcome: "Succeeded", completes: true },
    { label: "interrupted", outcome: "interrupted", completes: false },
    { label: "error", outcome: "error", completes: false },
    { label: "Error", outcome: "Error", completes: false },
    { label: "Interrupted", outcome: "Interrupted", completes: false },
    { label: "failed", outcome: "failed", completes: false },
    { label: "cancelled", outcome: "cancelled", completes: false },
    { label: "error: timeout", outcome: "error: timeout", completes: false },
    { label: "unknown", outcome: "some-unknown-outcome", completes: false },
    { label: "empty", outcome: "", completes: false },
    { label: "absent", outcome: undefined, completes: false },
  ];

  test("only succeeded-family outcomes complete; every other outcome fails coded WorkflowError", async () => {
    for (const outcomeCase of cases) {
      const captured = setupHost();
      try {
        captured.host.outcomeOverride = outcomeCase.outcome;
        const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: `ses_p3_657_gate_${String(outcomeCase.label)}` };
        const script = JSON.stringify({
          steps: [
            {
              agent: {
                prompt: "hello",
                schema: { type: "string" },
                opts: { model: { id: "m", providerID: "p" } },
              },
            },
          ],
        });
        const wf = toolByName(captured.tools, "workflow_run").execute;
        const out = parseJson(await wf({ description: `finish-gate-${outcomeCase.label}`, script }, coordCtx));
        if (outcomeCase.completes) {
          expect(out["status"], `${outcomeCase.label} should complete: ${JSON.stringify(out)}`).toBe("completed");
          expect(JSON.stringify(out)).toContain("ok-value");
        } else {
          expect(out["status"], `${outcomeCase.label} should fail: ${JSON.stringify(out)}`).toBe("failed");
          const error = out["error"] as { name?: unknown; message?: unknown } | undefined;
          expect(error?.name, `${outcomeCase.label} error name`).toBe("WorkflowError");
          expect(String(error?.message ?? ""), `${outcomeCase.label} message`).toContain("finish gate");
        }
      } finally {
        captured.cleanup();
      }
    }
  });
});

describe("#657 P3 workflow-depth provenance pruning at the cap", () => {
  test("at-cap store with dead entries: new spawn-depth persist succeeds, bound + pending entries preserved", async () => {
    const captured = setupHost();
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p3_657_cap_root" };
      const run = createRun(projectDir, { goal: "p3 657 depth cap" });
      addMember(run.runDir, { name: "anchor", role: "worker", workspace: { mode: "inherit" } });
      const boundID = "ses_p3_657_bound_anchor";
      bindMemberSession(run.runDir, "anchor", boundID, "worker");
      const pendingID = "ses_p3_657_dead_7";
      const seeded: Record<string, number> = { [boundID]: 1, [pendingID]: 1 };
      for (let i = 0; i < 4095; i += 1) seeded[`ses_p3_657_dead_${i}`] = 1;
      // pendingID is dead_7 already counted above ("ses_p3_657_dead_7" from
      // the loop i=7); seeded size is 4096 (bound + 4095 dead incl. pending).
      expect(Object.keys(seeded)).toHaveLength(4096);
      saveWorkflowSessionDepths(projectDir, seeded);
      // ses_p3_657_dead_7 is pending removal (written after setup so the
      // setup-time retry cannot clear it first): provably NOT dead.
      writeFileSync(
        join(run.runDir, "pending-session-removals.json"),
        `${JSON.stringify({ version: 1, pending: [pendingID] }, null, 2)}\n`,
      );
      const swarmAdd = toolByName(captured.tools, "swarm_add").execute;
      const res = await swarmAdd(
        { runId: run.runId, name: "fresh", brief: "hello brief", model: { id: "m", providerID: "p" } },
        coordCtx,
      );
      const text = resultText(res);
      expect(text.startsWith("ERROR:")).toBe(false);
      const parsed = parseJson(res);
      const members = parsed["members"] as Array<Record<string, unknown>> | undefined;
      const freshSessionID = String(members?.[0]?.["sessionID"] ?? "");
      expect(freshSessionID).not.toBe("");
      expect(captured.host.promptTexts.get(freshSessionID) ?? "").toContain("hello brief");
      const depths = loadWorkflowSessionDepths(projectDir);
      expect(depths[boundID]).toBe(1);
      expect(depths[pendingID]).toBe(1);
      expect(depths[freshSessionID]).toBeDefined();
      expect(depths["ses_p3_657_dead_1000"]).toBeUndefined();
      expect(Object.keys(depths).length).toBeLessThan(4096);
      expect(getMember(run.runDir, "anchor").sessionID).toBe(boundID);
    } finally {
      captured.cleanup();
    }
  });

  test("at-cap store with no dead entries: persist refuses naming the store and remedy, map unchanged", () => {
    const seeded: Record<string, number> = {};
    const protectedIDs: string[] = [];
    for (let i = 0; i < 4096; i += 1) {
      const id = `ses_p3_657_live_${i}`;
      seeded[id] = 1;
      protectedIDs.push(id);
    }
    saveWorkflowSessionDepths(projectDir, seeded);
    let thrown: string | null = null;
    try {
      saveWorkflowSessionDepth(projectDir, "ses_p3_657_new_live", 1, undefined, protectedIDs);
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    expect(thrown).not.toBeNull();
    expect(String(thrown)).toContain("workflow-depths.json");
    expect(loadWorkflowSessionDepths(projectDir)["ses_p3_657_new_live"]).toBeUndefined();
    expect(Object.keys(loadWorkflowSessionDepths(projectDir))).toHaveLength(4096);
  });
});
