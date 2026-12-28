import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";
import {
  RunError,
  addMember,
  appendBoardMessage,
  createRun,
  detectStall,
  doneMessage,
  getMember,
  loadRun,
  markMemberKilled,
  readBoard,
  removeMemberWorkspace,
  updateMember,
  validateView,
  wakesMember,
  type BoardMessage,
  type MemberRecord,
} from "../../src/core/index.ts";
import { incompleteMembers } from "../../src/cli/index.ts";

// Isolate the XDG store before importing the plugin (mirrors the existing
// plugin suites: the store env is read at call time, set early regardless).
const previousXdg = process.env["XDG_DATA_HOME"];
const testRoot = mkdtempSync(join(tmpdir(), "teamwork-p3-prompts-"));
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
  contexts: Map<string, unknown>;
  promptTexts: Map<string, string>;
  busy: Set<string>;
  assistantForPrompt: ((sessionID: string, promptText: string) => string | undefined) | undefined;
}

function newHostControl(): HostControl {
  return {
    calls: [],
    sessions: new Map(),
    contexts: new Map(),
    promptTexts: new Map(),
    busy: new Set(),
    assistantForPrompt: undefined,
  };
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
      const id = `ses_p3_${fakeSessionCounter}`;
      host.sessions.set(id, {
        id,
        agent: input["agent"],
        model: input["model"],
        location: input["location"],
      });
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = record("session", "prompt", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const text = typeof input["text"] === "string" ? input["text"] : "";
      host.promptTexts.set(sessionID, text);
      const reply = host.assistantForPrompt?.(sessionID, text);
      if (reply !== undefined) {
        host.contexts.set(sessionID, [{ role: "assistant", type: "assistant", content: reply }]);
      }
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = record("session", "get", arg);
      const sessionID = String(input["sessionID"] ?? "");
      const existing = host.sessions.get(sessionID);
      const busy = host.busy.has(sessionID);
      return {
        id: sessionID,
        agent: existing?.["agent"] ?? "worker",
        model: existing?.["model"] ?? { id: "host-model", providerID: "hostprov" },
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 999, write: 7 } },
        outcome: busy ? undefined : "succeeded",
        time: busy ? { busy: 12345 } : { idle: 12345 },
      };
    },
    context: async (arg?: unknown) => {
      const input = record("session", "context", arg);
      const sessionID = String(input["sessionID"] ?? "");
      return host.contexts.has(sessionID) ? host.contexts.get(sessionID) : [];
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
  ctx: PluginContext;
  tools: ToolDefinition[];
  host: HostControl;
  cleanup: () => void;
}

function makePluginContext(options?: {
  withHostApi?: boolean;
  host?: HostControl;
  projectDir?: string;
}): CapturedPlugin {
  const tools: ToolDefinition[] = [];
  const host = options?.host ?? newHostControl();
  const beforeHandlers: HookHandler[] = [];
  const api = options?.withHostApi === true ? makeFakeHost(host) : undefined;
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
          beforeHandlers.push(handler);
        },
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        void name;
        void handler;
      },
    },
    ...(api !== undefined ? { session: api.session, model: api.model } : {}),
  };
  const cleanup = plugin.setup(ctx);
  return { ctx, tools, host, cleanup: () => void cleanup() };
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

function viewWriteClauses(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/view_write/gi)) {
    const index = match.index ?? 0;
    out.push(text.slice(Math.max(0, index - 300), index + 300));
  }
  return out;
}

// ---------------------------------------------------------------------------
// #608: README completion protocol vs runtime doneMessage prefixing + CLI binding
// ---------------------------------------------------------------------------

