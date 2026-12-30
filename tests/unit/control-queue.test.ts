import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  addMember,
  bindMemberSession,
  claimControlRequest,
  clearControlHeartbeat,
  createRun,
  enqueueControlRequest,
  getMember,
  listPendingControlRequests,
  readBoard,
  readLiveControlHeartbeat,
  updateMember,
  waitForControlResponse,
  withdrawControlRequest,
  writeControlHeartbeat,
  writeControlResponse,
} from "../../src/core/index.ts";
import { main, type CliIO } from "../../src/cli/index.ts";
import plugin from "../../src/plugin/index.ts";
import type { PluginContext, ToolDefinition } from "../../src/plugin/index.ts";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-control-${label}-`));
  tempRoots.push(root);
  return root;
}

function makeRun(label: string): {
  root: string;
  xdg: string;
  project: string;
  runDir: string;
  options: { xdgDataHome: string };
} {
  const root = mkdtempSync(join(tmpdir(), `teamwork-control-${label}-`));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  const options = { xdgDataHome: xdg };
  const handle = createRun(project, { goal: `goal ${label}`, xdgDataHome: xdg });
  return { root, xdg, project, runDir: handle.runDir, options };
}

describe("control queue core primitives (#1344)", () => {
  test("round-trip enqueue → list → claim → response → wait", async () => {
    const fx = makeRun("roundtrip");
    const req = enqueueControlRequest(
      fx.runDir,
      {
        id: "req-12345678",
        op: "post",
        args: { runId: "run-a", from: "coordinator", text: "@alpha hi" },
        createdAt: 1000,
      },
      fx.options,
    );
    expect(req).toEqual({
      version: 1,
      id: "req-12345678",
      op: "post",
      args: { runId: "run-a", from: "coordinator", text: "@alpha hi" },
      createdAt: 1000,
    });
    expect(listPendingControlRequests(fx.runDir, fx.options)).toEqual([req]);
    expect(claimControlRequest(fx.runDir, req.id, fx.options)).toEqual(req);
    expect(listPendingControlRequests(fx.runDir, fx.options)).toEqual([]);
    expect(claimControlRequest(fx.runDir, req.id, fx.options)).toBeNull();

    const waiting = waitForControlResponse(fx.runDir, req.id, 2000, fx.options);
    setTimeout(() => {
      writeControlResponse(
        fx.runDir,
        {
          id: req.id,
          ok: true,
          exitCode: 0,
          output: "posted #1",
          completedAt: 2000,
        },
        fx.options,
      );
    }, 20);
    const resp = await waiting;
    expect(resp).toEqual({
      version: 1,
      id: req.id,
      ok: true,
      exitCode: 0,
      output: "posted #1",
      completedAt: 2000,
    });
  });

  test("waitForControlResponse returns null on timeout", async () => {
    const fx = makeRun("timeout");
    const started = Date.now();
    const resp = await waitForControlResponse(fx.runDir, "req-missing-1", 80, fx.options);
    expect(resp).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("withdrawControlRequest atomically withdraws pending only and fails after claim", () => {
    const fx = makeRun("withdraw");
    const req = enqueueControlRequest(fx.runDir, { id: "req-withdraw1", op: "post", args: {} }, fx.options);
    expect(withdrawControlRequest(fx.runDir, req.id, fx.options)).toBe(true);
    expect(listPendingControlRequests(fx.runDir, fx.options)).toEqual([]);
    expect(withdrawControlRequest(fx.runDir, req.id, fx.options)).toBe(false);

    const claimedReq = enqueueControlRequest(fx.runDir, { id: "req-withdraw2", op: "post", args: {} }, fx.options);
    expect(claimControlRequest(fx.runDir, claimedReq.id, fx.options)).not.toBeNull();
    expect(withdrawControlRequest(fx.runDir, claimedReq.id, fx.options)).toBe(false);
  });

  test("heartbeat round-trip, stale ignored, and token-scoped clear", () => {
    const fx = makeRun("heartbeat");
    writeControlHeartbeat(
      fx.runDir,
      { sessionId: "ses_live", token: "tok_a" },
      fx.options,
    );
    const live = readLiveControlHeartbeat(fx.runDir, fx.options);
    expect(live).not.toBeNull();
    expect(live?.pid).toBe(process.pid);
    expect(live?.sessionId).toBe("ses_live");
    expect(live?.token).toBe("tok_a");

    // Stale updatedAt is ignored.
    writeControlHeartbeat(
      fx.runDir,
      { sessionId: "ses_stale", token: "tok_a", updatedAt: Date.now() - 30_000 },
      fx.options,
    );
    expect(readLiveControlHeartbeat(fx.runDir, fx.options)).toBeNull();
    // Custom maxAgeMs override can still treat it as live.
    expect(
      readLiveControlHeartbeat(fx.runDir, { ...fx.options, maxAgeMs: 60_000 })?.sessionId,
    ).toBe("ses_stale");

    // Fresh heartbeat; wrong token does not clear, matching token clears.
    writeControlHeartbeat(fx.runDir, { sessionId: "ses_live", token: "tok_a" }, fx.options);
    clearControlHeartbeat(fx.runDir, "tok_other", fx.options);
    expect(readLiveControlHeartbeat(fx.runDir, fx.options)).not.toBeNull();
    clearControlHeartbeat(fx.runDir, "tok_a", fx.options);
    expect(readLiveControlHeartbeat(fx.runDir, fx.options)).toBeNull();

    // Malformed lock is ignored (not live) rather than crashing readers.
    const controlDir = join(fx.runDir, "control");
    mkdirSync(controlDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(controlDir, "plugin.lock"), "{ not json");
    expect(readLiveControlHeartbeat(fx.runDir, fx.options)).toBeNull();
  });

  test("rejects symlinks in control paths and files", () => {
    const fx = makeRun("symlink");
    const controlDir = join(fx.runDir, "control");
    const outside = join(fx.root, "outside");
    mkdirSync(controlDir, { recursive: true, mode: 0o700 });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(controlDir, "requests"));
    let thrown: unknown;
    try {
      enqueueControlRequest(fx.runDir, { id: "req-symlink1", op: "post", args: {} }, fx.options);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RunError);
    expect((thrown as RunError).code).toBe("symlink");

    const fx2 = makeRun("symlink-file");
    writeControlHeartbeat(fx2.runDir, { sessionId: "ses", token: "tok" }, fx2.options);
    const lockPath = join(fx2.runDir, "control", "plugin.lock");
    rmSync(lockPath, { force: true });
    writeFileSync(join(fx2.root, "target.json"), "{}");
    symlinkSync(join(fx2.root, "target.json"), lockPath);
    let lockThrown: unknown;
    try {
      readLiveControlHeartbeat(fx2.runDir, fx2.options);
    } catch (error) {
      lockThrown = error;
    }
    expect(lockThrown).toBeInstanceOf(RunError);
    expect((lockThrown as RunError).code).toBe("symlink");

    const fx3 = makeRun("symlink-request");
    enqueueControlRequest(fx3.runDir, { id: "req-symlink2", op: "post", args: {} }, fx3.options);
    const requestPath = join(fx3.runDir, "control", "requests", "req-symlink2.json");
    rmSync(requestPath, { force: true });
    writeFileSync(join(fx3.root, "req.json"), "{}");
    symlinkSync(join(fx3.root, "req.json"), requestPath);
    let requestThrown: unknown;
    try {
      listPendingControlRequests(fx3.runDir, fx3.options);
    } catch (error) {
      requestThrown = error;
    }
    expect(requestThrown).toBeInstanceOf(RunError);
    expect((requestThrown as RunError).code).toBe("symlink");
  });

  test("atomic writes clean up temp files and enforce owner-only modes", () => {
    const fx = makeRun("atomic");
    const req = enqueueControlRequest(fx.runDir, { id: "req-atomic01", op: "wake", args: {} }, fx.options);
    writeControlResponse(
      fx.runDir,
      { id: req.id, ok: true, exitCode: 0, output: "ok" },
      fx.options,
    );
    const requestsDir = join(fx.runDir, "control", "requests");
    const responsesDir = join(fx.runDir, "control", "responses");
    expect(readdirSync(requestsDir)).toEqual(["req-atomic01.json"]);
    expect(readdirSync(responsesDir)).toEqual(["req-atomic01.json"]);
    expect(lstatSync(join(fx.runDir, "control")).mode & 0o777).toBe(0o700);
    expect(lstatSync(requestsDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(requestsDir, "req-atomic01.json")).mode & 0o777).toBe(0o600);
    expect(
      lstatSync(join(responsesDir, "req-atomic01.json")).mode & 0o777,
    ).toBe(0o600);
  });

  test("rejects invalid request ids and oversized payloads", () => {
    const fx = makeRun("validation");
    expect(() =>
      enqueueControlRequest(fx.runDir, { id: "bad id", op: "post", args: {} }, fx.options),
    ).toThrow(RunError);
    const huge = { text: "x".repeat(70_000) };
    let thrown: unknown;
    try {
      enqueueControlRequest(fx.runDir, { id: "req-huge0001", op: "post", args: huge }, fx.options);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RunError);
    expect((thrown as RunError).code).toBe("invalid_input");
  });
});


function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

function makeLiveFixture(label: string): {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  runId: string;
  runDir: string;
  options: { xdgDataHome: string };
  env: Record<string, string | undefined>;
} {
  const root = makeTemp(label);
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const options = { xdgDataHome: xdg };
  const handle = createRun(project, { goal: `goal ${label}`, xdgDataHome: xdg });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  return { root, xdg, cfg, project, runId: handle.runId, runDir: handle.runDir, options, env };
}

function setupLivePlugin(project: string): {
  tools: ToolDefinition[];
  prompts: Array<Record<string, unknown>>;
  created: string[];
  cleanup: () => string[];
} {
  const tools: ToolDefinition[] = [];
  const prompts: Array<Record<string, unknown>> = [];
  const created: string[] = [];
  let sequence = 0;
  const session = {
    create: async () => {
      sequence += 1;
      const id = `ses_live_${sequence}`;
      created.push(id);
      return { id };
    },
    prompt: async (arg?: unknown) => {
      prompts.push((arg ?? {}) as Record<string, unknown>);
      return { id: "msg_live" };
    },
    get: async (arg?: unknown) => ({
      id: String((arg as Record<string, unknown> | undefined)?.["sessionID"] ?? ""),
      agent: "worker",
      model: { id: "m", providerID: "p" },
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
      time: { idle: 1 },
    }),
    context: async () => [],
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
    switchModel: async () => ({}),
  };
  const model = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx: PluginContext = {
    location: { directory: project },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => undefined,
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      hook: () => ({ dispose: () => undefined }),
    },
    permission: { hook: () => ({ dispose: () => undefined }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, prompts, created, cleanup };
}

async function waitForHeartbeat(runDir: string, options: { xdgDataHome: string }): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (readLiveControlHeartbeat(runDir, options) !== null) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("plugin heartbeat did not appear");
}

describe("control queue live plugin dispatch and CLI fallback (#1344 part 2)", () => {
  test("live plugin handles CLI post, add, wake, kill, and workflow with exit 0", async () => {
    const fx = makeLiveFixture("live");
    addMember(fx.runDir, { name: "delta", role: "worker" }, fx.options);
    addMember(fx.runDir, { name: "alpha", role: "worker" }, fx.options);
    addMember(fx.runDir, { name: "gamma", role: "worker" }, fx.options);
    bindMemberSession(fx.runDir, "gamma", "ses_gamma", "worker", { ...fx.options, role: "worker" });
    updateMember(fx.runDir, "gamma", { state: "stopped" }, fx.options);

    const savedData = process.env["XDG_DATA_HOME"];
    const savedConfig = process.env["XDG_CONFIG_HOME"];
    process.env["XDG_DATA_HOME"] = fx.xdg;
    process.env["XDG_CONFIG_HOME"] = fx.cfg;
    let cleanup: (() => string[]) | undefined;
    try {
      const live = setupLivePlugin(fx.project);
      cleanup = live.cleanup;
      // Pollers now start lazily on a tool touching the run (restoring the
      // session's presence) instead of eagerly at setup for every run.
      const boardRead = live.tools.find((tool) => tool.name === "board_read");
      if (boardRead === undefined) throw new Error("missing board_read tool");
      await boardRead.execute({ runId: fx.runId, member: "coordinator" }, { agent: "coordinator", sessionID: "ses_live_coord" });
      await waitForHeartbeat(fx.runDir, fx.options);

      // post
      const post = captureIO({ env: fx.env, projectDir: fx.project });
      expect(await main(["post", fx.runId, "coordinator", "hello live", "--project", fx.project], post.io)).toBe(0);
      expect(post.out.join("\n")).toContain("hello live");
      expect(readBoard(fx.runDir, 0, fx.options).at(-1)?.text).toBe("hello live");

      // add (creates a bound host session + posts brief)
      const add = captureIO({ env: fx.env, projectDir: fx.project });
      expect(
        await main(["add", fx.runId, "beta", "--brief", "work beta", "--project", fx.project], add.io),
      ).toBe(0);
      const beta = getMember(fx.runDir, "beta", fx.options);
      expect(beta.sessionID).not.toBeNull();
      expect(readBoard(fx.runDir, 0, fx.options).some((m) => m.text === "@beta work beta")).toBe(true);

      // wake waiting/unbound alpha -> board_post doorbell
      const wakeAlpha = captureIO({ env: fx.env, projectDir: fx.project });
      expect(await main(["wake", fx.runId, "alpha", "--project", fx.project], wakeAlpha.io)).toBe(0);
      expect(readBoard(fx.runDir, 0, fx.options).some((m) => m.text === "@alpha wake")).toBe(true);

      // wake stopped/bound gamma -> swarm_prompt path, state becomes working
      const wakeGamma = captureIO({ env: fx.env, projectDir: fx.project });
      expect(
        await main(["wake", fx.runId, "gamma", "--text", "resume", "--project", fx.project], wakeGamma.io),
      ).toBe(0);
      expect(getMember(fx.runDir, "gamma", fx.options).state).toBe("working");

      // kill delta
      const kill = captureIO({ env: fx.env, projectDir: fx.project });
      expect(await main(["kill", fx.runId, "delta", "--project", fx.project], kill.io)).toBe(0);
      expect(getMember(fx.runDir, "delta", fx.options).state).toBe("killed");
      expect(readBoard(fx.runDir, 0, fx.options).some((m) => m.text.includes("[killed] delta"))).toBe(true);

      // workflow
      const workflow = captureIO({ env: fx.env, projectDir: fx.project });
      const script = JSON.stringify({ steps: [{ log: "hi" }], result: "ok" });
      expect(
        await main(
          ["workflow", fx.runId, "--script", script, "--description", "live workflow", "--project", fx.project],
          workflow.io,
        ),
      ).toBe(0);
      const workflowPayload = JSON.parse(workflow.out.join("\n")) as Record<string, unknown>;
      expect(typeof workflowPayload["workflowId"]).toBe("string");
    } finally {
      cleanup?.();
      expect(readLiveControlHeartbeat(fx.runDir, fx.options)).toBeNull();
      if (savedData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = savedData;
      if (savedConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = savedConfig;
    }
  });

  async function withLivePlugin(
    label: string,
    body: (fx: ReturnType<typeof makeLiveFixture>, live: ReturnType<typeof setupLivePlugin>) => Promise<void>,
  ): Promise<string[]> {
    const fx = makeLiveFixture(label);
    const saved = { data: process.env["XDG_DATA_HOME"], config: process.env["XDG_CONFIG_HOME"], warn: console.warn };
    const warnings: string[] = [];
    process.env["XDG_DATA_HOME"] = fx.xdg;
    process.env["XDG_CONFIG_HOME"] = fx.cfg;
    console.warn = (...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    };
    let cleanup: (() => string[]) | undefined;
    try {
      const live = setupLivePlugin(fx.project);
      cleanup = live.cleanup;
      await body(fx, live);
      return warnings;
    } finally {
      cleanup?.();
      console.warn = saved.warn;
      if (saved.data === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = saved.data;
      if (saved.config === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = saved.config;
    }
  }

  async function startPoller(
    fx: ReturnType<typeof makeLiveFixture>,
    live: ReturnType<typeof setupLivePlugin>,
  ): Promise<void> {
    const boardRead = live.tools.find((tool) => tool.name === "board_read");
    if (boardRead === undefined) throw new Error("missing board_read tool");
    await boardRead.execute({ runId: fx.runId, member: "coordinator" }, { agent: "coordinator", sessionID: "ses_live_coord" });
  }

  test("#1436: one unusable request is answered and removed, and the ones behind it still run", async () => {
    const warnings = await withLivePlugin("bad-request", async (fx, live) => {
      await startPoller(fx, live);
      await waitForHeartbeat(fx.runDir, fx.options);
      const requests = join(fx.runDir, "control", "requests");
      mkdirSync(requests, { recursive: true, mode: 0o700 });
      writeFileSync(join(requests, "req-0000broken.json"), "{not json", { mode: 0o600 });
      const post = captureIO({ env: fx.env, projectDir: fx.project });
      expect(await main(["post", fx.runId, "coordinator", "still served", "--project", fx.project], post.io)).toBe(0);
      expect(post.out.join("\n")).toContain("still served");
      const answer = await waitForControlResponse(fx.runDir, "req-0000broken", 2_000, fx.options);
      expect(answer?.ok).toBe(false);
      expect(answer?.error).toContain("could not be used");
      expect(existsSync(join(requests, "req-0000broken.json"))).toBe(false);
    });
    expect(warnings.filter((line) => line.includes("req-0000broken")).length).toBe(1);
  });

  test("#1436: a heartbeat that cannot be written is reported once and not retried on every tick", async () => {
    const warnings = await withLivePlugin("bad-heartbeat", async (fx, live) => {
      mkdirSync(join(fx.runDir, "control", "plugin.lock"), { recursive: true, mode: 0o700 });
      await startPoller(fx, live);
      await new Promise((resolve) => setTimeout(resolve, 800));
      rmSync(join(fx.runDir, "control", "plugin.lock"), { recursive: true });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(existsSync(join(fx.runDir, "control", "plugin.lock"))).toBe(false);
    });
    expect(warnings.filter((line) => line.includes("cannot write the plugin heartbeat")).length).toBe(1);
  });

  test("#1436: a relative --script-path is found from the shell's folder, not the project's", async () => {
    await withLivePlugin("script-path", async (fx, live) => {
      await startPoller(fx, live);
      await waitForHeartbeat(fx.runDir, fx.options);
      const shellDir = makeTemp("script-shell");
      writeFileSync(join(shellDir, "flow.json"), JSON.stringify({ steps: [{ log: "hi" }], result: "from the shell folder" }));
      const io = captureIO({ env: fx.env, projectDir: shellDir });
      const code = await main(["workflow", fx.runId, "--script-path", "flow.json", "--project", fx.project], io.io);
      expect(`${code} ${io.out.join("\n")}${io.err.join("\n")}`).toContain("from the shell folder");
    });
  });

  test("#1436: an answer too long for the queue is shortened instead of dropped", async () => {
    const fx = makeLiveFixture("long-answer");
    const output = "\u{1F600}\n\"quoted\"".repeat(20_000);
    writeControlResponse(fx.runDir, { id: "req-longanswer", ok: true, exitCode: 0, output }, fx.options);
    const answer = await waitForControlResponse(fx.runDir, "req-longanswer", 0, fx.options);
    expect(answer?.ok).toBe(true);
    expect(answer?.output).toContain(`the full text is ${Buffer.byteLength(output)} bytes`);
    expect(answer!.output.length).toBeGreaterThan(20_000);
    expect(output.startsWith(answer!.output.split("\n[shortened")[0]!)).toBe(true);
    writeControlResponse(
      fx.runDir,
      { id: "req-longerror", ok: false, exitCode: 1, output: "x".repeat(90_000), error: "y".repeat(90_000) },
      fx.options,
    );
    const failed = await waitForControlResponse(fx.runDir, "req-longerror", 0, fx.options);
    expect(failed?.error).toContain("[shortened");
    expect(failed?.output).toContain("[shortened");
  });

  test("without a live plugin: kill/add keep exit-4 cooperative contracts and workflow exits 1", async () => {
    const fx = makeLiveFixture("fallback");
    addMember(fx.runDir, { name: "alpha", role: "worker" }, fx.options);

    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    expect(await main(["kill", fx.runId, "alpha", "--project", fx.project], kill.io)).toBe(4);
    expect(kill.out[0]).toContain("flagged alpha killed");
    expect(getMember(fx.runDir, "alpha", fx.options).state).toBe("killed");

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(["add", fx.runId, "beta", "--brief", "b", "--project", fx.project], add.io),
    ).toBe(4);
    expect(add.out[0]).toContain("added-unbound beta");
    expect(getMember(fx.runDir, "beta", fx.options).sessionID).toBeNull();
    expect(add.out[0]).toContain("no live plugin session; fell back to cooperative mode");

    const workflow = captureIO({ env: fx.env, projectDir: fx.project });
    const workflowCode = await main(
      [
        "workflow",
        fx.runId,
        "--script",
        JSON.stringify({ steps: [{ log: "x" }], result: "x" }),
        "--project",
        fx.project,
      ],
      workflow.io,
    );
    expect(workflowCode).toBe(1);
    expect(workflow.err[0]).toBe(
      `ERROR: workflow requires a live plugin session (no active plugin heartbeat in ${join(fx.runDir, "control", "plugin.lock")})`,
    );
  });

  test("control timeout withdraws a queued request before cooperative fallback (no duplicate)", async () => {
    const fx = makeLiveFixture("timeout-queued");
    writeControlHeartbeat(fx.runDir, { sessionId: "ses_live", token: "tok_timeout" }, fx.options);
    const cap = captureIO({ env: fx.env, projectDir: fx.project, controlWaitMs: 25 });
    expect(await main(["post", fx.runId, "coordinator", "queued fallback", "--project", fx.project], cap.io)).toBe(0);
    expect(cap.err.join("\n")).toContain("no live plugin session; fell back to cooperative mode");
    expect(readBoard(fx.runDir, 0, fx.options).map((message) => message.text)).toEqual(["queued fallback"]);
    expect(listPendingControlRequests(fx.runDir, fx.options)).toEqual([]);
  });

  test("control timeout with an already-claimed request reports outcome unknown and never duplicates", async () => {
    const fx = makeLiveFixture("timeout-claimed");
    writeControlHeartbeat(fx.runDir, { sessionId: "ses_live", token: "tok_claimed" }, fx.options);
    let claimedId: string | undefined;
    const watcher = setInterval(() => {
      if (claimedId !== undefined) return;
      const pending = listPendingControlRequests(fx.runDir, fx.options);
      const first = pending[0];
      if (first === undefined) return;
      const claimed = claimControlRequest(fx.runDir, first.id, fx.options);
      if (claimed !== null) claimedId = claimed.id;
    }, 5);
    try {
      const cap = captureIO({ env: fx.env, projectDir: fx.project, controlWaitMs: 40 });
      const code = await main(["post", fx.runId, "coordinator", "owned by plugin", "--project", fx.project], cap.io);
      expect(code).toBe(1);
      expect(cap.err.join("\n")).toContain("already claimed by the live plugin");
      expect(cap.err.join("\n")).toContain("outcome unknown");
      expect(cap.err.join("\n")).not.toContain("fell back to cooperative mode");
      expect(readBoard(fx.runDir, 0, fx.options)).toEqual([]);
      expect(claimedId).toBeDefined();
      // The slow plugin handler completing later writes its response; the
      // CLI must not have posted a duplicate while it was in flight.
      writeControlResponse(
        fx.runDir,
        { id: claimedId as string, ok: true, exitCode: 0, output: "late plugin response", completedAt: Date.now() },
        fx.options,
      );
      expect(readBoard(fx.runDir, 0, fx.options)).toEqual([]);
    } finally {
      clearInterval(watcher);
    }
  });

  test("control timeout with a claimed request and missing response reports unknown, no fallback", async () => {
    const fx = makeLiveFixture("timeout-missing-response");
    addMember(fx.runDir, { name: "alpha", role: "worker" }, fx.options);
    writeControlHeartbeat(fx.runDir, { sessionId: "ses_live", token: "tok_missing" }, fx.options);
    const watcher = setInterval(() => {
      for (const req of listPendingControlRequests(fx.runDir, fx.options)) {
        claimControlRequest(fx.runDir, req.id, fx.options);
      }
    }, 5);
    try {
      const cap = captureIO({ env: fx.env, projectDir: fx.project, controlWaitMs: 40 });
      const code = await main(["kill", fx.runId, "alpha", "--project", fx.project], cap.io);
      expect(code).toBe(1);
      expect(cap.err.join("\n")).toContain("already claimed by the live plugin");
      expect(cap.err.join("\n")).toContain("outcome unknown");
      expect(getMember(fx.runDir, "alpha", fx.options).state).not.toBe("killed");
    } finally {
      clearInterval(watcher);
    }
  });

  test("workflow timeout withdraws queued request; claimed workflow reports outcome unknown", async () => {
    const fx = makeLiveFixture("timeout-workflow");
    addMember(fx.runDir, { name: "alpha", role: "worker" }, fx.options);
    writeControlHeartbeat(fx.runDir, { sessionId: "ses_live", token: "tok_workflow" }, fx.options);
    const script = JSON.stringify({ steps: [{ log: "hi" }], result: "ok" });
    const queued = captureIO({ env: fx.env, projectDir: fx.project });
    const queuedCode = await main(
      ["workflow", fx.runId, "--script", script, "--timeout", "25", "--project", fx.project],
      queued.io,
    );
    expect(queuedCode).toBe(1);
    expect(queued.err.join("\n")).toContain("workflow request timed out after 25ms");
    expect(listPendingControlRequests(fx.runDir, fx.options)).toEqual([]);

    const watcher = setInterval(() => {
      for (const req of listPendingControlRequests(fx.runDir, fx.options)) {
        claimControlRequest(fx.runDir, req.id, fx.options);
      }
    }, 5);
    try {
      const claimed = captureIO({ env: fx.env, projectDir: fx.project });
      const claimedCode = await main(
        ["workflow", fx.runId, "--script", script, "--timeout", "40", "--project", fx.project],
        claimed.io,
      );
      expect(claimedCode).toBe(1);
      expect(claimed.err.join("\n")).toContain("workflow control request");
      expect(claimed.err.join("\n")).toContain("outcome unknown");
    } finally {
      clearInterval(watcher);
    }
  });
});
