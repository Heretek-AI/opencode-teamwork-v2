import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  addMember,
  createRun,
  validateView,
} from "../../src/core/index.ts";

// Isolate the XDG store before importing the plugin (mirrors p3-prompts.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const testRoot = mkdtempSync(join(tmpdir(), "teamwork-p3-agents-"));
const xdgDir = join(testRoot, "xdg");
const baseProjectDir = join(testRoot, "project");
mkdirSync(xdgDir, { recursive: true });
mkdirSync(baseProjectDir, { recursive: true });
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(testRoot, { recursive: true, force: true });
});

const REPO_ROOT = join(import.meta.dir, "../..");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
}

function makeProject(label: string): string {
  const dir = join(testRoot, `project-${label}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function validViewFixture(): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: 3,
    updated_at: "2026-12-21T00:00:00.000Z",
    headline: "Core store underway",
    phase: { label: "build", index: 1, total: 3 },
    attention: [{ id: "att-1", kind: "fyi", severity: "low", text: "started" }],
    workstreams: [{ id: "ws-1", state: "active" }],
    milestones: [{ id: "m-1", state: "queued" }],
    risks: [{ id: "r-1", kind: "quota", severity: "high" }],
    goal: "Ship the core store",
    running_summary: "Board and store implemented.",
    threads: [{ id: "thread-1", state: "active", kind: "fyi" }],
    reel: { frames: [{ seq: 1, headline: "start" }, { seq: 3, headline: "green" }] },
  };
}

interface CapturedCall {
  api: "session" | "model";
  method: string;
  arg: unknown;
}

interface HostControl {
  calls: CapturedCall[];
  sessions: Map<string, Record<string, unknown>>;
  getThrow: Set<string>;
  warns: string[];
}

function newHostControl(): HostControl {
  return { calls: [], sessions: new Map(), getThrow: new Set(), warns: [] };
}

let fakeSessionCounter = 0;

function argRecord(arg: unknown): Record<string, unknown> {
  return arg !== null && typeof arg === "object" && !Array.isArray(arg)
    ? (arg as Record<string, unknown>)
    : {};
}

function makeFakeHost(host: HostControl): {
  session: Record<string, (arg?: unknown) => Promise<unknown>>;
  model: Record<string, (arg?: unknown) => Promise<unknown>>;
} {
  const record = (api: "session" | "model", method: string, arg: unknown): Record<string, unknown> => {
    host.calls.push({ api, method, arg });
    return argRecord(arg);
  };
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async (arg?: unknown) => {
      const input = record("session", "create", arg);
      fakeSessionCounter += 1;
      const id = `ses_p3a_${fakeSessionCounter}`;
      host.sessions.set(id, { id, agent: input["agent"], model: input["model"], location: input["location"] });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      record("session", "prompt", arg);
      return {};
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      if (host.getThrow.has(sessionID)) throw new Error(`host get failed for ${sessionID}`);
      const existing = host.sessions.get(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: "succeeded",
        time: { idle: 12345 },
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
      host.sessions.delete(String(input["sessionID"] ?? ""));
      return {};
    },
    switchModel: async (arg?: unknown) => {
      record("session", "switchModel", arg);
      return {};
    },
  };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async (arg?: unknown) => {
      record("model", "list", arg);
      return { data: [{ id: "group/muse-x", providerID: "magpie", variants: [{ id: "low" }] }] };
    },
    default: async (arg?: unknown) => {
      record("model", "default", arg);
      return { data: { id: "group/muse-x", providerID: "magpie" } };
    },
  };
  return { session, model };
}

interface CapturedPlugin {
  tools: ToolDefinition[];
  host: HostControl;
  cleanup: () => void;
}


function makePluginContext(options?: { projectDir?: string }): CapturedPlugin {
  const tools: ToolDefinition[] = [];
  const host = newHostControl();
  const api = makeFakeHost(host);
  const ctx: PluginContext = {
    location: { directory: options?.projectDir ?? baseProjectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: {
        before: (handler: HookHandler) => {
          void handler;
        },
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        void name;
        void handler;
      },
    },
    log: {
      warn: (message: string) => {
        host.warns.push(message);
      },
    },
    session: api.session,
    model: api.model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, host, cleanup: () => void cleanup() };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonText(result: ToolResult): unknown {
  return JSON.parse(resultText(result)) as unknown;
}

function expectError(result: ToolResult): string {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(true);
  return text;
}

const COORD_CTX = { agent: "coordinator", sessionID: "ses_p3a_coord" };
const WORKER_CTX = { agent: "worker", sessionID: "ses_p3a_worker" };
const NARRATOR_CTX = { agent: "narrator", sessionID: "ses_p3a_narrator" };
const MONITOR_CTX = { agent: "monitor", sessionID: "ses_p3a_monitor" };
const VERIFIER_CTX = { agent: "verifier", sessionID: "ses_p3a_verifier" };

// ---------------------------------------------------------------------------
// (A) #659: swarm_add fan-out naming rule is false for string-array tasks
// ---------------------------------------------------------------------------

describe("(A) #659 swarm_add fan-out naming prompt truth", () => {
  test("coordinator.md qualifies the count rule to integer tasks/n and states string-array always suffixed", () => {
    const coordinator = normalize(readRepoFile("agents/coordinator.md"));
    expect(
      coordinator,
      "integer fan-out keeps count>1 suffix rule (qualified as integer)",
    ).toMatch(/integer[^;]{0,160}only when the count is above 1, else just `name`/i);
    expect(
      coordinator,
      "string-array tasks must be stated always suffixed name-1..name-L with slice appended",
    ).toMatch(/string-array[^.]{0,160}always[^.]{0,80}name-1/i);
    expect(coordinator).toMatch(/blank line[^.]{0,40}slice|slice[^.]{0,40}blank line/i);
    // The old unqualified statement (tasks/n share one count rule) is gone.
    expect(coordinator).not.toMatch(/`tasks`\/`n` \(fan-out 1–16; names become `name-1`\.\.`name-n` only when/);
  });
});

// ---------------------------------------------------------------------------
// (B) #659: board_wait tool description promises a narrator watcher park
// ---------------------------------------------------------------------------

describe("(B) #659 board_wait description vs narrator denial", () => {
  test("board_wait descriptions never promise a narrator watcher park; dormant-monitor named", () => {
    const captured = makePluginContext({ projectDir: makeProject("board-wait-desc") });
    try {
      const tool = toolByName(captured.tools, "board_wait");
      const mentionsOnly = tool.input.properties?.["mentionsOnly"] as { description?: unknown } | undefined;
      const mentionsDesc = typeof mentionsOnly?.description === "string" ? mentionsOnly.description : "";
      expect(tool.description).not.toContain("narrator watcher park");
      expect(tool.description).not.toContain("narrator/monitor dormant-revival watcher park");
      expect(mentionsDesc).not.toContain("narrator watcher park");
      expect(mentionsDesc).toContain("dormant-monitor");
      expect(tool.description).toContain("dormant-monitor");
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// (C) #659: narrator view.json transcription headed "exactly as validator"
// ---------------------------------------------------------------------------

describe("(C) #659 narrator view.json transcription vs validateView", () => {
  test("reel/feedback_ack/now optional; headline and phase.label non-empty", () => {
    const narrator = normalize(readRepoFile("agents/narrator.md"));

    const requiredStart = narrator.indexOf("Required top-level keys");
    const optionalStart = narrator.indexOf("Optional", requiredStart);
    expect(requiredStart).toBeGreaterThanOrEqual(0);
    expect(optionalStart).toBeGreaterThan(requiredStart);
    const requiredSection = narrator.slice(requiredStart, optionalStart);
    expect(requiredSection).not.toContain("`reel");
    expect(requiredSection).toContain("`headline` (non-empty string)");
    expect(requiredSection).toMatch(/`label` non-empty string/);

    const optionalSection = narrator.slice(optionalStart, optionalStart + 600);
    expect(optionalSection).toContain("`reel{frames}`");
    expect(optionalSection).toContain("`feedback_ack{through_seq,text}`");
    expect(optionalSection).toContain("`now{");
    expect(optionalSection).toContain("2–24");

    // Validator truth the transcription now states.
    const withoutOptional = validViewFixture();
    delete withoutOptional["reel"];
    expect(validateView(withoutOptional) as unknown).toEqual(withoutOptional);
    const emptyHeadline = validViewFixture();
    emptyHeadline["headline"] = "";
    expect(() => validateView(emptyHeadline)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// (D) #659: optional schema fields dropped from prompt transcriptions
// ---------------------------------------------------------------------------

describe("(D) #659 dropped optionals documented", () => {
  test("coordinator teaches workflow cancel, credits flags + quota-0 trap, board_wait mentionsOnly", () => {
    const coordinator = normalize(readRepoFile("agents/coordinator.md"));
    expect(coordinator).toMatch(/teamwork_workflow_status[^.]{0,200}cancel/i);
    expect(coordinator).toContain("useCredits");
    expect(coordinator).toContain("creditsAvailable");
    expect(coordinator).toContain("`quotaRemaining: 0` refuses unless");
    expect(coordinator).toContain("mentionsOnly");
    // swarm_model window also carries the credits flags.
    const modelStart = coordinator.indexOf("`teamwork_swarm_model` —");
    const modelWindow = modelStart >= 0 ? coordinator.slice(modelStart, modelStart + 700) : "";
    expect(modelWindow).toContain("useCredits");
  });

  test("worker.md and verifier.md board_wait transcriptions name mentionsOnly", () => {
    expect(normalize(readRepoFile("agents/worker.md"))).toContain("mentionsOnly");
    expect(normalize(readRepoFile("agents/verifier.md"))).toContain("mentionsOnly");
  });

  test("installed prompts stay within the 6200-word budget", () => {
    let totalWords = 0;
    for (const file of ["coordinator.md", "worker.md", "verifier.md", "monitor.md", "narrator.md"]) {
      totalWords += readRepoFile(join("agents", file)).split(/\s+/).filter(Boolean).length;
    }
    expect(totalWords).toBeLessThanOrEqual(6200);
  });
});

// ---------------------------------------------------------------------------
// (E) #659: six tools are frontmatter-only; bodies must gate denied agents
// ---------------------------------------------------------------------------

describe("(E) #659 tool-body frontmatter gates for the six tools", () => {
  test("ping/run_create/run_list/swarm_models denied for subagent roles, allowed for coordinator", async () => {
    const captured = makePluginContext({ projectDir: makeProject("gates-simple") });
    try {
      const ping = toolByName(captured.tools, "ping").execute;
      expect(resultText(await ping({}, COORD_CTX))).toBe("pong");
      for (const deniedCtx of [WORKER_CTX, NARRATOR_CTX, MONITOR_CTX, VERIFIER_CTX]) {
        const text = expectError(await ping({}, deniedCtx));
        expect(text).toContain("ping denied");
      }

      const runCreate = toolByName(captured.tools, "run_create").execute;
      expectError(await runCreate({ goal: "denied-create" }, WORKER_CTX));
      const created = parseJsonText(await runCreate({ goal: "allowed-create" }, COORD_CTX)) as {
        runId: string;
      };
      expect(typeof created.runId).toBe("string");
      expect(created.runId.length).toBeGreaterThan(0);
      expectError(await runCreate({ goal: "denied-create-2" }, NARRATOR_CTX));

      const runList = toolByName(captured.tools, "run_list").execute;
      expectError(await runList({}, WORKER_CTX));
      const listed = parseJsonText(await runList({}, COORD_CTX)) as { runs: unknown[] };
      expect(Array.isArray(listed.runs)).toBe(true);

      const swarmModels = toolByName(captured.tools, "swarm_models").execute;
      expectError(await swarmModels({}, WORKER_CTX));
      expectError(await swarmModels({}, VERIFIER_CTX));
      expect(resultText(await swarmModels({}, COORD_CTX))).toContain("default:");
    } finally {
      captured.cleanup();
    }
  });

  test("swarm_status denied for worker/narrator/monitor, allowed for verifier and coordinator", async () => {
    const project = makeProject("gate-status");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "p3a-gate-status" });
      const status = toolByName(captured.tools, "swarm_status").execute;
      for (const deniedCtx of [WORKER_CTX, NARRATOR_CTX, MONITOR_CTX]) {
        const text = expectError(await status({ runId: handle.runId }, deniedCtx));
        expect(text).toContain("swarm_status denied");
      }
      expect(resultText(await status({ runId: handle.runId }, VERIFIER_CTX))).toContain(
        `runId=${handle.runId}`,
      );
      expect(resultText(await status({ runId: handle.runId }, COORD_CTX))).toContain(
        `runId=${handle.runId}`,
      );
    } finally {
      captured.cleanup();
    }
  });

  test("workflow_status: subagent read and cancel denied; coordinator read and cancel allowed", async () => {
    const captured = makePluginContext({ projectDir: makeProject("gate-workflow") });
    try {
      const run = parseJsonText(
        await toolByName(captured.tools, "workflow_run").execute(
          {
            description: "p3a-gate-workflow",
            waitMsBeforeAsync: 10,
            script: JSON.stringify({ steps: [{ sleep: 60000 }] }),
          },
          COORD_CTX,
        ),
      ) as { workflowId: string; status: string };
      expect(run.status).toBe("running");
      const workflowStatus = toolByName(captured.tools, "workflow_status").execute;

      expectError(await workflowStatus({ workflowId: run.workflowId }, WORKER_CTX));
      const cancelDenied = expectError(
        await workflowStatus({ workflowId: run.workflowId, cancel: true }, WORKER_CTX),
      );
      expect(cancelDenied).toContain("workflow_status denied");
      expectError(await workflowStatus({ workflowId: run.workflowId, cancel: true }, VERIFIER_CTX));

      const read = parseJsonText(await workflowStatus({ workflowId: run.workflowId }, COORD_CTX)) as {
        status: string;
      };
      // Denied cancel above must not have cancelled the workflow.
      expect(read.status).toBe("running");

      const cancelled = parseJsonText(
        await workflowStatus({ workflowId: run.workflowId, cancel: true }, COORD_CTX),
      ) as { status: string; cancelled: boolean };
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.cancelled).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// (F) #665 companion pin: exact #238 files-only reasons (also strengthened
// in plugin.test.ts). Body already emits these, so this passes pre-fix.
// ---------------------------------------------------------------------------

describe("(F) #665 exact narrator denial reasons in unit seam", () => {
  test("board_post and board_wait narrator denials carry the exact files-only reason", async () => {
    const project = makeProject("narrator-reasons");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "p3a-narrator-reasons" });
      addMember(handle.runDir, { name: "alice" });
      const postDenied = expectError(
        await toolByName(captured.tools, "board_post").execute(
          { runId: handle.runId, from: "narrator", text: "@all hi" },
          NARRATOR_CTX,
        ),
      );
      expect(postDenied).toContain(
        "board_post denied: narrator is files-only and must never post to the board",
      );
      const waitDenied = expectError(
        await toolByName(captured.tools, "board_wait").execute(
          { runId: handle.runId, member: "narrator", sinceSeq: 0, timeoutMs: 0 },
          NARRATOR_CTX,
        ),
      );
      expect(waitDenied).toContain(
        "board_wait denied: narrator is files-only and must not wait on the board",
      );
    } finally {
      captured.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// (G) #664: swarm_status silently swallows session.get failures
// ---------------------------------------------------------------------------

describe("(G) #664 swarm_status session.get failure is observable", () => {
  test("throwing session.get marks the member line sessionLookup=failed and warns; ok member unmarked", async () => {
    const project = makeProject("status-get-failure");
    const captured = makePluginContext({ projectDir: project });
    try {
      const handle = createRun(project, { goal: "p3a-status-get-failure" });
      addMember(handle.runDir, { name: "okone", role: "worker", sessionID: "ses_p3a_ok" });
      addMember(handle.runDir, { name: "brokenone", role: "worker", sessionID: "ses_p3a_broken" });
      captured.host.getThrow.add("ses_p3a_broken");

      const text = resultText(
        await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, COORD_CTX),
      );
      const lineFor = (name: string): string =>
        text.split("\n").find((line) => line.startsWith(`${name} `)) ?? "";
      expect(lineFor("brokenone")).toContain("sessionLookup=failed");
      expect(lineFor("brokenone")).toContain("tokens=unknown");
      expect(lineFor("okone")).not.toContain("sessionLookup=failed");
      expect(lineFor("okone")).toContain("tokens=17");
      expect(
        captured.host.warns.some((warn) => warn.includes("swarm_status")),
        `expected a swarm_status WARN, got: ${captured.host.warns.join(" | ")}`,
      ).toBe(true);
    } finally {
      captured.cleanup();
    }
  });
});
