import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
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
  claimControlRequest,
  clearControlHeartbeat,
  createRun,
  enqueueControlRequest,
  listPendingControlRequests,
  readLiveControlHeartbeat,
  waitForControlResponse,
  writeControlHeartbeat,
  writeControlResponse,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