describe("#608 completion protocol", () => {
  function boardMessage(
    seq: number,
    from: string,
    text: string,
    mentions: string[],
    kind: "message" | "done" = "message",
  ): BoardMessage {
    return { seq, from, text, mentions, channel: "main", channels: [], kind };
  }

  test("runtime: canonical [done] brief=#N binds; stale @coordinator prefix is prefixed and unbound", () => {
    const canonical = doneMessage("[done] brief=#2 ok", "worker");
    expect(canonical.kind).toBe("done");
    expect(canonical.mentions).toEqual(["coordinator"]);
    expect(canonical.text.startsWith("[done] brief=#2")).toBe(true);

    const stale = doneMessage("@coordinator [done] brief=#2 ok", "worker");
    expect(stale.text).toBe("[done] @coordinator [done] brief=#2 ok");

    const brief1 = boardMessage(1, "coordinator", "@alice brief one", ["alice"]);
    const canonicalDone = doneMessage("[done] brief=#1 ok", "alice");
    const doneMsg = boardMessage(2, "alice", canonicalDone.text, [...(canonicalDone.mentions ?? [])], "done");
    expect(incompleteMembers([brief1, doneMsg])).not.toContain("alice");

    // Distinguish a real binding from the stale form's legacy unbound fallback:
    // re-brief at seq 2; a completion bound to #1 is incomplete for #2, while
    // the prefixed stale text parses as unbound and satisfies #2 by sequence.
    const brief2 = boardMessage(2, "coordinator", "@alice re-brief", ["alice"]);
    const boundOld = doneMessage("[done] brief=#1 ok", "alice");
    const boundOldMsg = boardMessage(3, "alice", boundOld.text, [...(boundOld.mentions ?? [])], "done");
    expect(incompleteMembers([brief1, brief2, boundOldMsg])).toEqual(["alice"]);

    const staleOld = doneMessage("@coordinator [done] brief=#1 ok", "alice");
    expect(staleOld.text).toBe("[done] @coordinator [done] brief=#1 ok");
    const staleOldMsg = boardMessage(3, "alice", staleOld.text, [...(staleOld.mentions ?? [])], "done");
    expect(incompleteMembers([brief1, brief2, staleOldMsg])).toEqual([]);
  });

  test("prompt/doc: README states structured kind:done completion with canonical [done] brief=#N text", () => {
    const readme = normalize(readRepoFile("README.md"));
    expect(readme).not.toContain("@coordinator [done] brief=#");
    expect(readme).toMatch(/kind\s*:\s*["'`]?done/i);
    expect(readme).toContain("[done] brief=#<N>");
  });
});

// ---------------------------------------------------------------------------
// #607: view_write narrator-N shard acceptance vs README/SECURITY exact-only claims
// ---------------------------------------------------------------------------

describe("#607 view_write narrator shards", () => {
  test("runtime: view_write accepts narrator-N shard and denies lookalikes", async () => {
    const captured = makePluginContext({ projectDir: makeProject("view-shard") });
    try {
      const created = parseJsonText(
        await toolByName(captured.tools, "run_create").execute({ goal: "p3-view-shard" }),
      ) as { runId: string };
      const view = validViewFixture();
      const viewWrite = toolByName(captured.tools, "view_write");

      const shard = parseJsonText(
        await viewWrite.execute({ runId: created.runId, view }, { agent: "narrator-1" }),
      ) as { ok?: unknown };
      expect(shard.ok).toBe(true);

      expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "narrator-x" }));
      expectError(await viewWrite.execute({ runId: created.runId, view }, { agent: "worker-coordinator" }));
    } finally {
      captured.cleanup();
    }
  });

  test("prompt/doc: README and SECURITY state narrator-N view_write shards accepted", () => {
    const readme = normalize(readRepoFile("README.md"));
    const security = normalize(readRepoFile("SECURITY.md"));

    const readmeGate = viewWriteClauses(readme).find(
      (clause) => /narrator-(?:N|\d+|<digits>)/i.test(clause) && /shard|fan-out/i.test(clause),
    );
    expect(readmeGate, "README.md must state narrator-N fan-out shards are accepted for view_write (#607)").toBeDefined();

    const securityGate = viewWriteClauses(security).find(
      (clause) => /narrator-(?:N|\d+|<digits>)/i.test(clause) && /shard|fan-out/i.test(clause),
    );
    expect(
      securityGate,
      "SECURITY.md must state narrator-N fan-out shards are accepted for view_write (#607)",
    ).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// #606: verifier report template author=@<worker> wakes the author worker
// ---------------------------------------------------------------------------

describe("#606 verifier report author addressing", () => {
  test("runtime: structured verifier done mentions only coordinator when author is un-addressed", () => {
    const project = makeProject("verifier-author");
    const handle = createRun(project, { goal: "p3-verifier-author" });
    addMember(handle.runDir, { name: "verifier", role: "verifier", workspace: { mode: "inherit" } });
    addMember(handle.runDir, { name: "alice", role: "worker" });

    const cleanText =
      "[done] brief=#1 verifier: PASS bun test exit=0 evidence=#2 author=alice";
    const clean = appendBoardMessage(handle.runDir, doneMessage(cleanText, "verifier"));
    expect(clean.mentions).toContain("coordinator");
    expect(clean.mentions).not.toContain("alice");
    expect(wakesMember(clean, "alice")).toBe(false);
    expect(wakesMember(clean, "coordinator")).toBe(true);

    // Document the runtime behavior the stale template triggered: @alice in
    // free text is collected into mentions and wakes the author worker.
    const staleText =
      "[done] brief=#1 verifier: PASS bun test exit=0 evidence=#2 author=@alice";
    const stale = appendBoardMessage(handle.runDir, doneMessage(staleText, "verifier"));
    expect(stale.mentions).toContain("alice");
    expect(wakesMember(stale, "alice")).toBe(true);
    expect(readBoard(handle.runDir, 0)).toHaveLength(2);
  });

  test("prompt: verifier.md uses an un-addressed author reference (no author=@)", () => {
    const verifier = normalize(readRepoFile("agents/verifier.md"));
    expect(verifier).not.toContain("author=@");
    expect(verifier).toMatch(/author[=:]\s*`?(?!@)(?:<[a-z-]+>|[a-z][a-z0-9_-]*)/i);
  });
});

// ---------------------------------------------------------------------------
// #604: stale working = hung; idle host session with registry working = stopped
// ---------------------------------------------------------------------------

describe("#604 stall hung rule and status derivation", () => {
  const NOW = "2026-01-01T00:00:00.000Z";
  const OLD = "2025-12-31T23:40:00.000Z";

  function stallMember(patch: Partial<MemberRecord> & { name: string }): MemberRecord {
    return {
      role: "worker",
      parentMember: null,
      state: "waiting",
      sessionID: null,
      agent: null,
      model: null,
      workspace: { mode: "inherit" },
      channels: [],
      mentionsOnly: true,
      createdSeq: 0,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...patch,
    };
  }

  test("runtime: aged working watcher is hung (stalled) while fresh working masks", () => {
    const coordinator = stallMember({ name: "coordinator", role: "coordinator" });
    const aged = stallMember({ name: "alice", state: "working", updatedAt: OLD });
    const hung = detectStall({ members: [coordinator, aged], board: [], doneSeq: null }, { now: NOW });
    expect(hung.stalled).toBe(true);
    expect(hung.cause).toBe("hung");
    expect(hung.waitingOn).toEqual(["alice"]);
    expect(hung.summary).toContain("hung");

    const fresh = stallMember({ name: "alice", state: "working", updatedAt: NOW });
    const masked = detectStall({ members: [coordinator, fresh], board: [], doneSeq: null }, { now: NOW });
    expect(masked.stalled).toBe(false);
    expect(masked.cause).toBeUndefined();
    expect(masked.summary).toContain("alice is working");
  });

  test("runtime: swarm_status derives stopped for registry working with idle bound session", async () => {
    const project = makeProject("status-idle");
    const captured = makePluginContext({
      withHostApi: true,
      projectDir: project,
    });
    try {
      const handle = createRun(project, { goal: "p3-status-idle" });
      addMember(handle.runDir, {
        name: "beta",
        role: "worker",
        sessionID: "ses_p3_idle",
        workspace: { mode: "inherit" },
      });
      updateMember(handle.runDir, "beta", { state: "working" });

      addMember(handle.runDir, {
        name: "alpha",
        role: "worker",
        sessionID: "ses_p3_busy",
        workspace: { mode: "inherit" },
      });
      captured.host.busy.add("ses_p3_busy");

      addMember(handle.runDir, {
        name: "gamma",
        role: "worker",
        sessionID: "ses_p3_waiting",
        workspace: { mode: "inherit" },
      });

      addMember(handle.runDir, {
        name: "delta",
        role: "worker",
        sessionID: "ses_p3_killed",
        workspace: { mode: "inherit" },
      });
      updateMember(handle.runDir, "delta", { state: "working" });
      markMemberKilled(handle.runDir, "delta");

      const status = resultText(
        await toolByName(captured.tools, "swarm_status").execute(
          { runId: handle.runId },
          { agent: "coordinator", sessionID: "ses_p3_coord" },
        ),
      );
      const lineFor = (name: string): string =>
        status.split("\n").find((line) => line.startsWith(`${name} `)) ?? "";
      expect(lineFor("beta")).toContain("state=stopped");
      expect(lineFor("alpha")).toContain("state=working");
      expect(lineFor("gamma")).toContain("state=waiting");
      expect(lineFor("delta")).toContain("state=killed");
    } finally {
      captured.cleanup();
    }
  });

  test("prompt: monitor/coordinator/agents-README document hung stale-working rule and idle->stopped", () => {
    const monitor = normalize(readRepoFile("agents/monitor.md"));
    const coordinator = normalize(readRepoFile("agents/coordinator.md"));
    const agentsReadme = normalize(readRepoFile("agents/README.md"));

    for (const [file, text] of [
      ["agents/monitor.md", monitor],
      ["agents/coordinator.md", coordinator],
      ["agents/README.md", agentsReadme],
    ] as const) {
      expect(text, `${file} must document hung stale-working watchers (#604)`).toMatch(/hung/i);
      expect(text, `${file} must document the stale-working bound (#604)`).toMatch(
        /stale|600000|10 minutes/i,
      );
    }

    expect(monitor).not.toContain("If anyone is `working`, it is not a stall");
    expect(monitor).not.toContain("A single `working` member clears the stall");
    expect(coordinator).not.toContain("otherwise the registry state");
    expect(coordinator).not.toMatch(/if anyone is `working` there is no stall/i);
    expect(
      coordinator,
      "coordinator.md must state registry working with idle host session derives stopped (#604)",
    ).toMatch(/idle[\s\S]{0,200}stopped|stopped[\s\S]{0,200}idle/i);
  });
});

// ---------------------------------------------------------------------------
// #590: global view id uniqueness across the whole document
// ---------------------------------------------------------------------------

describe("#590 view global id uniqueness", () => {
  test("runtime: validateView rejects cross-list duplicate id and accepts unique view", () => {
    const unique = validViewFixture();
    expect(validateView(unique) as unknown).toEqual(unique);

    const colliding = validViewFixture();
    colliding["threads"] = [{ id: "dup-1", state: "active" }];
    colliding["attention"] = [{ id: "dup-1" }];
    let caught: unknown;
    try {
      validateView(colliding);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunError);
    const runError = caught as RunError;
    expect(runError.code).toBe("invalid_view");
    expect(runError.message).toContain('view contains duplicate id "dup-1"');
  });

  test("prompt: narrator.md states global id namespace and preserves thread-id uniqueness", () => {
    const narrator = normalize(readRepoFile("agents/narrator.md"));
    expect(narrator).toContain("thread `id`s must be unique (duplicate thread ids are rejected)");
    expect(
      narrator,
      "narrator.md must state ids are globally unique across the whole view (#590)",
    ).toMatch(/global|anywhere in the view|one namespace/i);
  });
});

// ---------------------------------------------------------------------------
// #589: inherit kill deletes nothing; only share/branch remove workspace
// ---------------------------------------------------------------------------

describe("#589 inherit kill workspace deletion", () => {
  test("runtime: removeMemberWorkspace is a no-op for inherit", () => {
    const project = makeProject("inherit-noop");
    const keepFile = join(project, "keep.txt");
    writeFileSync(keepFile, "keep\n", "utf8");
    const handle = createRun(project, { goal: "p3-inherit-noop" });
    addMember(handle.runDir, { name: "alice", role: "worker", workspace: { mode: "inherit" } });
    const before = getMember(handle.runDir, "alice");
    removeMemberWorkspace(handle.runDir, "alice");
    const after = getMember(handle.runDir, "alice");
    expect(after).toEqual(before);
    expect(after.workspace).toEqual({ mode: "inherit" });
    expect(existsSync(keepFile)).toBe(true);
  });

  test("prompt: worker.md and verifier.md qualify kill deletion to share/branch and inherit no-op", () => {
    for (const file of ["agents/worker.md", "agents/verifier.md"] as const) {
      const text = normalize(readRepoFile(file));
      expect(
        text,
        `${file} must not keep an unscoped "kill deletes workspace" claim (#589)`,
      ).not.toMatch(/kill deletes workspace(?!\s+(?:only|in|for|on|when|if))/i);
      expect(
        text,
        `${file} must qualify workspace deletion to share/branch (#589)`,
      ).toMatch(
        /(?:(?:kill|del(?:ete|etes|eted|etion))[^.]{0,180}(?:share[\s\S]{0,40}branch|branch[\s\S]{0,40}share)|(?:share[\s\S]{0,40}branch|branch[\s\S]{0,40}share)[^.]{0,180}(?:kill|del(?:ete|etes|eted|etion)))/i,
      );
      expect(
        text,
        `${file} must state inherit kill deletes nothing/no-op (#589)`,
      ).toMatch(
        /inherit[^.]{0,160}(?:deletes nothing|deletes no|no-op|nothing is deleted|nothing)|(?:deletes nothing|deletes no|no-op|nothing is deleted)[^.]{0,160}inherit/i,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// #563: swarm_title persists to run.json; workflow schema required for every agent call
// ---------------------------------------------------------------------------

describe("#563 coordinator prompt title persistence and workflow schema", () => {
  test("runtime: swarm_title persists title to run.json and swarm_status header; workflow agent without schema fails before session", async () => {
    const project = makeProject("title-persist");
    const captured = makePluginContext({
      withHostApi: true,
      projectDir: project,
    });
    try {
      const handle = createRun(project, { goal: "p3-title-persist" });
      const coordCtx = { agent: "coordinator", sessionID: "ses_p3_coord" };
      const titleResult = parseJsonText(
        await toolByName(captured.tools, "swarm_title").execute(
          { runId: handle.runId, title: "Ship P3 Prompts" },
          coordCtx,
        ),
      ) as Record<string, unknown>;
      expect(titleResult["title"]).toBe("Ship P3 Prompts");
      expect(loadRun(handle.runDir).title).toBe("Ship P3 Prompts");
      const board = readBoard(handle.runDir, 0);
      expect(board.some((m) => m.from === "coordinator" && m.text === "[title] Ship P3 Prompts")).toBe(true);
      const status = resultText(
        await toolByName(captured.tools, "swarm_status").execute({ runId: handle.runId }, coordCtx),
      );
      expect(status.split("\n")[0]).toContain("title=Ship P3 Prompts");
    } finally {
      captured.cleanup();
    }

    const workflow = makePluginContext({
      withHostApi: true,
      projectDir: makeProject("workflow-schema"),
    });
    try {
      const wfCtx = { agent: "coordinator", sessionID: "ses_p3_wf" };
      const noSchema = parseJsonText(
        await toolByName(workflow.tools, "workflow_run").execute(
          {
            description: "p3-no-schema-agent",
            script: JSON.stringify({ steps: [{ agent: { prompt: "do task" } }] }),
          },
          wfCtx,
        ),
      ) as Record<string, unknown>;
      expect(noSchema["status"]).toBe("failed");
      const error = noSchema["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(error?.name).toBe("WorkflowError");
      expect(String(error?.message ?? "")).toMatch(/schema/i);
      expect(String(error?.message ?? "")).toContain("finish gate");

      const manyNoSchema = parseJsonText(
        await toolByName(workflow.tools, "workflow_run").execute(
          {
            description: "p3-no-schema-agent-many",
            script: JSON.stringify({
              steps: [{ agentMany: { items: ["x"], prompt: { $template: "{{item}}" } } }],
            }),
          },
          wfCtx,
        ),
      ) as Record<string, unknown>;
      expect(manyNoSchema["status"]).toBe("failed");
      const manyError = manyNoSchema["error"] as { name?: unknown; message?: unknown } | undefined;
      expect(manyError?.name).toBe("WorkflowError");
      expect(String(manyError?.message ?? "")).toMatch(/schema/i);

      const sessionCreates = workflow.host.calls.filter(
        (call) => call.api === "session" && call.method === "create",
      );
      expect(sessionCreates).toHaveLength(0);
    } finally {
      workflow.cleanup();
    }
  });

  test("prompt: coordinator.md states title persistence and mandatory workflow schema", () => {
    const coordinator = normalize(readRepoFile("agents/coordinator.md"));
    expect(coordinator).not.toContain("no `run.json` field is mutated");
    expect(coordinator).not.toContain("(no `run.json` field is mutated)");

    const titleWindows = [...coordinator.matchAll(/teamwork_swarm_title/gi)].map((match) => {
      const index = match.index ?? 0;
      return coordinator.slice(Math.max(0, index - 80), index + 420);
    });
    expect(
      titleWindows.some((window) => /run\.json/i.test(window) && /persist/i.test(window)),
      "coordinator.md swarm_title section must state the title persists to run.json (#563)",
    ).toBe(true);

    expect(coordinator, "coordinator.md must not show schema as optional (#563)").not.toContain("schema?");
    expect(coordinator).not.toMatch(/last assistant text/i);

    const specStart = coordinator.indexOf("Spec shape:");
    const specEnd = coordinator.indexOf("Workflow vs swarm");
    const spec = specStart >= 0 && specEnd > specStart ? coordinator.slice(specStart, specEnd) : "";
    const specSentences = spec.split(/\.(?=\s)/);
    expect(
      specSentences.some(
        (sentence) =>
          /schema/i.test(sentence) && /required/i.test(sentence) && /agentmany|agent/i.test(sentence),
      ),
      "coordinator.md must state a schema is required for every agent/agentMany call (#563)",
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Budget/canonical guard (#456/#588): installed prompts retain canonical
// sentences and stay within the shared word budget (passes before and after).
// ---------------------------------------------------------------------------

describe("#456/#588 canonical prompt contract budget", () => {
  test("installed prompts retain canonical #456/#588 sentences and <=6200 total words", () => {
    const installed = ["coordinator.md", "worker.md", "verifier.md", "monitor.md", "narrator.md"] as const;
    const canonicalBoardRead =
      "`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions; all-channel: only coordinator/narrator/monitor (incl. `narrator-N`/`monitor-N` shards); `verifier` is not all-channel; `\"*\"` all)";
    let totalWords = 0;
    for (const file of installed) {
      const raw = readRepoFile(join("agents", file));
      totalWords += raw.split(/\s+/).filter(Boolean).length;
      const text = normalize(raw);
      expect(text).toContain("Required parameters (plugin schemas; extra fields rejected):");
      if (file === "monitor.md") {
        expect(text).toContain(
          "`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions;",
        );
        expect(
          text,
          "monitor.md must state the all-channel roster coordinator/narrator/monitor and verifier exclusion (#790)",
        ).toContain("all-channel: coordinator/narrator/monitor; `verifier` excluded;");
        expect(text).toContain("`\"*\"` all");
        expect(text).toMatch(/sees all channels/i);
      } else {
        expect(text).toContain(canonicalBoardRead);
      }
    }
    for (const file of ["worker.md", "verifier.md", "monitor.md"] as const) {
      const text = normalize(readRepoFile(join("agents", file)));
      expect(text).toContain(
        "Your `runId` comes from the coordinator's brief/dispatch (`teamwork_run_create` return)",
      );
    }
    expect(totalWords).toBeLessThanOrEqual(6200);
  });
});
