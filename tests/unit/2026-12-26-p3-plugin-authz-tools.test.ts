import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  SetupCleanup,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE loading core and the plugin.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-tools-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-authz-tools-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

type HostFn = (arg?: unknown) => Promise<unknown>;

interface HostOptions {
  modelList?: unknown;
  modelDefault?: unknown;
}

interface Captured {
  tools: ToolDefinition[];
  cleanup: SetupCleanup;
  state: { assistantReply: string };
}

function setupPlugin(options: HostOptions = {}): Captured {
  const tools: ToolDefinition[] = [];
  const state = { assistantReply: "{}" };
  let sessionCounter = 0;
  const session: Record<string, HostFn> = {
    create: async () => {
      sessionCounter += 1;
      return { id: `ses_p3at_${sessionCounter}`, agent: "worker" };
    },
    prompt: async () => ({ id: "msg_p3at" }),
    wait: async () => ({}),
    get: async () => ({
      id: "ses_p3at_get",
      agent: "worker",
      model: { id: "m", providerID: "p" },
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
      time: { idle: 1 },
    }),
    context: async () => [{ role: "assistant", content: state.assistantReply }],
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model: Record<string, HostFn> = {
    list: async () => options.modelList ?? { data: [{ id: "m", providerID: "p", variants: [] }] },
    default: async () => options.modelDefault ?? { data: { id: "m", providerID: "p" } },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session,
    model,
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup, state };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function textOf(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function expectError(result: ToolResult): string {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

function expectSuccessJson(result: ToolResult): Record<string, unknown> {
  const text = textOf(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected JSON object: ${text.slice(0, 120)}`);
  }
  return parsed as Record<string, unknown>;
}

const coordCtx = { agent: "coordinator", sessionID: "ses_p3at_coord" };

function agentSchemaScript(schema: Record<string, unknown>): string {
  return JSON.stringify({
    steps: [
      {
        agent: {
          prompt: "p3at-schema",
          schema,
          opts: { model: { id: "m", providerID: "p" } },
        },
      },
    ],
  });
}

function workflowErrorOf(payload: Record<string, unknown>): Record<string, unknown> {
  const error = payload["error"];
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    return error as Record<string, unknown>;
  }
  return {};
}

// ---------------------------------------------------------------------------
// #834: swarm_status / workflow_status read vetoes skip custom-role bound
// members (binding over claim; bound standing-role verifier keeps swarm_status).
// ---------------------------------------------------------------------------

describe("#834 status read gates veto custom-role bound members", () => {
  test("custom-role bound member is denied on swarm_status and workflow_status read while documented controls still pass", async () => {
    const captured = setupPlugin();
    let workflowId = "";
    try {
      const customRun = core.createRun(projectDir, { goal: "p3at-834-custom", runId: "p3at-834-custom" });
      core.addMember(customRun.runDir, { name: "analyst", role: "analyst" });
      core.bindMemberSession(customRun.runDir, "analyst", "ses_834_analyst", "coordinator");
      const workerRun = core.createRun(projectDir, { goal: "p3at-834-worker", runId: "p3at-834-worker" });
      core.addMember(workerRun.runDir, { name: "worker-1", role: "worker" });
      core.bindMemberSession(workerRun.runDir, "worker-1", "ses_834_worker", "coordinator");
      const verifierRun = core.createRun(projectDir, { goal: "p3at-834-verifier", runId: "p3at-834-verifier" });
      core.addMember(verifierRun.runDir, { name: "verifier-1", role: "verifier" });
      core.bindMemberSession(verifierRun.runDir, "verifier-1", "ses_834_verifier", "coordinator");

      const status = toolByName(captured.tools, "swarm_status").execute;
      const customClaimCoordinator = { agent: "coordinator", sessionID: "ses_834_analyst" };
      const customClaimVerifier = { agent: "verifier", sessionID: "ses_834_analyst" };
      const customClaimOwn = { agent: "analyst", sessionID: "ses_834_analyst" };
      for (const ctx of [customClaimCoordinator, customClaimVerifier, customClaimOwn]) {
        expect(expectError(await status({ runId: customRun.runId }, ctx))).toContain("swarm_status denied");
      }
      // Existing controls: bound worker is denied; bound verifier and genuine
      // coordinator remain permitted on swarm_status.
      expect(
        expectError(
          await status({ runId: workerRun.runId }, { agent: "coordinator", sessionID: "ses_834_worker" }),
        ),
      ).toContain("swarm_status denied");
      expect(
        textOf(
          await status(
            { runId: verifierRun.runId },
            { agent: "coordinator", sessionID: "ses_834_verifier" },
          ),
        ),
      ).toContain(`runId=${verifierRun.runId}`);
      expect(textOf(await status({ runId: customRun.runId }, coordCtx))).toContain(
        `runId=${customRun.runId}`,
      );

      const started = expectSuccessJson(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3at-834-wf",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({ steps: [{ sleep: 60000 }] }),
          },
          coordCtx,
        ),
      );
      workflowId = String(started["workflowId"] ?? "");
      expect(started["status"]).toBe("running");
      expect(workflowId).not.toBe("");

      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;
      for (const ctx of [customClaimCoordinator, customClaimOwn]) {
        expect(expectError(await workflowStatus({ workflowId }, ctx))).toContain(
          "workflow_status denied",
        );
      }
      for (const ctx of [
        { agent: "coordinator", sessionID: "ses_834_verifier" },
        { agent: "coordinator", sessionID: "ses_834_worker" },
      ]) {
        expect(expectError(await workflowStatus({ workflowId }, ctx))).toContain(
          "workflow_status denied",
        );
      }
      // Genuine coordinator read still works and denials mutated nothing.
      expect(expectSuccessJson(await workflowStatus({ workflowId }, coordCtx))["status"]).toBe(
        "running",
      );
      const cancelled = expectSuccessJson(
        await workflowStatus({ workflowId, cancel: true }, coordCtx),
      );
      expect(cancelled["cancelled"]).toBe(true);
      expect(cancelled["status"]).toBe("cancelled");
      workflowId = "";
    } finally {
      if (workflowId !== "") {
        await toolByName(captured.tools, "workflow_status").execute(
          { workflowId, cancel: true },
          coordCtx,
        );
      }
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #846: workflow_run args cloning/stringify unbounded before the
// MAX_WORKFLOW_ARGS_BYTES gate. Snapshotting must enforce the exact serialized
// byte budget while walking and abort before expanding unbounded DAGs.
// ---------------------------------------------------------------------------

describe("#846 workflow_run args byte cap is enforced during snapshotting", () => {
  test("oversized shared-reference DAG aborts with the cap before inspecting later invalid leaves; exact boundary and controls pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const emptyScript = JSON.stringify({ steps: [] });
      let dag: unknown = "x";
      for (let depth = 0; depth < 18; depth += 1) dag = [dag, dag];

      // A valid oversized DAG followed by a non-serializable leaf: the cap
      // must abort inside the DAG walk before the bad leaf is reached.
      const over = textOf(
        await wfRun(
          { description: "p3at-846-dag-over", script: emptyScript, args: { big: dag, bad: () => 1 } },
          coordCtx,
        ),
      );
      expect(over.startsWith("ERROR:")).toBe(true);
      expect(over).toContain("args exceeds the 262144-byte cap");
      expect(over).not.toContain("args.bad");

      // Within-cap non-JSON values still fail coded with their arg path.
      const badLeaf = textOf(
        await wfRun({ description: "p3at-846-bad-leaf", script: emptyScript, args: { bad: () => 1 } }, coordCtx),
      );
      expect(badLeaf).toContain("args must be a JSON-serializable value at args.bad");

      // Positive control: in-cap DAG completes and round-trips as $args.
      let small: unknown = "x";
      for (let depth = 0; depth < 10; depth += 1) small = [small, small];
      const ok = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-846-dag-ok",
            script: JSON.stringify({ steps: [{ return: { $args: true } }] }),
            args: small,
          },
          coordCtx,
        ),
      );
      expect(ok["status"]).toBe("completed");
      expect(ok["result"]).toEqual(small);

      // Exact serialized byte boundaries: JSON.stringify("x".repeat(262142))
      // is 262144 bytes (accepted); one more byte is rejected.
      const atCap = expectSuccessJson(
        await wfRun({ description: "p3at-846-at-cap", script: emptyScript, args: "x".repeat(262142) }, coordCtx),
      );
      expect(atCap["status"]).toBe("completed");
      const overCap = textOf(
        await wfRun({ description: "p3at-846-over-cap", script: emptyScript, args: "x".repeat(262143) }, coordCtx),
      );
      expect(overCap).toContain("args exceeds the 262144-byte cap");

      // Escape expansion counts toward serialized bytes (each quote is \").
      const quotesAtCap = expectSuccessJson(
        await wfRun(
          { description: "p3at-846-quotes-at-cap", script: emptyScript, args: '"'.repeat(131071) },
          coordCtx,
        ),
      );
      expect(quotesAtCap["status"]).toBe("completed");
      const quotesOverCap = textOf(
        await wfRun(
          { description: "p3at-846-quotes-over", script: emptyScript, args: '"'.repeat(131072) },
          coordCtx,
        ),
      );
      expect(quotesOverCap).toContain("args exceeds the 262144-byte cap");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #847: swarm_channel topic control-char preflight + validateJsonSchemaShape
// unsafe integer count bounds.
// ---------------------------------------------------------------------------

describe("#847 swarm_channel topic control-char preflight and safe integer schema bounds", () => {
  test("swarm_channel rejects control characters in topic for every op while clean topics still work", async () => {
    const captured = setupPlugin();
    try {
      const run = core.createRun(projectDir, { goal: "p3at-847-channel", runId: "p3at-847-channel" });
      const channel = toolByName(captured.tools, "swarm_channel").execute;
      for (const topic of ["bad\ntopic", "bad\rtopic", "bad\x7ftopic"]) {
        const out = expectError(await channel({ runId: run.runId, op: "list", topic }, coordCtx));
        expect(out).toContain("topic must not contain control characters");
      }
      const listed = expectSuccessJson(
        await channel({ runId: run.runId, op: "list", topic: "clean topic" }, coordCtx),
      );
      expect(Array.isArray(listed["channels"])).toBe(true);
      const created = expectSuccessJson(
        await channel({ runId: run.runId, op: "create", name: "ops", topic: "clean topic" }, coordCtx),
      );
      expect(created["record"]).toMatchObject({ name: "ops", topic: "clean topic" });
    } finally {
      captured.cleanup();
    }
  });

  test("unsafe integer count bounds fail the workflow finish gate while safe bounds and normal schemas pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const unsafe = 9007199254740992;
      const cases: Array<{ keyword: string; schema: Record<string, unknown>; reply: string }> = [
        { keyword: "minLength", schema: { type: "string", minLength: unsafe }, reply: '"abc"' },
        { keyword: "maxLength", schema: { type: "string", maxLength: unsafe }, reply: '"abc"' },
        { keyword: "minItems", schema: { type: "array", minItems: unsafe }, reply: "[1]" },
        { keyword: "maxItems", schema: { type: "array", maxItems: unsafe }, reply: "[1]" },
        { keyword: "minProperties", schema: { type: "object", minProperties: unsafe }, reply: '{"a":1}' },
        { keyword: "maxProperties", schema: { type: "object", maxProperties: unsafe }, reply: '{"a":1}' },
        {
          keyword: "minContains",
          schema: { type: "array", contains: { type: "integer" }, minContains: unsafe },
          reply: "[1]",
        },
        {
          keyword: "maxContains",
          schema: { type: "array", contains: { type: "integer" }, maxContains: unsafe },
          reply: "[1]",
        },
      ];
      for (const entry of cases) {
        captured.state.assistantReply = entry.reply;
        const out = expectSuccessJson(
          await wfRun(
            { description: `p3at-847-${entry.keyword}`, script: agentSchemaScript(entry.schema) },
            coordCtx,
          ),
        );
        expect(out["status"], entry.keyword).toBe("failed");
        const error = workflowErrorOf(out);
        expect(error["name"], entry.keyword).toBe("WorkflowError");
        const message = String(error["message"] ?? "").toLowerCase();
        expect(message, entry.keyword).toContain(entry.keyword.toLowerCase());
        expect(message, entry.keyword).toContain("integer");
      }

      // Positive controls: safe boundary integer and normal bounds pass.
      captured.state.assistantReply = '"abc"';
      const safeBound = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-847-safe-bound",
            script: agentSchemaScript({ type: "string", maxLength: 9007199254740991 }),
          },
          coordCtx,
        ),
      );
      expect(safeBound["status"]).toBe("completed");
      const normal = expectSuccessJson(
        await wfRun(
          {
            description: "p3at-847-normal",
            script: agentSchemaScript({ type: "string", minLength: 2, maxLength: 5 }),
          },
          coordCtx,
        ),
      );
      expect(normal["status"]).toBe("completed");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #848: multipleOf fixed 1e-9 tolerance accepts near-nonmultiples.
// ---------------------------------------------------------------------------

describe("#848 workflow multipleOf rejects near-nonmultiples with exact decimal arithmetic", () => {
  test("near-nonmultiples fail while exact decimal multiples pass", async () => {
    const captured = setupPlugin();
    try {
      const wfRun = toolByName(captured.tools, "workflow_run").execute;
      const cases: Array<{ label: string; reply: string; multipleOf: number; ok: boolean }> = [
        { label: "near-one", reply: "1.0000000005", multipleOf: 1, ok: false },
        { label: "near-two", reply: "2.0000000005", multipleOf: 2, ok: false },
        { label: "int-nonmultiple", reply: "4", multipleOf: 3, ok: false },
        { label: "float-artifact", reply: "0.3", multipleOf: 0.1, ok: true },
        { label: "small-decimal", reply: "0.0075", multipleOf: 0.0001, ok: true },
        { label: "half", reply: "4.5", multipleOf: 1.5, ok: true },
        { label: "negative", reply: "-4.5", multipleOf: 1.5, ok: true },
        { label: "zero", reply: "0", multipleOf: 3, ok: true },
      ];
      for (const entry of cases) {
        captured.state.assistantReply = entry.reply;
        const out = expectSuccessJson(
          await wfRun(
            {
              description: `p3at-848-${entry.label}`,
              script: agentSchemaScript({ type: "number", multipleOf: entry.multipleOf }),
            },
            coordCtx,
          ),
        );
        if (entry.ok) {
          expect(out["status"], entry.label).toBe("completed");
        } else {
          expect(out["status"], entry.label).toBe("failed");
          const error = workflowErrorOf(out);
          expect(error["name"], entry.label).toBe("WorkflowError");
          expect(String(error["message"] ?? "").toLowerCase(), entry.label).toContain("multiple");
        }
      }
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// #883: swarm_models renders raw control characters from host model metadata.
// ---------------------------------------------------------------------------

describe("#883 swarm_models escapes control characters from host model metadata", () => {
  test("control-bearing host model/variant/default metadata cannot forge lines; clean metadata renders unchanged", async () => {
    const captured = setupPlugin({
      modelList: {
        data: [
          {
            id: "m\nINJECTED: fake",
            providerID: "p",
            variants: ["low\nFORGED", "w\rCR", "bell\u0007x", "del\u007fy", { id: "obj\nVAR" }],
          },
          { id: "m2", providerID: "p\nPROV" },
        ],
      },
      modelDefault: { data: { id: "m\nDEF", providerID: "p\nDPROV" } },
    });
    try {
      const text = textOf(await toolByName(captured.tools, "swarm_models").execute({}, coordCtx));
      const lines = text.split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain("p/m\\x0aINJECTED: fake");
      expect(lines[0]).toContain(
        "variants=low\\x0aFORGED,w\\x0dCR,bell\\x07x,del\\x7fy,obj\\x0aVAR",
      );
      expect(lines[1]).toContain("p\\x0aPROV/m2");
      expect(lines[2]).toBe("default: p\\x0aDPROV/m\\x0aDEF");
      expect(text).not.toContain("\r");
      expect(text).not.toContain("\u0007");
      expect(text).not.toContain("\u007f");
    } finally {
      captured.cleanup();
    }

    const clean = setupPlugin({
      modelList: { data: [{ id: "m", providerID: "p", variants: ["low", "high"] }] },
      modelDefault: { data: { id: "m", providerID: "p" } },
    });
    try {
      const text = textOf(await toolByName(clean.tools, "swarm_models").execute({}, coordCtx));
      expect(text.split("\n")).toEqual([
        "p/m variants=low,high quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)",
        "default: p/m",
      ]);
    } finally {
      clean.cleanup();
    }
  });
});
