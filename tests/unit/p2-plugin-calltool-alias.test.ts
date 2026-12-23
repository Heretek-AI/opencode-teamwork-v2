import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, ToolCallContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";
import { createRun, readBoard } from "../../src/core/index.ts";

// Isolate the XDG store and project dir in temp directories BEFORE loading
// the plugin (mirrors tests/unit/plugin.test.ts setup).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-calltool-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-calltool-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const { default: plugin } = await import("../../src/plugin/index.ts");

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const ROOT_SESSION = "ses_root";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function errorOf(out: Record<string, unknown>): { name: string; message: string } {
  const raw = out["error"];
  const record = asRecord(raw);
  return { name: String(record["name"] ?? ""), message: String(record["message"] ?? "") };
}

/**
 * OpenCode v2.6.7 host tool catalog naming semantics (binary sha256
 * e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f):
 *   eC  @0xad30500  sanitize tool name
 *   X9  @0xad3052e  catalog key: `<namespace with dots -> _>_<eC(name)>`
 *   $P  @0xae106af  dotted host alias: `<namespace>.<eC(name)>`
 *   Bd  @0xae105bc  lookup: exact key, then `.` -> `_` key whose $P equals
 *                   the request, then any registration whose $P matches.
 * For teamwork tools: key `teamwork_ping`, dotted alias `teamwork.ping`;
 * the bare name `ping` misses the host catalog.
 */
function eC(def: ToolDefinition): string {
  return String(def.name).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function X9(def: ToolDefinition): string {
  return `${def.options.namespace.replaceAll(".", "_")}_${eC(def)}`;
}

function dottedAlias(def: ToolDefinition): string {
  return `${def.options.namespace}.${eC(def)}`;
}

interface HostCatalogHit {
  id: string;
  registration: ToolDefinition;
}

function lookupHostTool(catalog: Map<string, ToolDefinition>, name: string): HostCatalogHit | undefined {
  const direct = catalog.get(name);
  if (direct !== undefined) return { id: name, registration: direct };
  const underscoreForm = name.replaceAll(".", "_");
  const viaUnderscore = catalog.get(underscoreForm);
  if (viaUnderscore !== undefined && dottedAlias(viaUnderscore) === name) {
    return { id: underscoreForm, registration: viaUnderscore };
  }
  for (const [id, registration] of catalog) {
    if (dottedAlias(registration) === name) return { id, registration };
  }
  return undefined;
}

interface HostState {
  creates: Array<Record<string, unknown>>;
  removed: Set<string>;
  counter: number;
}

function makeSessionApi(host: HostState): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    create: async (arg?: unknown) => {
      const input = asRecord(arg);
      host.counter += 1;
      const id = `ses_p2_${host.counter}`;
      host.creates.push({ ...input, id });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return { id: `msg_${sessionID}`, sessionID };
    },
    wait: async () => ({}),
    get: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      return {
        id: sessionID,
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: { input: 1, output: 1, reasoning: 0 },
        outcome: "succeeded",
        time: { idle: 1 },
      };
    },
    context: async () => [{ role: "assistant", type: "assistant", content: '"leaf-ok"' }],
    interrupt: async () => ({ interrupted: true }),
    remove: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      host.removed.add(sessionID);
      return {};
    },
    switchModel: async () => ({}),
  };
}

function makeModelApi(): Record<string, (arg?: unknown) => Promise<unknown>> {
  return {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
}

type HostToolCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;

interface Fixture {
  tools: ToolDefinition[];
  host: HostState;
  hostCall: HostToolCall;
  hostCallNames: string[];
  workflowRunTool: ToolDefinition;
}

function setupFixture(): Fixture {
  const tools: ToolDefinition[] = [];
  const host: HostState = { creates: [], removed: new Set<string>(), counter: 0 };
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
      hook: () => Promise.resolve({ dispose() {} }),
    },
    permission: { hook: () => Promise.resolve({ dispose() {} }) },
    session: makeSessionApi(host),
    model: makeModelApi(),
  };
  plugin.setup(ctx);
  const workflowRunTool = tools.find((tool) => tool.name === "workflow_run");
  if (workflowRunTool === undefined) throw new Error("workflow_run was not registered");
  const catalog = new Map<string, ToolDefinition>();
  for (const tool of tools) catalog.set(X9(tool), tool);
  const hostCallNames: string[] = [];
  const hostCall: HostToolCall = async (name, args) => {
    hostCallNames.push(name);
    const hit = lookupHostTool(catalog, name);
    if (hit === undefined) throw new Error(`No tool named "${name}" is available to this call.`);
    return await hit.registration.execute(args, {
      sessionID: ROOT_SESSION,
      agent: "coordinator",
      tool: { call: hostCall },
    });
  };
  return { tools, host, hostCall, hostCallNames, workflowRunTool };
}

function hostWorkflowCtx(fixture: Fixture): ToolCallContext {
  return {
    sessionID: ROOT_SESSION,
    agent: "coordinator",
    tool: { call: fixture.hostCall },
  };
}

async function runWorkflow(
  fixture: Fixture,
  input: Record<string, unknown>,
  callCtx: ToolCallContext,
): Promise<Record<string, unknown>> {
  const result = await fixture.workflowRunTool.execute(input, callCtx);
  return JSON.parse(resultText(result)) as Record<string, unknown>;
}

