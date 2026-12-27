import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { type ToolDefinition, type ToolEditor } from "../../src/plugin/index.ts";
import {
  addMember,
  bindMemberSession,
  createRun,
  listRuns,
  markMemberKilled,
  readBoard,
  updateMember,
} from "../../src/core/index.ts";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tw-p2-plugin-${prefix}-`));
  return dir;
}

function withXdg<T>(xdgDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = xdgDir;
  mkdirSync(xdgDir, { recursive: true });
  return fn().finally(() => {
    if (prev === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = prev;
  });
}

type ToolDef = ToolDefinition;

type HookFn = (event: Record<string, unknown>) => unknown;

type TransformFn = (fn: (editor: ToolEditor) => void) => void;

describe("#907 tool.transform post-cleanup callback and late rejection", () => {
  test("deferred tool.transform callback after cleanup is a no-op", () => {
    const logs: string[] = [];
    let savedTransformCb: ((editor: ToolEditor) => void) | null = null;
    const cleanup = plugin.setup({
      log: {
        warn: (m: string) => logs.push(`WARN: ${m}`),
        info: (m: string) => logs.push(`INFO: ${m}`),
      },
      tool: {
        transform: (fn: (editor: ToolEditor) => void) => {
          savedTransformCb = fn;
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as Parameters<typeof plugin.setup>[0]);
    const notesAtCleanup = cleanup();
    expect(notesAtCleanup.some((n) => n.includes("degraded"))).toBe(true);
    const added: string[] = [];
    expect(savedTransformCb).not.toBeNull();
    savedTransformCb!({
      namespace: () => {},
      add: (def: ToolDef) => {
        added.push(def.name);
        return true;
      },
    });
    expect(added.length).toBe(0);
    expect(logs.some((l) => l.includes("registered 19 tools"))).toBe(false);
  });

  test("async tool.transform rejection after cleanup does not mutate notes or log late WARN", async () => {
    const logs: string[] = [];
    let rejectTransform: ((err: Error) => void) | null = null;
    const cleanup = plugin.setup({
      log: {
        warn: (m: string) => logs.push(`WARN: ${m}`),
        info: (m: string) => logs.push(`INFO: ${m}`),
      },
      tool: {
        transform: () =>
          new Promise((_, rej) => {
            rejectTransform = rej as (err: Error) => void;
          }),
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    } as Parameters<typeof plugin.setup>[0]);
    cleanup();
    expect(rejectTransform).not.toBeNull();
    rejectTransform!(new Error("late boom"));
    await Promise.resolve();
    await Promise.resolve();
    expect(logs.some((l) => l.includes("late boom"))).toBe(false);
    const notesSecondCall = cleanup();
    expect(notesSecondCall.some((n) => n.includes("late boom"))).toBe(false);
  });
});

describe("#908 eventSessionID falls through blank/non-string session.id", () => {
  test("permission.evaluate and tool.execute.before deny bound member when id is blank/whitespace/non-string", async () => {
    const root = makeTempDir("908");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        const cleanup = plugin.setup({
          location: { directory: project },
          log: { warn: () => {}, info: () => {} },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
            hook: () => ({ dispose: () => {} }),
          },
          permission: { hook: () => ({ dispose: () => {} }) },
          session: {
            create: async () => ({ id: "ses_bound_1" }),
            prompt: async () => ({}),
            get: async () => ({ id: "ses_bound_1", agent: "general" }),
          },
        });
        try {
          const rCreate = await tools.get("run_create")!.execute(
            { goal: "repro" },
            { agent: "coordinator", sessionID: "ses_coord" },
          );
          const runId = (JSON.parse(rCreate.content[0]!.text) as { runId: string }).runId;
          await tools.get("swarm_add")!.execute(
            { runId, name: "alice", brief: "hi" },
            { agent: "coordinator", sessionID: "ses_coord" },
          );

          const permHook = cleanup.hooks["evaluate"] as HookFn;
          const toolHook = cleanup.hooks["execute.before"] as HookFn;

          const evControl: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { sessionID: "ses_bound_1" },
          };
          permHook(evControl);
          expect(evControl["effect"]).toBe("deny");

          const evWs: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { id: "   ", sessionID: "ses_bound_1" },
          };
          permHook(evWs);
          expect(evWs["effect"]).toBe("deny");

          const evNum: Record<string, unknown> = {
            action: "subagent",
            agent: "general",
            session: { id: 123, sessionID: "ses_bound_1" },
          };
          permHook(evNum);
          expect(evNum["effect"]).toBe("deny");

          const evInfo: Record<string, unknown> = {
            tool: "subagent",
            agent: "general",
            info: { session: { id: "", sessionID: "ses_bound_1" } },
          };
          toolHook(evInfo);
          expect(evInfo["effect"]).toBe("deny");
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#911 swarm_status enforces killed lapse and target-run binding", () => {
  test("denies killed verifier and cross-run verifier while allowing live target-run verifier", async () => {
    const root = makeTempDir("911");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        const cleanup = plugin.setup({
          location: { directory: project },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
            hook: () => ({ dispose: () => {} }),
          },
          permission: { hook: () => ({ dispose: () => {} }) },
        });
        try {
          const runA = createRun(project, { goal: "run A" });
          const runB = createRun(project, { goal: "run B" });
          addMember(runA.runDir, { name: "verifier-1", role: "verifier" });
          bindMemberSession(runA.runDir, "verifier-1", "sess-ver-killed");
          markMemberKilled(runA.runDir, "verifier-1");
          addMember(runA.runDir, { name: "verifier-2", role: "verifier" });
          bindMemberSession(runA.runDir, "verifier-2", "sess-ver-live");
          addMember(runA.runDir, { name: "worker-1", role: "worker" });
          bindMemberSession(runA.runDir, "worker-1", "sess-worker-live");

          const statusTool = tools.get("swarm_status")!;
          const sKilled = await statusTool.execute(
            { runId: runA.runId },
            { agent: "verifier", sessionID: "sess-ver-killed" },
          );
          expect(sKilled.content[0]!.text).toContain("ERROR: swarm_status denied");

          const sCrossRun = await statusTool.execute(
            { runId: runB.runId },
            { agent: "verifier", sessionID: "sess-ver-live" },
          );
          expect(sCrossRun.content[0]!.text).toContain("ERROR: swarm_status denied");

          const sWorker = await statusTool.execute(
            { runId: runB.runId },
            { agent: "verifier", sessionID: "sess-worker-live" },
          );
          expect(sWorker.content[0]!.text).toContain("ERROR: swarm_status denied");

          // Positive control: live verifier bound to target run A still allowed.
          const sLive = await statusTool.execute(
            { runId: runA.runId },
            { agent: "verifier", sessionID: "sess-ver-live" },
          );
          expect(sLive.content[0]!.text).toContain(`runId=${runA.runId}`);
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#913 verifierShellMutation closes positional-arg eval bypass", () => {
  test("denies single-string and 1-element-array eval $1/$0 mutations while preserving benign positional args", () => {
    const root = makeTempDir("913");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      let capturedPerm: HookFn | null = null;
      const cleanup = plugin.setup({
        location: { directory: project },
        tool: {
          transform: ((fn: (editor: ToolEditor) => void) =>
            fn({ namespace: () => {}, add: () => true })) as TransformFn,
        },
        permission: {
          hook: (_name: string, fn: HookFn) => {
            if (_name === "evaluate") capturedPerm = fn;
            return { dispose: () => {} };
          },
        },
      });
      const permHook = capturedPerm ?? (cleanup.hooks["evaluate"] as HookFn);
      const effectOf = (resources: unknown): string => {
        const ev: Record<string, unknown> = { agent: "verifier", action: "shell", tool: "shell", resources };
        permHook(ev);
        return typeof ev["effect"] === "string" ? ev["effect"] : "allow";
      };
      try {
        expect(effectOf("sh -c 'eval \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf("sh -c 'eval \"$0\"' 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf(["sh -c 'eval \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("deny");
        expect(effectOf(["sh", "-c", 'eval "$1"', "_", "sed -i s/a/b/ f"])).toBe("deny");
        // Benign controls stay allowed.
        expect(effectOf("sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("allow");
        expect(effectOf(["sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
        expect(effectOf("sh -c 'eval \"$1\"' _ 'echo ok'")).toBe("allow");
        expect(effectOf("sh -c 'echo eval \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("allow");
        expect(effectOf(["sh -c 'echo eval \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
        // Nested interpreter execution of positional args is denied.
        expect(effectOf("sh -c 'sh -c \"$1\"' _ 'sed -i s/a/b/ f'")).toBe("deny");
        expect(effectOf(["sh -c 'sh -c \"$1\"' _ 'sed -i s/a/b/ f'"])).toBe("deny");
        expect(effectOf(["sh -c 'sh -c \"echo \\\"$1\\\"\"' _ 'sed -i s/a/b/ f'"])).toBe("allow");
      } finally {
        cleanup();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#914 validateJsonSchema ignores inherited Object.prototype assertion keywords", () => {
  test("string-form workflow_run schema is unaffected by Object.prototype pollution", async () => {
    const root = makeTempDir("914");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const runCase = async (
          label: string,
          protoKey: string,
          protoVal: unknown,
          replyText: string,
          schema: string,
        ): Promise<string> => {
          const tools = new Map<string, ToolDef>();
          const cleanup = plugin.setup({
            location: { directory: project },
            session: {
              async create() {
                return { id: "s-child" };
              },
              async prompt() {
                return { parts: [{ type: "text", text: replyText }] };
              },
              async wait() {
                return {};
              },
              async context() {
                return [{ role: "assistant", parts: [{ type: "text", text: replyText }] }];
              },
              async get() {
                return {
                  id: "s-child",
                  model: { id: "m1", providerID: "p1" },
                  outcome: "succeeded",
                  tokens: { input: 1, output: 1 },
                };
              },
              async remove() {},
            },
            tool: {
              transform: ((fn: (editor: ToolEditor) => void) =>
                fn({
                  namespace: () => {},
                  add: (def: ToolDef) => {
                    tools.set(def.name, def);
                    return true;
                  },
                })) as TransformFn,
            },
          });
          const proto = Object.prototype as Record<string, unknown>;
          proto[protoKey] = protoVal;
          try {
            const res = await tools.get("workflow_run")!.execute(
              {
                description: label,
                script: JSON.stringify({ steps: [{ agent: { prompt: "hi", schema } }] }),
              },
              { agent: "coordinator", sessionID: "s-coord" },
            );
            return res.content[0]!.text;
          } finally {
            delete proto[protoKey];
            cleanup();
          }
        };

        const minRes = await runCase(
          "proto-minimum",
          "minimum",
          100,
          "5",
          JSON.stringify({ type: "number" }),
        );
        expect(JSON.parse(minRes)).toMatchObject({ status: "completed", result: 5 });

        const addPropRes = await runCase(
          "proto-additionalProperties",
          "additionalProperties",
          false,
          '{"a":1}',
          JSON.stringify({ type: "object" }),
        );
        expect(JSON.parse(addPropRes)).toMatchObject({ status: "completed", result: { a: 1 } });

        const reqRes = await runCase(
          "proto-required",
          "required",
          ["injected"],
          "{}",
          JSON.stringify({ type: "object" }),
        );
        expect(JSON.parse(reqRes)).toMatchObject({ status: "completed", result: {} });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#915 monitor_wait re-evaluates detectStall when working member refreshes updatedAt mid-scan", () => {
  test("returns timeout with stalled=false and posts no stall alert", async () => {
    const root = makeTempDir("915");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    try {
      await withXdg(join(root, "xdg"), async () => {
        const tools = new Map<string, ToolDef>();
        let runDir = "";
        let workerRefreshed = false;
        const cleanup = plugin.setup({
          location: { directory: project },
          tool: {
            transform: ((fn: (editor: ToolEditor) => void) =>
              fn({
                namespace: () => {},
                add: (def: ToolDef) => {
                  tools.set(def.name, def);
                  return true;
                },
              })) as TransformFn,
          },
          permission: { evaluate: () => {} } as { hook?: unknown },
          session: {
            async get({ sessionID }: { sessionID: string }) {
              if (!workerRefreshed && sessionID === "ses_worker") {
                workerRefreshed = true;
                await new Promise((r) => setTimeout(r, 20));
                updateMember(runDir, "worker", { state: "working", lastReadSeq: 0 });
              }
              return { id: sessionID, state: "running" };
            },
          },
        });
        try {
          const created = JSON.parse(
            (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" })).content[0]!
              .text,
          ) as { runId: string };
          runDir = listRuns(project)[0]!.runDir;
          addMember(runDir, { name: "worker", role: "worker", sessionID: "ses_worker" });
          const membersPath = join(runDir, "members.json");
          const data = JSON.parse(readFileSync(membersPath, "utf8")) as {
            members: Array<{ name: string; state: string; updatedAt: string }>;
          };
          for (const m of data.members) {
            if (m.name === "worker") {
              m.state = "working";
              m.updatedAt = "2020-01-01T00:00:00.000Z";
            }
            if (m.name === "coordinator") m.state = "waiting";
          }
          writeFileSync(membersPath, JSON.stringify(data, null, 2));

          const res = await tools.get("monitor_wait")!.execute(
            { runId: created.runId, timeoutMs: 0 },
            { agent: "monitor", sessionID: "ses_mon" },
          );
          const parsed = JSON.parse(res.content[0]!.text) as {
            outcome: string;
            report: { stalled: boolean };
          };
          expect(parsed.outcome).toBe("timeout");
          expect(parsed.report.stalled).toBe(false);
          expect(readBoard(runDir, 0).length).toBe(0);
        } finally {
          cleanup();
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
