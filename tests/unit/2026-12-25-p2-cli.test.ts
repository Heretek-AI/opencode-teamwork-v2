import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliIO } from "../../src/cli/index.ts";
import { addMember, createRun, getMember } from "../../src/core/index.ts";

// Issue #702 (P2, Team 06 — CLI): `kill` must refuse the trusted coordinator
// record like `wake` and plugin `swarm_kill` do (runtime ERROR exit 1, no
// registry mutation). Pre-fix it resolved the coordinator record via
// normalized getMember, flagged it killed (exit 4), and `monitor` then
// dropped it from watchers and masked the stall as `stall: none` exit 0.

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p2-cli-702-${label}-`));
  tempRoots.push(root);
  return root;
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

interface RealRunFixture {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  env: Record<string, string | undefined>;
  handle: ReturnType<typeof createRun>;
}

function makeRealRun(label: string): RealRunFixture {
  const root = makeTemp(label);
  const project = join(root, "proj");
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  const handle = createRun(project, { goal: `goal ${label}`, xdgDataHome: xdg });
  return { root, xdg, cfg, project, env, handle };
}

function membersPath(fx: RealRunFixture): string {
  return join(fx.handle.runDir, "members.json");
}

function expectCoordinatorUnchanged(fx: RealRunFixture, beforeRaw: string): void {
  expect(readFileSync(membersPath(fx), "utf8")).toBe(beforeRaw);
  const coordinator = getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg });
  expect(coordinator.state).toBe("waiting");
  expect(coordinator.killedAt).toBeUndefined();
}

async function expectCoordinatorKillRefused(
  fx: RealRunFixture,
  memberArg: string,
  extraArgs: string[] = [],
): Promise<void> {
  const beforeRaw = readFileSync(membersPath(fx), "utf8");
  const cap = captureIO({ env: fx.env, projectDir: fx.project });
  const code = await main(["kill", fx.handle.runId, memberArg, ...extraArgs], cap.io);
  const label = `kill ${JSON.stringify(memberArg)}${extraArgs.length > 0 ? ` ${extraArgs.join(" ")}` : ""}`;
  expect(
    code,
    `${label} must be refused (exit 1): out=${JSON.stringify(cap.out)} err=${JSON.stringify(cap.err)}`,
  ).toBe(1);
  expect(cap.out, `${label} must print no "flagged"/success stdout`).toEqual([]);
  expect(cap.err.length, `${label} must report an ERROR on stderr`).toBeGreaterThan(0);
  expect(cap.err[0], `${label} stderr must start with ERROR:`).toStartWith("ERROR:");
  const err = cap.err.join("\n").toLowerCase();
  expect(err, `${label} stderr must mention coordinator`).toContain("coordinator");
  expect(err, `${label} stderr must mention refusal`).toMatch(
    /cannot|refus|denied|forbidden|not allowed|not be killed/,
  );
  expectCoordinatorUnchanged(fx, beforeRaw);
}

describe("#702 CLI kill refuses the trusted coordinator record", () => {
  test("kill coordinator exits 1 ERROR, prints no flagged stdout, and leaves members.json bytes unchanged; --force refused too", async () => {
    const fx = makeRealRun("coord");
    await expectCoordinatorKillRefused(fx, "coordinator");
    await expectCoordinatorKillRefused(fx, "coordinator", ["--force"]);
  });

  test("normalized coordinator aliases (Coordinator, @coordinator, ' coordinator ') resolve to coordinator and are refused with no mutation", async () => {
    for (const alias of ["Coordinator", "@coordinator", " coordinator "] as const) {
      const fx = makeRealRun("alias");
      // Root cause: core's normalized lookup resolves the alias to the
      // trusted coordinator record, so the guard must key off the resolved
      // record/identity rather than only the exact argv spelling.
      const resolved = getMember(fx.handle.runDir, alias, { xdgDataHome: fx.xdg });
      expect(resolved.name, `getMember(${JSON.stringify(alias)}) must resolve coordinator`).toBe(
        "coordinator",
      );
      await expectCoordinatorKillRefused(fx, alias);
    }
  });

  test("after a refused coordinator kill, monitor still reports the real stall (exit 3, stall: idle waitingOn=coordinator), not stall: none", async () => {
    const fx = makeRealRun("stall");
    const beforeRaw = readFileSync(membersPath(fx), "utf8");
    const kill = captureIO({ env: fx.env, projectDir: fx.project });
    const killCode = await main(["kill", fx.handle.runId, "coordinator"], kill.io);

    const monitor = captureIO({ env: fx.env, projectDir: fx.project });
    const monitorCode = await main(["monitor", fx.handle.runId], monitor.io);
    expect(
      monitorCode,
      `monitor must report a stall (exit 3) after refused kill; out=${JSON.stringify(monitor.out)}`,
    ).toBe(3);
    expect(
      monitor.out.some((line) => line.includes("stall: idle waitingOn=coordinator")),
      `monitor stdout must include stall: idle waitingOn=coordinator; got ${JSON.stringify(monitor.out)}`,
    ).toBe(true);
    expect(monitor.out).not.toContain("stall: none");

    expect(
      killCode,
      `kill coordinator must be refused (exit 1): out=${JSON.stringify(kill.out)} err=${JSON.stringify(kill.err)}`,
    ).toBe(1);
    expectCoordinatorUnchanged(fx, beforeRaw);
  });

  test("positive control: a regular registered non-coordinator member can still be killed (exit 4, state killed) without touching coordinator", async () => {
    const fx = makeRealRun("regular");
    addMember(fx.handle.runDir, { name: "alice", role: "worker" }, { xdgDataHome: fx.xdg });
    const cap = captureIO({ env: fx.env, projectDir: fx.project });
    const code = await main(["kill", fx.handle.runId, "alice"], cap.io);
    expect(
      code,
      `kill alice must still flag the regular member (exit 4): out=${JSON.stringify(cap.out)} err=${JSON.stringify(cap.err)}`,
    ).toBe(4);
    expect(cap.out).toHaveLength(1);
    expect(cap.out[0]).toContain("flagged alice killed");
    expect(cap.err).toEqual([]);

    const alice = getMember(fx.handle.runDir, "alice", { xdgDataHome: fx.xdg });
    expect(alice.state).toBe("killed");
    expect(typeof alice.killedAt).toBe("string");
    const coordinator = getMember(fx.handle.runDir, "coordinator", { xdgDataHome: fx.xdg });
    expect(coordinator.state).toBe("waiting");
    expect(coordinator.killedAt).toBeUndefined();
  });
});
