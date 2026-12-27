import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Cross-cluster seam pins for remediation cycle 2026-12-27-r2 Wave P3.
// #1048 spans core, CLI and plugin relative-HOME fallbacks: every surface
// must fail closed instead of resolving paths/reading configs against cwd.

const REPO_ROOT = join(import.meta.dir, "..", "..");
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRelativeHomeProject(): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "tw-r2-p3-seams-home-"));
  tempRoots.push(root);
  const project = join(root, "proj");
  mkdirSync(join(project, "relative-home", ".config", "opencode"), { recursive: true });
  mkdirSync(join(project, "relative-home", ".local", "share"), { recursive: true });
  writeFileSync(
    join(project, "relative-home", ".config", "opencode", "opencode.json"),
    JSON.stringify({ experimental: { todo: true, subagent_depth: 9 } }),
  );
  return { root, project };
}

function relativeHomeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "XDG_DATA_HOME" && key !== "XDG_CONFIG_HOME") env[key] = value;
  }
  env["HOME"] = "relative-home";
  env["REPO_ROOT"] = REPO_ROOT;
  return env;
}

describe("#1048 relative ambient HOME fails closed across core, CLI and plugin", () => {
  test("core/CLI/plugin surfaces reject relative HOME instead of resolving against cwd", () => {
    const { project } = makeRelativeHomeProject();
    const script = `
const repo = process.env.REPO_ROOT;
const core = await import(repo + "/src/core/index.ts");
let coreError = "";
try { core.storeRootPath(); } catch (error) { coreError = String(error?.message ?? error); }
const cli = await import(repo + "/src/cli/index.ts");
let cliError = "";
try { cli.opencodeConfigPath({}); } catch (error) { cliError = String(error?.message ?? error); }
const plugin = (await import(repo + "/src/plugin/index.ts")).default;
const tools = new Map();
plugin.setup({
  location: { directory: process.argv[1] },
  log: { info() {}, warn() {}, error() {} },
  tool: { transform(fn) { fn({ namespace() {}, add(def) { tools.set(def.name, def); return true; } }); return { dispose() {} }; }, hook() { return { dispose() {} }; } },
  permission: { hook() { return { dispose() {} }; } },
});
let workflowText = "";
try {
  const result = await tools.get("workflow_run").execute(
    { description: "home seam", script: JSON.stringify({ steps: [{ return: { ok: true } }] }) },
    { agent: "coordinator", sessionID: "ses_home_seam" },
  );
  workflowText = result.content[0].text;
} catch (error) {
  workflowText = "THROW:" + String(error?.message ?? error);
}
console.log("SEAM " + JSON.stringify({ coreError, cliError, workflowText }));
`;
    const run = spawnSync(process.execPath, ["-e", script, project], {
      cwd: project,
      env: relativeHomeEnv(),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("SEAM ")) ?? "";
    expect(line).not.toBe("");
    const payload = JSON.parse(line.slice("SEAM ".length)) as Record<string, string>;
    expect(payload["coreError"]).toContain("HOME must be an absolute path");
    expect(payload["cliError"]).toContain("HOME must be an absolute path");
    expect(payload["workflowText"]).toStartWith("ERROR:");
    expect(payload["workflowText"]).toContain("HOME must be an absolute path");
    expect(payload["workflowText"]).not.toContain("supervisor-secret");
  });

  test("doctor stays exit 0, does not read cwd-relative config, and run create fails closed", () => {
    const { project } = makeRelativeHomeProject();
    const cliPath = join(REPO_ROOT, "src", "cli", "index.ts");
    const doctor = spawnSync(
      process.execPath,
      [cliPath, "doctor", "--project", project],
      { cwd: project, env: relativeHomeEnv(), encoding: "utf8", timeout: 30_000 },
    );
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain("config: (unresolved) (not found)");
    expect(doctor.stdout).not.toContain("experimental.subagent_depth: 9");
    expect(doctor.stdout).toContain("HOME must be an absolute path");
    const create = spawnSync(
      process.execPath,
      [cliPath, "run", "create", "--project", project, "goal"],
      { cwd: project, env: relativeHomeEnv(), encoding: "utf8", timeout: 30_000 },
    );
    expect(create.status).not.toBe(0);
    expect(create.stderr + create.stdout).toContain("absolute path");
    expect(create.stderr + create.stdout).toContain("relative-home");
  });
});