test("#624 bare teamwork tool names resolve through the v2.6.7 host tool.call catalog", async () => {
  const fixture = setupFixture();
  const ctx = hostWorkflowCtx(fixture);

  // Controls: the host-exposed aliases keep working through host tool.call.
  for (const alias of ["teamwork_ping", "teamwork.ping"]) {
    const out = await runWorkflow(
      fixture,
      {
        description: `alias ${alias}`,
        script: JSON.stringify({ steps: [{ call: [alias, { message: "hi" }] }] }),
      },
      ctx,
    );
    expect(out["status"]).toBe("completed");
    expect(out["result"]).toBe("pong:hi");
  }

  // Control: dotted workflow_status already resolves through the host catalog;
  // it must reach the tool body rather than fail as an unknown tool.
  const dottedStatus = await runWorkflow(
    fixture,
    {
      description: "dotted workflow_status via host",
      script: JSON.stringify({
        steps: [{ call: ["teamwork.workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    ctx,
  );
  expect(dottedStatus["status"]).toBe("failed");
  expect(errorOf(dottedStatus).message).not.toContain("unknown tool");
  expect(errorOf(dottedStatus).message).not.toContain("No tool named");
  expect(errorOf(dottedStatus).message).toContain("unknown workflowId");

  // #624 reproduction: bare "ping" must resolve through host tool.call.
  const barePing = await runWorkflow(
    fixture,
    {
      description: "bare ping via host",
      script: JSON.stringify({ steps: [{ call: ["ping", { message: "hi" }] }] }),
    },
    ctx,
  );
  expect(barePing["status"]).toBe("completed");
  expect(barePing["result"]).toBe("pong:hi");

  // Bare workflow_status must reach the tool body, not miss the host catalog.
  const bareStatus = await runWorkflow(
    fixture,
    {
      description: "bare workflow_status via host",
      script: JSON.stringify({
        steps: [{ call: ["workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    ctx,
  );
  expect(bareStatus["status"]).toBe("failed");
  expect(errorOf(bareStatus).message).not.toContain("No tool named");
  expect(errorOf(bareStatus).message).toContain("unknown workflowId");

  // Bare board_post must execute through the host path (side effect lands).
  const handle = createRun(projectDir, { goal: "p2-calltool-bare-board-post" });
  const bareBoard = await runWorkflow(
    fixture,
    {
      description: "bare board_post via host",
      script: JSON.stringify({
        steps: [
          {
            call: [
              "board_post",
              { runId: handle.runId, from: "coordinator", text: "@all bare host path" },
            ],
          },
        ],
      }),
    },
    ctx,
  );
  expect(bareBoard["status"]).toBe("completed");
  expect(readBoard(handle.runDir, 0).map((message) => message.text)).toContain("@all bare host path");
  expect(fixture.hostCallNames.length).toBeGreaterThan(0);
});

test("#624 dotted teamwork.<name> aliases resolve on the plugin registry fallback", async () => {
  const fixture = setupFixture();
  const registryCtx: ToolCallContext = { sessionID: ROOT_SESSION, agent: "coordinator" };

  const dottedPing = await runWorkflow(
    fixture,
    {
      description: "dotted ping via registry",
      script: JSON.stringify({ steps: [{ call: ["teamwork.ping", { message: "hi" }] }] }),
    },
    registryCtx,
  );
  expect(dottedPing["status"]).toBe("completed");
  expect(dottedPing["result"]).toBe("pong:hi");

  const dottedStatus = await runWorkflow(
    fixture,
    {
      description: "dotted workflow_status via registry",
      script: JSON.stringify({
        steps: [{ call: ["teamwork.workflow_status", { workflowId: "wf-missing" }] }],
      }),
    },
    registryCtx,
  );
  expect(dottedStatus["status"]).toBe("failed");
  expect(errorOf(dottedStatus).message).not.toContain("unknown tool");
  expect(errorOf(dottedStatus).message).toContain("unknown workflowId");
});

test("#625 dotted teamwork.workflow_run alias is depth-guarded through host tool.call", async () => {
  const fixture = setupFixture();
  const ctx = hostWorkflowCtx(fixture);
  const leaf = JSON.stringify({ steps: [{ agent: { prompt: "leaf task", schema: { type: "string" } } }] });

  function nested(target: string, depth: number): string {
    let script = leaf;
    for (let index = 0; index < depth; index += 1) {
      script = JSON.stringify({
        steps: [
          {
            return: {
              $call: [target, { description: `nested-${index}`, script }],
            },
          },
        ],
      });
    }
    return script;
  }

  // Positive depth-1 leg: outer -> nested workflow (leaf agent) completes
  // and creates exactly one child session.
  const depthOneBefore = fixture.host.creates.length;
  const depthOne = await runWorkflow(
    fixture,
    { description: "dotted depth-1", script: nested("teamwork.workflow_run", 1) },
    ctx,
  );
  expect(depthOne["status"]).toBe("completed");
  expect(fixture.host.creates.length - depthOneBefore).toBe(1);

  // Control: underscore alias depth-2 is already refused before any leaf
  // session is created.
  const underscoreBefore = fixture.host.creates.length;
  const underscoreDepthTwo = await runWorkflow(
    fixture,
    { description: "underscore depth-2", script: nested("teamwork_workflow_run", 2) },
    ctx,
  );
  const underscoreText = JSON.stringify(underscoreDepthTwo);
  expect(underscoreText).toContain("spawn denied");
  expect(underscoreText).toContain("depth");
  expect(fixture.host.creates.length - underscoreBefore).toBe(0);

  // #625 reproduction: depth-2 via the host-accepted dotted alias must be
  // refused at the depth budget before the innermost leaf creates a session.
  const dottedBefore = fixture.host.creates.length;
  const dottedDepthTwo = await runWorkflow(
    fixture,
    { description: "dotted depth-2", script: nested("teamwork.workflow_run", 2) },
    ctx,
  );
  const dottedText = JSON.stringify(dottedDepthTwo);
  expect(dottedText).toContain("spawn denied");
  expect(dottedText).toContain("depth");
  expect(fixture.host.creates.length - dottedBefore).toBe(0);
});
