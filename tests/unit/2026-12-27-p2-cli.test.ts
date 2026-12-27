import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { main, opencodeConfigPath, type CliIO } from "../../src/cli/index.js";
import { storeRootPath } from "../../src/core/index.js";

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tw-p2-cli-${prefix}-`));
  temps.push(dir);
  return dir;
}

function captureIO(env: Record<string, string | undefined>): {
  io: CliIO;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      env,
    },
    out,
    err,
  };
}

function withAmbientEnv(
  ambient: { xdg?: string; home?: string },
  fn: () => Promise<void>,
): Promise<void> {
  const prevXdg = process.env["XDG_DATA_HOME"];
  const prevHome = process.env["HOME"];
  if (ambient.xdg !== undefined) process.env["XDG_DATA_HOME"] = ambient.xdg;
  if (ambient.home !== undefined) process.env["HOME"] = ambient.home;
  return fn().finally(() => {
    if (prevXdg === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = prevXdg;
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
  });
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("#918/#990 loadCore CliIO.env XDG_DATA_HOME/HOME isolation", () => {
  test("status ignores ambient process.env.XDG_DATA_HOME when io.env omits it or leaves it blank/whitespace, and default store/config follow injected HOME", async () => {
    const root = makeTemp("status-iso");
    const proj = join(root, "proj");
    const poisonXdg = join(root, "poison-xdg");
    const fakeHome = join(root, "home");
    const ambientHome = join(root, "ambient-home");
    const cfg = join(root, "cfg");
    mkdirSync(proj, { recursive: true });
    mkdirSync(poisonXdg, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(cfg, { recursive: true });

    await withAmbientEnv({ xdg: poisonXdg, home: ambientHome }, async () => {
      const createCap = captureIO({ XDG_DATA_HOME: poisonXdg, HOME: ambientHome });
      expect(await main(["run", "create", "poison-goal", "--project", proj], createCap.io)).toBe(0);
      const runIdLine = createCap.out.find((l) => l.startsWith("runId: "));
      expect(runIdLine).toBeDefined();
      const poisonRunId = runIdLine!.slice("runId: ".length).trim();

      for (const [label, env] of [
        ["omitted", { HOME: fakeHome }],
        ["empty", { HOME: fakeHome, XDG_DATA_HOME: "" }],
        ["whitespace", { HOME: fakeHome, XDG_DATA_HOME: "   " }],
      ] as const) {
        const statusCap = captureIO(env);
        const code = await main(["status", "--project", proj], statusCap.io);
        expect(code).toBe(0);
        const joined = statusCap.out.join("\n");
        expect(joined, `status with ${label} XDG_DATA_HOME must not leak poison runId`).not.toContain(
          poisonRunId,
        );
        expect(joined, `status with ${label} XDG_DATA_HOME must not leak poisonXdg`).not.toContain(
          poisonXdg,
        );
        expect(joined).toContain("no runs");
      }

      // Positive control (#990): fallback store/config resolve under injected HOME, not
      // ambient process.env.HOME or the host user's real home.
      const docCap = captureIO({ HOME: fakeHome, PATH: "", XDG_CONFIG_HOME: cfg });
      docCap.io.probeVersion = (cmd) =>
        cmd === "opencode"
          ? { status: "ok", version: "opencode v2.6.7" }
          : { status: "ok", version: "git version 2.45.0" };
      expect(await main(["doctor", "--project", proj], docCap.io)).toBe(0);
      const expectedStore = storeRootPath({
        xdgDataHome: join(fakeHome, ".local", "share"),
      });
      const storeLine = docCap.out.find((l) => l.startsWith("store: ")) ?? "";
      expect(storeLine).toContain(expectedStore);
      expect(storeLine).not.toContain(join(homedir(), ".local", "share"));
      expect(storeLine).not.toContain(join(ambientHome, ".local", "share"));

      expect(opencodeConfigPath({ HOME: fakeHome })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: "relative/cfg" })).toBe(
        join(fakeHome, ".config", "opencode", "opencode.json"),
      );
      expect(opencodeConfigPath({ HOME: fakeHome, XDG_CONFIG_HOME: cfg })).toBe(
        join(cfg, "opencode", "opencode.json"),
      );
    });
  });

  test("run create writes to injected HOME ~/.local/share default store instead of ambient process.env.XDG_DATA_HOME or host home when io.env omits/blanks XDG_DATA_HOME", async () => {
    const root = makeTemp("create-iso");
    const proj = join(root, "proj");
    const poisonXdg = join(root, "poison-xdg");
    const fakeHome = join(root, "home");
    const ambientHome = join(root, "ambient-home");
    const injectedXdg = join(root, "injected-xdg");
    mkdirSync(proj, { recursive: true });
    mkdirSync(poisonXdg, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(ambientHome, { recursive: true });
    mkdirSync(injectedXdg, { recursive: true });

    await withAmbientEnv({ xdg: poisonXdg, home: ambientHome }, async () => {
      const expectedDefaultStore = storeRootPath({
        xdgDataHome: join(fakeHome, ".local", "share"),
      });
      const hostDefaultStore = storeRootPath({
        xdgDataHome: join(homedir(), ".local", "share"),
      });
      const ambientDefaultStore = storeRootPath({
        xdgDataHome: join(ambientHome, ".local", "share"),
      });
      const createdDirs: string[] = [];

      try {
        for (const [label, env] of [
          ["omitted", { HOME: fakeHome }],
          ["empty", { HOME: fakeHome, XDG_DATA_HOME: "" }],
          ["whitespace", { HOME: fakeHome, XDG_DATA_HOME: " \t " }],
        ] as const) {
          const cap = captureIO(env);
          expect(await main(["run", "create", `goal-${label}`, "--project", proj], cap.io)).toBe(0);
          const pathLine = cap.out.find((l) => l.startsWith("path: "));
          expect(pathLine).toBeDefined();
          const createdPath = pathLine!.slice("path: ".length).trim();
          createdDirs.push(createdPath);
          expect(createdPath.startsWith(poisonXdg), `create (${label}) must not write to poisonXdg`).toBe(
            false,
          );
          expect(
            createdPath.startsWith(expectedDefaultStore),
            `create (${label}) must write under injected HOME default store`,
          ).toBe(true);
          expect(createdPath.startsWith(hostDefaultStore)).toBe(false);
          expect(createdPath.startsWith(ambientDefaultStore)).toBe(false);
          expect(existsSync(createdPath)).toBe(true);
        }

        // Positive control: explicit non-empty injected XDG_DATA_HOME is honored.
        const injectedCap = captureIO({ HOME: fakeHome, XDG_DATA_HOME: injectedXdg });
        expect(await main(["run", "create", "injected-goal", "--project", proj], injectedCap.io)).toBe(0);
        const injectedPath = injectedCap.out.find((l) => l.startsWith("path: "))!.slice("path: ".length).trim();
        expect(injectedPath.startsWith(storeRootPath({ xdgDataHome: injectedXdg }))).toBe(true);
      } finally {
        // All created paths are under the temp fakeHome; remove any stray real-host
        // default-store directories defensively if a pre-fix run wrote there.
        for (const dir of createdDirs) {
          if (dir.startsWith(hostDefaultStore) || dir.startsWith(ambientDefaultStore)) {
            rmSync(dir, { recursive: true, force: true });
          }
        }
      }
    });
  });

  test("relative XDG_DATA_HOME in injected io.env still fails closed", async () => {
    const root = makeTemp("rel-xdg");
    const proj = join(root, "proj");
    const poisonXdg = join(root, "poison-xdg");
    const fakeHome = join(root, "home");
    mkdirSync(proj, { recursive: true });
    mkdirSync(poisonXdg, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    await withAmbientEnv({ xdg: poisonXdg }, async () => {
      const cap = captureIO({ HOME: fakeHome, XDG_DATA_HOME: "relative/xdg" });
      const code = await main(["status", "--project", proj], cap.io);
      expect(code).not.toBe(0);
      expect(cap.err.join("\n").toLowerCase()).toContain("absolute");
    });
  });
});
