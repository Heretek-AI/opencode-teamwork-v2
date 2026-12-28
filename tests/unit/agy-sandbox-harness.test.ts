import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

/**
 * agy-sandbox shell harness suite:
 * - dump.sh: atomic publication, temp/meta symlink resistance, unique
 *   same-second names, failure cleanup, owner-only modes, workspace staging
 *   and exclusions, --skip-workspace/--include-caches, checksum sidecar,
 *   team-id path validation, concurrent metadata isolation.
 * - run.sh interactive dump includes custom --workspace.
 * - trace-agy.sh: gateway-model allowlist lock, team-id validation,
 *   --state-dir registration, TRACE_* evidence env scrubbing.
 * - subagent frontmatter: teamwork_swarm_channel allowed with deny-all prefix.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const RUN_SH = join(SANDBOX_DIR, "run.sh");
const HARNESS = resolve(REPO_ROOT, ".audit-traces", "bin", "trace-agy.sh");
const LOCKED_MODEL = "gemini-helium-medium";
const SUBAGENT_FILES = ["worker", "narrator", "monitor", "verifier"] as const;

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-agy-sandbox-harness-${label}-`));
  tempRoots.push(root);
  return root;
}

function tarMembers(archive: string): string[] {
  const res = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function metaOutputBasename(archive: string): string {
  const res = spawnSync("tar", ["-xOzf", archive, "interactive-dump.meta.json"], {
    encoding: "utf8",
  });
  expect(res.status, res.stderr).toBe(0);
  const meta = JSON.parse(res.stdout) as { output?: string };
  const parts = String(meta.output ?? "").split("/");
  return parts[parts.length - 1] ?? "";
}

function runBashScript(
  root: string,
  name: string,
  script: string,
  args: string[],
  timeout = 30_000,
): { status: number | null; stdout: string; stderr: string } {
  const scriptPath = join(root, name);
  writeFileSync(scriptPath, script, { mode: 0o700 });
  const result = spawnSync("bash", [scriptPath, ...args], { encoding: "utf8", timeout });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runDumpWithUmask(
  args: string[],
  umask: string,
): { status: number | null; stdout: string; stderr: string } {
  const previousUmask = process.umask(Number.parseInt(umask, 8));
  try {
    const result = spawnSync("bash", [DUMP_SH, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 20_000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    process.umask(previousUmask);
  }
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

interface TraceFixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface TraceRunOptions {
  env?: Record<string, string | undefined>;
  agyArgs?: string[];
  harnessOptions?: string[];
}

interface TraceRunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  newBundles: string[];
}

interface GatewayBlock {
  model: string | null;
  url_set: boolean;
  wire_protocol: string | null;
}

interface ModelLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

interface CommandJson {
  agy_argv: string[];
  exit_code: number | string;
  gateway: GatewayBlock;
  model_lock: ModelLock;
}

interface TraceBundleOutcome extends TraceRunOutcome {
  bundle: string;
  command: CommandJson;
  stdoutLog: string;
}

function stubAgy(body: string, version = "1.6.4"): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    `  printf '${version}\\n'`,
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    body,
    "exit 0",
    "",
  ].join("\n");
}

function createTraceFixture(stubBody: string, version = "1.6.4"): TraceFixture {
  const root = makeTemp("trace");
  const auditedRoot = join(root, "audited");
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: auditedRoot, encoding: "utf8" });
  if (init.status !== 0) {
    throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
  }
  const harness = join(scriptDir, "trace-agy.sh");
  copyFileSync(HARNESS, harness);
  chmodSync(harness, 0o755);
  const stubPath = join(binDir, "agy");
  writeFileSync(stubPath, stubAgy(stubBody, version));
  chmodSync(stubPath, 0o755);
  const markerPath = join(root, "agy-invoked.marker");
  return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
}

function bundlesFor(fixture: TraceFixture, teamId: string): string[] {
  const teamDir = join(fixture.auditedRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

function runTrace(
  fixture: TraceFixture,
  teamId: string,
  options: TraceRunOptions = {},
): TraceRunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    TRACE_PROC_POLL_SECS: "0.01",
    STUB_INVOKED_MARKER: fixture.markerPath,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  delete env.AGY_LLM_GATEWAY_URL;
  delete env.AGY_LLM_GATEWAY_WIRE_PROTOCOL;
  delete env.TRACE_OUTPUT_FORMAT;
  delete env.TRACE_ATTRIBUTED_IDS_CSV;
  delete env.TRACE_GATEWAY_MODEL;
  delete env.TRACE_GATEWAY_WIRE_PROTOCOL;
  delete env.TRACE_GATEWAY_URL_SET;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const before = new Set(bundlesFor(fixture, teamId));
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      teamId,
      "--workspace",
      fixture.workspace,
      "--timeout",
      "20",
      ...(options.harnessOptions ?? []),
      "--",
      ...(options.agyArgs ?? ["--model", "wrong-model", "--print=hi"]),
    ],
    { encoding: "utf8", env, timeout: 30_000 },
  );
  const after = bundlesFor(fixture, teamId).filter((path) => !before.has(path));
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    spawned: existsSync(fixture.markerPath),
    newBundles: after,
  };
}

function runTraceWithBundle(
  fixture: TraceFixture,
  teamId: string,
  options: TraceRunOptions = {},
): TraceBundleOutcome {
  const res = runTrace(fixture, teamId, options);
  if (res.newBundles.length !== 1) {
    throw new Error(
      `expected one bundle, got ${res.newBundles.length} (status=${String(res.status)} stderr=${res.stderr})`,
    );
  }
  const bundle = res.newBundles[0]!;
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(`bundle missing command.json (status=${String(res.status)})`);
  }
  const command = JSON.parse(readFileSync(commandPath, "utf8")) as CommandJson;
  return {
    ...res,
    bundle,
    command,
    stdoutLog: existsSync(join(bundle, "stdout.log"))
      ? readFileSync(join(bundle, "stdout.log"), "utf8")
      : "",
  };
}

interface PermissionRule {
  action: string;
  resource: string;
  effect: string;
}

function parseScalarField(raw: string, context: string): [string, string] {
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`${context}: expected 'key: value', got ${JSON.stringify(raw)}`);
  const key = raw.slice(0, colon).trim();
  const value = raw.slice(colon + 1).trim().replace(/^"(.*)"$/, "$1");
  return [key, value];
}

function parsePermissions(markdown: string, label: string): PermissionRule[] {
  const lines = markdown.split(/\r?\n/);
  if (lines[0] !== "---") throw new Error(`${label}: frontmatter must start with ---`);
  const closing = lines.indexOf("---", 1);
  if (closing === -1) throw new Error(`${label}: frontmatter missing closing ---`);
  const frontmatter = lines.slice(1, closing);
  const start = frontmatter.indexOf("permissions:");
  if (start === -1) throw new Error(`${label}: missing permissions block`);

  const rules: PermissionRule[] = [];
  let current: Partial<PermissionRule> | null = null;
  const flush = (): void => {
    if (current === null) return;
    const { action, resource, effect } = current;
    if (action === undefined || resource === undefined || effect === undefined) {
      throw new Error(`${label}: incomplete permission rule ${JSON.stringify(current)}`);
    }
    rules.push({ action, resource, effect });
    current = null;
  };

  for (let index = start + 1; index < frontmatter.length; index += 1) {
    const line = frontmatter[index] ?? "";
    if (line !== "" && !line.startsWith(" ")) break;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.startsWith("  - ")) {
      flush();
      current = {};
      const [key, value] = parseScalarField(line.slice(4), `${label}: permissions rule`);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${label}: unknown permission field ${JSON.stringify(key)}`);
      }
      current[key] = value;
      continue;
    }
    if (line.startsWith("    ") && current !== null) {
      const [key, value] = parseScalarField(trimmed, `${label}: permissions rule field`);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${label}: unknown permission field ${JSON.stringify(key)}`);
      }
      if (current[key] !== undefined) {
        throw new Error(`${label}: duplicate permission field ${JSON.stringify(key)}`);
      }
      current[key] = value;
      continue;
    }
    throw new Error(`${label}: unexpected permissions block line ${JSON.stringify(line)}`);
  }
  flush();
  return rules;
}

function allowedActions(rules: PermissionRule[]): string[] {
  return [...new Set(rules.filter((rule) => rule.effect === "allow").map((rule) => rule.action))].sort();
}

describe("dump.sh permissions, atomicity, and cleanup", () => {
  test("preserves executable bit", () => {
    const mode = statSync(DUMP_SH).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  test("excludes home/.cache, home/.local, home/.npm by default and includes them with --include-caches", () => {
    const scratch = makeTemp("dump-caches");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home", ".cache", "ms-playwright"), { recursive: true });
    mkdirSync(join(runDir, "home", ".local"), { recursive: true });
    mkdirSync(join(runDir, "home", ".npm"), { recursive: true });
    mkdirSync(join(runDir, "home", ".gemini"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", ".cache", "ms-playwright", "blob.bin"), "cache-blob");
    writeFileSync(join(runDir, "home", ".local", "data.bin"), "local-blob");
    writeFileSync(join(runDir, "home", ".npm", "cache.bin"), "npm-blob");
    writeFileSync(join(runDir, "home", ".gemini", "state.json"), "keep-me");
    writeFileSync(join(runDir, "workspace", "notes.txt"), "work");

    const defaultOut = join(tracesDir, "probe", "default.tar.gz");
    const resDefault = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        defaultOut,
      ],
      { encoding: "utf8" },
    );
    expect(resDefault.status).toBe(0);
    expect(existsSync(defaultOut)).toBe(true);
    expect(existsSync(`${defaultOut}.sha256`)).toBe(true);
    expect(existsSync(join(runDir, "interactive-dump.meta.json"))).toBe(false);
    expect(readdirSync(join(tracesDir, "probe")).filter((n) => n.includes(".tmp."))).toEqual([]);

    const listDefault = spawnSync("tar", ["-tzf", defaultOut], { encoding: "utf8" });
    expect(listDefault.status).toBe(0);
    const defaultMembers = listDefault.stdout.trim().split("\n");
    expect(defaultMembers).toContain("interactive-dump.meta.json");
    expect(defaultMembers).toContain("home/.gemini/state.json");
    expect(defaultMembers).toContain("workspace/notes.txt");
    expect(defaultMembers.some((m) => m.startsWith("home/.cache"))).toBe(false);
    expect(defaultMembers.some((m) => m.startsWith("home/.local"))).toBe(false);
    expect(defaultMembers.some((m) => m.startsWith("home/.npm"))).toBe(false);

    const includeOut = join(tracesDir, "probe", "with-caches.tar.gz");
    const resInclude = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        includeOut,
        "--include-caches",
      ],
      { encoding: "utf8" },
    );
    expect(resInclude.status).toBe(0);
    const listInclude = spawnSync("tar", ["-tzf", includeOut], { encoding: "utf8" });
    expect(listInclude.status).toBe(0);
    const includeMembers = listInclude.stdout.trim().split("\n");
    expect(includeMembers).toContain("home/.cache/ms-playwright/blob.bin");
    expect(includeMembers).toContain("home/.local/data.bin");
    expect(includeMembers).toContain("home/.npm/cache.bin");
  });

  test("anchors cache excludes to top-level home while retaining workspace/home caches", () => {
    const scratch = makeTemp("dump-exclude");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    const out = join(scratch, "out.tar.gz");
    mkdirSync(join(runDir, "home", ".cache"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "home", ".cache"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "home", ".local"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "home", ".npm"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "home", "keep"), { recursive: true });
    writeFileSync(join(runDir, "home", ".cache", "h"), "h");
    writeFileSync(join(runDir, "workspace", "home", ".cache", "w"), "w");
    writeFileSync(join(runDir, "workspace", "home", ".local", "l"), "l");
    writeFileSync(join(runDir, "workspace", "home", ".npm", "n"), "n");
    writeFileSync(join(runDir, "workspace", "home", "keep", "k"), "k");

    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    const members = tarMembers(out);
    expect(members).toContain("workspace/home/.cache/w");
    expect(members).toContain("workspace/home/.local/l");
    expect(members).toContain("workspace/home/.npm/n");
    expect(members).toContain("workspace/home/keep/k");
    expect(members).toContain("interactive-dump.meta.json");
    expect(members.some((m) => m === "home/.cache" || m.startsWith("home/.cache/"))).toBe(false);
  });

  test("rejects directory output and checksum destinations as exact file paths", () => {
    const scratch = makeTemp("dump-dir");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    writeFileSync(join(runDir, "home", "a.txt"), "hi");
    const outputDir = join(tracesDir, "probe", "out.tar.gz");
    mkdirSync(outputDir, { recursive: true });
    const resOut = spawnSync(
      "bash",
      [DUMP_SH, "--run-dir", runDir, "--team-id", "probe", "--audit-traces", tracesDir, "--output", outputDir],
      { encoding: "utf8" },
    );
    expect(resOut.status).not.toBe(0);
    expect(existsSync(outputDir)).toBe(true);
    expect(statSync(outputDir).isDirectory()).toBe(true);
    expect(readdirSync(outputDir)).toEqual([]);

    const checksumTarget = join(tracesDir, "probe", "ok.tar.gz.sha256");
    mkdirSync(checksumTarget, { recursive: true });
    const okOutput = join(tracesDir, "probe", "ok.tar.gz");
    const resSha = spawnSync(
      "bash",
      [DUMP_SH, "--run-dir", runDir, "--team-id", "probe", "--audit-traces", tracesDir, "--output", okOutput],
      { encoding: "utf8" },
    );
    expect(resSha.status).not.toBe(0);
    expect(existsSync(okOutput)).toBe(false);
    expect(statSync(checksumTarget).isDirectory()).toBe(true);
    expect(readdirSync(checksumTarget)).toEqual([]);
    expect(readdirSync(join(tracesDir, "probe")).filter((n) => n.includes(".tmp."))).toEqual([]);
  });

  test("leaves no truncated archive, sha256, temp file, or orphaned meta.json on tar failure", () => {
    const scratch = makeTemp("dump-fail");
    const runDir = join(scratch, "run2");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    writeFileSync(join(runDir, "home", "unreadable"), "secret");

    const failOut = join(tracesDir, "probe", "fail.tar.gz");
    // #1225: a chmod-000 input is still readable by root/CAP_DAC_OVERRIDE
    // (e.g. container/CI runners), so it cannot force tar to fail. An
    // invalid GNU tar option fails on every uid before any archive is
    // written, exercising the same dump.sh failure-cleanup path.
    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        failOut,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TAR_OPTIONS: "--tw-force-tar-failure" },
      },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("tar");
    expect(existsSync(failOut)).toBe(false);
    expect(existsSync(`${failOut}.sha256`)).toBe(false);
    expect(existsSync(join(runDir, "interactive-dump.meta.json"))).toBe(false);
    const leftovers = readdirSync(join(tracesDir, "probe"));
    expect(leftovers.filter((n) => n.includes(".tmp."))).toEqual([]);
    expect(leftovers.filter((n) => n.includes(".meta."))).toEqual([]);
  });

  test("does not follow or delete a planted symlink at the run-dir meta path", () => {
    const scratch = makeTemp("dump-meta-symlink");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    const out = join(tracesDir, "probe", "out.tar.gz");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(tracesDir, "probe"), { recursive: true });
    const victim = join(scratch, "victim.txt");
    writeFileSync(victim, "VICTIM_ORIGINAL\n");
    const metaPath = join(runDir, "interactive-dump.meta.json");
    symlinkSync(victim, metaPath);

    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("VICTIM_ORIGINAL\n");
    expect(lstatSync(metaPath).isSymbolicLink()).toBe(true);
    expect(metaOutputBasename(out)).toBe("out.tar.gz");
  });

  test("concurrent dumps each embed their own output metadata", () => {
    const scratch = makeTemp("dump-meta-race");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    mkdirSync(join(tracesDir, "probe"), { recursive: true });
    for (let i = 1; i <= 120; i += 1) {
      writeFileSync(join(runDir, "workspace", `f${i}.txt`), `file ${i} content\n`);
    }

    const script = `
set -u
dump_sh="$1"
run_dir="$2"
traces_dir="$3"
trials="$4"
for t in $(seq 1 "$trials"); do
  rm -rf "$traces_dir/probe"
  mkdir -p "$traces_dir/probe"
  bash "$dump_sh" --run-dir "$run_dir" --team-id probe --audit-traces "$traces_dir" --output "$traces_dir/probe/A.tar.gz" >"$traces_dir/a.out" 2>"$traces_dir/a.err" &
  p1=$!
  bash "$dump_sh" --run-dir "$run_dir" --team-id probe --audit-traces "$traces_dir" --output "$traces_dir/probe/B.tar.gz" >"$traces_dir/b.out" 2>"$traces_dir/b.err" &
  p2=$!
  wait "$p1"
  r1=$?
  wait "$p2"
  r2=$?
  if [ "$r1" -ne 0 ] || [ "$r2" -ne 0 ]; then
    echo "trial $t rc A=$r1 B=$r2 stderr=$(cat "$traces_dir/a.err" "$traces_dir/b.err" | tr '\\n' '|')"
  else
    ma=$(tar -xOzf "$traces_dir/probe/A.tar.gz" interactive-dump.meta.json | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["output"].rsplit("/",1)[-1])')
    mb=$(tar -xOzf "$traces_dir/probe/B.tar.gz" interactive-dump.meta.json | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["output"].rsplit("/",1)[-1])')
    echo "trial $t A=$ma B=$mb"
  fi
done
`;
    const scriptPath = join(scratch, "concurrent-dumps.sh");
    writeFileSync(scriptPath, script);
    const res = spawnSync("bash", [scriptPath, DUMP_SH, runDir, tracesDir, "3"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toEqual([
      "trial 1 A=A.tar.gz B=B.tar.gz",
      "trial 2 A=A.tar.gz B=B.tar.gz",
      "trial 3 A=A.tar.gz B=B.tar.gz",
    ]);
    expect(existsSync(join(runDir, "interactive-dump.meta.json"))).toBe(false);
    const leftovers = readdirSync(join(tracesDir, "probe")).filter(
      (name) => name.includes(".tmp.") || name.includes(".meta."),
    );
    expect(leftovers).toEqual([]);
  });

  test("planted temp archive/digest symlinks do not redirect writes", () => {
    const root = makeTemp("dump1155");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    const shimDir = join(root, "shim");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    mkdirSync(tracesDir, { recursive: true });
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(runDir, "home", "state.txt"), "state\n");
    writeFileSync(join(runDir, "workspace", "w.txt"), "workspace\n");

    const victimTar = join(root, "victim.tar");
    const victimSha = join(root, "victim.sha");
    writeFileSync(victimTar, "VICTIM_ORIGINAL_A\n");
    writeFileSync(victimSha, "VICTIM_ORIGINAL_B\n");

    const realPython = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    }).stdout.trim();
    const shim = join(shimDir, "python3");
    writeFileSync(
      shim,
      [
        "#!/bin/sh",
        'case "$*" in *interactive-dump.meta.json*)',
        '  : > "$STUB_READY"',
        "  i=0",
        '  while [ ! -f "$STUB_PLANTED" ] && [ "$i" -lt 500 ]; do',
        "    sleep 0.01",
        "    i=$((i+1))",
        "  done",
        "  ;;",
        "esac",
        'exec "$REAL_PYTHON" "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(shim, 0o755);

    const out = join(tracesDir, "out.tar.gz");
    const script = `
set -euo pipefail
export REAL_PYTHON="$1"
SHIM_DIR="$2"
DUMP_SH="$3"
RUN_DIR="$4"
TRACES="$5"
OUT="$6"
VICTIM_TAR="$7"
VICTIM_SHA="$8"
export STUB_READY="$9"
export STUB_PLANTED="\${10}"
PATH="$SHIM_DIR:$PATH" bash "$DUMP_SH" --run-dir "$RUN_DIR" --team-id team-03 --audit-traces "$TRACES" --output "$OUT" >"$TRACES/dump.out" 2>"$TRACES/dump.err" &
pid=$!
i=0
while [ ! -f "$STUB_READY" ] && [ "$i" -lt 500 ]; do
  sleep 0.01
  i=$((i+1))
done
ln -sfn "$VICTIM_TAR" "\${OUT}.tmp.\${pid}"
ln -sfn "$VICTIM_SHA" "\${OUT}.sha256.tmp.\${pid}"
: > "$STUB_PLANTED"
set +e
wait "$pid"
rc=$?
set -e
echo "dump_rc=$rc"
`;
    const res = runBashScript(root, "run-1155.sh", script, [
      realPython,
      shimDir,
      DUMP_SH,
      runDir,
      tracesDir,
      out,
      victimTar,
      victimSha,
      join(root, "ready"),
      join(root, "planted"),
    ]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout.trim()).toBe("dump_rc=0");
    expect(readFileSync(victimTar, "utf8")).toBe("VICTIM_ORIGINAL_A\n");
    expect(readFileSync(victimSha, "utf8")).toBe("VICTIM_ORIGINAL_B\n");
    expect(existsSync(out)).toBe(true);
    expect(lstatSync(out).isSymbolicLink()).toBe(false);
    expect(tarMembers(out)).toContain("interactive-dump.meta.json");
  });

  test("two concurrent default dumps allocate distinct paths, digests, and archives", () => {
    const root = makeTemp("dump1206");
    const runA = join(root, "runA");
    const runB = join(root, "runB");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runA, "home"), { recursive: true });
    mkdirSync(join(runA, "workspace"), { recursive: true });
    mkdirSync(join(runB, "home"), { recursive: true });
    mkdirSync(join(runB, "workspace"), { recursive: true });
    writeFileSync(join(runA, "workspace", "onlyA.txt"), "AAA\n");
    writeFileSync(join(runB, "workspace", "onlyB.txt"), "BBB\n");
    mkdirSync(tracesDir, { recursive: true });

    const script = `
set -euo pipefail
DUMP_SH="$1"
RUN_A="$2"
RUN_B="$3"
TRACES="$4"
SCRATCH="$5"
python3 -c 'import time; t=time.time(); time.sleep((int(t)+1.0)-t+0.05)'
bash "$DUMP_SH" --run-dir "$RUN_A" --team-id probe --audit-traces "$TRACES" >"$SCRATCH/oA" 2>"$SCRATCH/eA" &
pA=$!
bash "$DUMP_SH" --run-dir "$RUN_B" --team-id probe --audit-traces "$TRACES" >"$SCRATCH/oB" 2>"$SCRATCH/eB" &
pB=$!
set +e
wait "$pA"; rA=$?
wait "$pB"; rB=$?
set -e
echo "rcA=$rA rcB=$rB"
`;
    const res = runBashScript(root, "run-1206.sh", script, [DUMP_SH, runA, runB, tracesDir, root]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout.trim()).toBe("rcA=0 rcB=0");
    const outA = readFileSync(join(root, "oA"), "utf8");
    const outB = readFileSync(join(root, "oB"), "utf8");
    const pathA = /^dump: (.+)$/m.exec(outA)?.[1] ?? "";
    const pathB = /^dump: (.+)$/m.exec(outB)?.[1] ?? "";
    const shaA = /^sha256: ([0-9a-f]{64})$/m.exec(outA)?.[1] ?? "";
    const shaB = /^sha256: ([0-9a-f]{64})$/m.exec(outB)?.[1] ?? "";
    expect(pathA).toContain("-interactive-dump.tar.gz");
    expect(pathB).toContain("-interactive-dump.tar.gz");
    expect(pathA).not.toBe(pathB);
    expect(shaA).toMatch(/^[0-9a-f]{64}$/);
    expect(shaB).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);
    expect(existsSync(`${pathA}.sha256`)).toBe(true);
    expect(existsSync(`${pathB}.sha256`)).toBe(true);
    expect(readFileSync(`${pathA}.sha256`, "utf8")).toBe(
      `${shaA}  ${pathA.split("/").pop()}\n`,
    );
    expect(readFileSync(`${pathB}.sha256`, "utf8")).toBe(
      `${shaB}  ${pathB.split("/").pop()}\n`,
    );
    const teamDir = join(tracesDir, "probe");
    expect(readdirSync(teamDir).filter((n) => n.endsWith("-interactive-dump.tar.gz")).length).toBe(2);
    expect(tarMembers(pathA)).toContain("workspace/onlyA.txt");
    expect(tarMembers(pathA)).not.toContain("workspace/onlyB.txt");
    expect(tarMembers(pathB)).toContain("workspace/onlyB.txt");
    expect(tarMembers(pathB)).not.toContain("workspace/onlyA.txt");
  });

  test("--skip-workspace omits workspace/ while keeping home/ and meta", () => {
    const scratch = makeTemp("skip-workspace");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", "state.json"), '{"keep":true}\n');
    writeFileSync(join(runDir, "workspace", "notes.txt"), "workspace-data\n");
    writeFileSync(join(runDir, "workspace", "keep.txt"), "workspace-keep\n");

    const out = join(tracesDir, "probe", "skip.tar.gz");
    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
        "--skip-workspace",
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(out)).toBe(true);

    const members = tarMembers(out);
    expect(members).toContain("interactive-dump.meta.json");
    expect(members).toContain("home/state.json");
    expect(members.filter((m) => m === "workspace" || m.startsWith("workspace/"))).toEqual([]);
    // The skipped workspace on disk is left intact for later inspection.
    expect(existsSync(join(runDir, "workspace", "keep.txt"))).toBe(true);
  });

  test("writes a .sha256 sidecar whose digest matches the archive", () => {
    const scratch = makeTemp("sha256");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    writeFileSync(join(runDir, "home", "a.txt"), "digest-me\n");

    const out = join(tracesDir, "probe", "dump.tar.gz");
    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(res.status, res.stderr).toBe(0);

    const digest = createHash("sha256").update(readFileSync(out)).digest("hex");
    const sidecarPath = `${out}.sha256`;
    expect(existsSync(sidecarPath)).toBe(true);
    const sidecar = readFileSync(sidecarPath, "utf8");
    expect(sidecar).toBe(`${digest}  ${basename(out)}\n`);
    expect(res.stdout).toContain(`sha256: ${digest}`);

    const verify = spawnSync("sha256sum", ["-c", `${basename(out)}.sha256`], {
      cwd: dirname(out),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(verify.status, verify.stderr).toBe(0);
    expect(verify.stdout).toContain(`${basename(out)}: OK`);
  });

  test("fresh audit-traces dump directory, archive, and digest are owner-only under umask 022", () => {
    const scratch = makeTemp("dump-perm");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home", ".gemini"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", ".gemini", "state.json"), '{"token":"x"}\n');
    writeFileSync(join(runDir, "workspace", "w.txt"), "work\n");

    const res = runDumpWithUmask(
      ["--run-dir", runDir, "--team-id", "permprobe", "--audit-traces", tracesDir],
      "022",
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");

    const teamDir = join(tracesDir, "permprobe");
    const entries = readdirSync(teamDir).sort();
    const archives = entries.filter((name) => name.endsWith("-interactive-dump.tar.gz"));
    expect(archives).toHaveLength(1);
    const archive = join(teamDir, archives[0]!);
    const digest = `${archive}.sha256`;
    expect(existsSync(digest)).toBe(true);

    expect(modeOf(tracesDir)).toBe(0o700);
    expect(modeOf(teamDir)).toBe(0o700);
    expect(modeOf(archive)).toBe(0o600);
    expect(modeOf(digest)).toBe(0o600);
    expect(modeOf(archive) & 0o077).toBe(0);
    expect(modeOf(digest) & 0o077).toBe(0);

    const members = tarMembers(archive);
    expect(members).toContain("home/.gemini/state.json");
    expect(members).toContain("workspace/w.txt");
  });

  test("pre-existing broad-mode output archive and explicit-output parents are owner-only after publication", () => {
    const scratch = makeTemp("dump-perm-out");
    const runDir = join(scratch, "run");
    const tracesDir = join(scratch, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    writeFileSync(join(runDir, "home", "secret.txt"), "secret\n");

    const outDir = join(tracesDir, "custom", "nested");
    const out = join(outDir, "rotated.tar.gz");
    mkdirSync(outDir, { recursive: true });
    chmodSync(outDir, 0o755);
    writeFileSync(out, "old dump with broad perms\n");
    chmodSync(out, 0o644);

    const res = runDumpWithUmask(
      ["--run-dir", runDir, "--team-id", "custom", "--audit-traces", tracesDir, "--output", out],
      "022",
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");

    expect(modeOf(join(tracesDir, "custom"))).toBe(0o700);
    expect(modeOf(out)).toBe(0o600);
    expect(modeOf(`${out}.sha256`)).toBe(0o600);
    expect(readFileSync(`${out}.sha256`, "utf8")).toMatch(/^[0-9a-f]{64}  rotated\.tar\.gz\n$/);
  });

  test("team-id validation rejects traversal and malformed ids before writing outside --audit-traces", () => {
    const root = makeTemp("dump-teamid");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(tracesDir, { recursive: true });

    for (const teamId of ["../escape", "Upper", "a/b", "a_b", ""]) {
      const res = spawnSync(
        "bash",
        [DUMP_SH, "--run-dir", runDir, "--team-id", teamId, "--audit-traces", tracesDir],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(res.status, `team-id=${JSON.stringify(teamId)} stderr=${res.stderr}`).toBe(64);
      expect(res.stderr, `team-id=${JSON.stringify(teamId)}`).toContain("ERROR: bad team-id");
    }
    expect(existsSync(join(root, "escape"))).toBe(false);
    expect(readdirSync(tracesDir)).toEqual([]);
  }, 30_000);

  test("--workspace archives the custom directory as workspace/ and honors --skip-workspace", () => {
    const scratch = makeTemp("dump-ws");
    const runDir = join(scratch, "run");
    const wsDir = join(scratch, "custom-ws");
    const tracesDir = join(scratch, "traces");
    const out = join(tracesDir, "probe", "custom.tar.gz");
    const skipped = join(tracesDir, "probe", "skipped.tar.gz");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(wsDir, "nested"), { recursive: true });
    writeFileSync(join(runDir, "home", "state.txt"), "state");
    writeFileSync(join(wsDir, "nested", "evidence.txt"), "evidence");

    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--workspace",
        wsDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    const members = tarMembers(out);
    expect(members).toContain("home/state.txt");
    expect(members).toContain("workspace/nested/evidence.txt");
    expect(members.some((m) => m.startsWith("custom-ws"))).toBe(false);

    const resSkip = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--workspace",
        wsDir,
        "--skip-workspace",
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        skipped,
      ],
      { encoding: "utf8" },
    );
    expect(resSkip.status, resSkip.stderr).toBe(0);
    const skippedMembers = tarMembers(skipped);
    expect(skippedMembers).toContain("home/state.txt");
    expect(skippedMembers.some((m) => m.startsWith("workspace"))).toBe(false);
  });

  test("preserves relative symlink targets and hardlink references when renaming workspace members", () => {
    const scratch = makeTemp("dump-transform");
    const runDir = join(scratch, "run");
    const wsDir = join(scratch, "custom-ws");
    const tracesDir = join(scratch, "traces");
    const out = join(tracesDir, "probe", "custom.tar.gz");
    const extractDir = join(scratch, "extract");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(wsDir, "sub"), { recursive: true });
    writeFileSync(join(runDir, "home", "state.txt"), "home-state\n");
    symlinkSync("state.txt", join(runDir, "home", "state-link"));
    writeFileSync(join(wsDir, "sub", "target.txt"), "target\n");
    symlinkSync("./sub/target.txt", join(wsDir, "rel-link"));
    symlinkSync("../home/state.txt", join(wsDir, "up-link"));
    linkSync(join(wsDir, "sub", "target.txt"), join(wsDir, "hard-link"));

    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--workspace",
        wsDir,
        "--team-id",
        "probe",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    mkdirSync(extractDir, { recursive: true });
    const extract = spawnSync("tar", ["-xzf", out, "-C", extractDir], { encoding: "utf8" });
    expect(extract.status, extract.stderr).toBe(0);

    expect(readlinkSync(join(extractDir, "workspace", "rel-link"))).toBe("./sub/target.txt");
    expect(readlinkSync(join(extractDir, "workspace", "up-link"))).toBe("../home/state.txt");
    expect(readlinkSync(join(extractDir, "home", "state-link"))).toBe("state.txt");
    expect(existsSync(join(extractDir, "workspace", "up-link"))).toBe(true);
    expect(readFileSync(join(extractDir, "workspace", "up-link"), "utf8")).toBe("home-state\n");
    expect(statSync(join(extractDir, "workspace", "sub", "target.txt")).ino).toBe(
      statSync(join(extractDir, "workspace", "hard-link")).ino,
    );
  });

  test("re-run with --output inside default run workspace does not nest prior archive/.sha256", () => {
    const root = makeTemp("dump1217-run");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", "a.txt"), "home\n");
    writeFileSync(join(runDir, "workspace", "w.txt"), "work\n");
    const out = join(runDir, "workspace", "dump.tar.gz");
    for (let i = 0; i < 2; i += 1) {
      const res = spawnSync(
        "bash",
        [
          DUMP_SH,
          "--run-dir",
          runDir,
          "--team-id",
          "team-08",
          "--audit-traces",
          tracesDir,
          "--output",
          out,
        ],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    }
    const members = tarMembers(out);
    expect(members).toContain("workspace/w.txt");
    expect(members).not.toContain("workspace/dump.tar.gz");
    expect(members).not.toContain("workspace/dump.tar.gz.sha256");
    expect(existsSync(`${out}.sha256`)).toBe(true);
  });

  test("re-run with --output inside custom --workspace excludes prior/temp/meta artifacts and leaves no leftovers", () => {
    const root = makeTemp("dump1217-custom");
    const runDir = join(root, "run");
    const wsDir = join(root, "custom-ws");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(runDir, "home", "a.txt"), "home\n");
    writeFileSync(join(wsDir, "w.txt"), "work\n");
    const out = join(wsDir, "dump.tar.gz");
    for (let i = 0; i < 2; i += 1) {
      const res = spawnSync(
        "bash",
        [
          DUMP_SH,
          "--run-dir",
          runDir,
          "--workspace",
          wsDir,
          "--team-id",
          "team-08",
          "--audit-traces",
          tracesDir,
          "--output",
          out,
        ],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    }
    const members = tarMembers(out);
    expect(members).toContain("workspace/w.txt");
    expect(members).not.toContain("workspace/dump.tar.gz");
    expect(members).not.toContain("workspace/dump.tar.gz.sha256");
    expect(members.some((m) => m.includes(".tmp."))).toBe(false);
    expect(
      members.some((m) => m.includes(".meta.") && m !== "interactive-dump.meta.json"),
    ).toBe(false);
    expect(existsSync(`${out}.sha256`)).toBe(true);
    const leftovers = readdirSync(wsDir).filter(
      (name) => name.includes(".tmp.") || name.includes(".meta."),
    );
    expect(leftovers).toEqual([]);
  });

  test("--include-caches anchors output exclusions and keeps nested same-name files", () => {
    const root = makeTemp("dump1217-anchored");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "sub", "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", "a.txt"), "home\n");
    writeFileSync(join(runDir, "workspace", "w.txt"), "work\n");
    writeFileSync(join(runDir, "workspace", "sub", "workspace", "dump.tar.gz"), "nested\n");
    const out = join(runDir, "workspace", "dump.tar.gz");
    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "team-08",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
        "--include-caches",
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const members = tarMembers(out);
    expect(members).toContain("workspace/w.txt");
    expect(members).toContain("workspace/sub/workspace/dump.tar.gz");
    expect(members).not.toContain("workspace/dump.tar.gz");
  });

  test("stages outside and does not archive its own temp/meta entries when --output is inside RUN_DIR/home", () => {
    const root = makeTemp("dump-home");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(join(runDir, "workspace"), { recursive: true });
    writeFileSync(join(runDir, "home", "state.txt"), "home-state\n");
    writeFileSync(join(runDir, "workspace", "w.txt"), "workspace-work\n");
    const out = join(runDir, "home", "out.tar.gz");

    const res = spawnSync(
      "bash",
      [
        DUMP_SH,
        "--run-dir",
        runDir,
        "--team-id",
        "f14",
        "--audit-traces",
        tracesDir,
        "--output",
        out,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(existsSync(`${out}.sha256`)).toBe(true);

    const members = tarMembers(out).sort();
    expect(members).toEqual([
      "home/",
      "home/state.txt",
      "interactive-dump.meta.json",
      "workspace/",
      "workspace/w.txt",
    ]);
    expect(members.some((member) => member.includes(".tmp."))).toBe(false);
    expect(
      members.some(
        (member) => member.includes(".meta.") && member !== "interactive-dump.meta.json",
      ),
    ).toBe(false);
    expect(members).not.toContain("home/out.tar.gz");
    expect(readdirSync(join(runDir, "home")).sort()).toEqual([
      "out.tar.gz",
      "out.tar.gz.sha256",
      "state.txt",
    ]);
  }, 30_000);
});

describe("run.sh interactive dump includes custom workspace", () => {
  test("archives a custom --workspace under workspace/ in the interactive dump", () => {
    const root = makeTemp("runsh-ws");
    const binDir = join(root, "bin");
    const wsDir = join(root, "ws");
    const runDir = join(root, "run");
    const tracesDir = join(root, "traces");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    mkdirSync(tracesDir, { recursive: true });
    const docker = join(binDir, "docker");
    writeFileSync(docker, '#!/usr/bin/env bash\necho "fake docker $*" >/dev/null\nexit 0\n');
    chmodSync(docker, 0o755);
    writeFileSync(join(wsDir, "marker.txt"), "workspace-marker\n");

    const res = spawnSync(
      "bash",
      [
        RUN_SH,
        "--interactive",
        "--no-build",
        "--backend",
        "mock",
        "--team-id",
        "t12demo",
        "--workspace",
        wsDir,
        "--run-dir",
        runDir,
        "--audit-traces",
        tracesDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const teamDir = join(tracesDir, "t12demo");
    const archives = readdirSync(teamDir).filter((name) => name.endsWith(".tar.gz"));
    expect(archives).toHaveLength(1);
    const archive = join(teamDir, archives[0]!);
    const members = tarMembers(archive);
    expect(members).toContain("home/");
    expect(members).toContain("interactive-dump.meta.json");
    expect(members).toContain("workspace/");
    expect(members).toContain("workspace/marker.txt");
    expect(metaOutputBasename(archive)).toBe(archives[0]!);
  });
});

describe("trace-agy team-id validation, state dirs, and env scrubbing", () => {
  test("rejects traversal and malformed team ids before creating any bundle", () => {
    const fixture = createTraceFixture("");
    for (const teamId of ["../escape", "Upper", "a/b", "a_b", ""]) {
      const res = runTrace(fixture, teamId);
      expect(res.status, `team-id=${JSON.stringify(teamId)} stderr=${res.stderr}`).toBe(64);
      expect(res.stderr, `team-id=${JSON.stringify(teamId)}`).toContain("ERROR: bad team-id");
    }
    expect(existsSync(join(fixture.auditedRoot, "escape"))).toBe(false);
    expect(readdirSync(join(fixture.auditedRoot, ".audit-traces"))).toEqual(["bin"]);
    expect(existsSync(fixture.markerPath)).toBe(false);
  }, 30_000);

  test("lists and diffs operator --state-dir directories in state-snapshot and fs-diff", () => {
    const fixture = createTraceFixture(
      [
        `printf 'new-a\\n' > "$STUB_STATE_DIR_A/new-a.txt"`,
        `printf 'new-b\\n' > "$STUB_STATE_DIR_B/new-b.txt"`,
        `printf '{"event":"result","result":{"status":"SUCCESS","response":"fake"}}\\n'`,
      ].join("\n"),
    );
    const stateA = join(fixture.root, "state-a");
    const stateB = join(fixture.root, "state-b");
    mkdirSync(stateA, { recursive: true });
    mkdirSync(stateB, { recursive: true });

    const res = runTrace(fixture, "f17-state", {
      harnessOptions: ["--state-dir", stateA, `--state-dir=${stateB}`],
      agyArgs: ["--model", LOCKED_MODEL, "--print=hi"],
      env: { STUB_STATE_DIR_A: stateA, STUB_STATE_DIR_B: stateB },
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.spawned).toBe(true);

    const bundles = bundlesFor(fixture, "f17-state");
    expect(bundles).toHaveLength(1);
    const bundle = bundles[0]!;
    const directories = readFileSync(join(bundle, "state-snapshot", "directories.txt"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(directories).toContain(stateA);
    expect(directories).toContain(stateB);

    const fsDiff = readFileSync(join(bundle, "fs-diff.patch"), "utf8");
    expect(fsDiff).toContain(`# state dir: ${stateA}`);
    expect(fsDiff).toContain("new-a.txt");
    expect(fsDiff).toContain(`# state dir: ${stateB}`);
    expect(fsDiff).toContain("new-b.txt");
  }, 30_000);

  test("rejected-before-spawn bundle never inherits caller TRACE_* evidence values", () => {
    const fixture = createTraceFixture("");
    const res = runTrace(fixture, "f18-env", {
      env: {
        TRACE_ATTRIBUTED_IDS_CSV: "11111111-1111-1111-1111-111111111111",
        TRACE_OUTPUT_FORMAT: "stream-json",
        TRACE_GATEWAY_MODEL: "forged-model",
        TRACE_GATEWAY_WIRE_PROTOCOL: "forged-protocol",
        TRACE_GATEWAY_URL_SET: "1",
      },
    });
    expect(res.status, res.stderr).toBe(2);
    expect(res.spawned).toBe(false);

    const bundles = bundlesFor(fixture, "f18-env");
    expect(bundles).toHaveLength(1);
    const raw = readFileSync(join(bundles[0]!, "command.json"), "utf8");
    const command = JSON.parse(raw) as {
      model_lock: { decision: string };
      attributed_conversation_ids: string[];
      output_format_requested: string | null;
      gateway: { model: string | null; url_set: boolean; wire_protocol: string | null };
    };
    expect(command.model_lock.decision).toBe("reject");
    expect(command.attributed_conversation_ids).toEqual([]);
    expect(command.output_format_requested).toBeNull();
    expect(command.gateway).toEqual({ model: null, url_set: false, wire_protocol: null });
    for (const forged of [
      "11111111-1111-1111-1111-111111111111",
      "stream-json",
      "forged-model",
      "forged-protocol",
    ]) {
      expect(raw).not.toContain(forged);
    }
  }, 30_000);
});

describe("trace-agy gateway-model allowance", () => {
  const TEAM_ID = "p4-gateway-1226";

  test("accepts an exact --gateway-model match only when AGY_LLM_GATEWAY_URL is set", () => {
    const fixture = createTraceFixture(
      `printf 'FAKEAGY_ARGS: %s\\n' "$*"`,
      "1.9.9-fake",
    );
    const env = {
      AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787",
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
    };
    const res = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: [
        "--model",
        "mock-teamwork",
        "--output-format",
        "stream-json",
        "--print=/teamwork [skip-interview] hi",
      ],
      env,
    });
    expect(res.status).toBe(0);
    expect(res.spawned).toBe(true);
    expect(res.command.model_lock.decision).toBe("accept");
    expect(res.command.model_lock.mode).toBe("gateway-model");
    expect(res.command.model_lock.reason).toBe("--gateway-model: mock-teamwork");
    expect(res.command.model_lock.locked_model).toBe("gemini-helium-medium");
    expect(res.command.gateway).toEqual({
      model: "mock-teamwork",
      url_set: true,
      wire_protocol: "genai",
    });
    expect(res.stdoutLog).toContain("FAKEAGY_ARGS:");

    const attached = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model=mock-teamwork"],
      agyArgs: ["--model=mock-teamwork", "--print=hi"],
      env,
    });
    expect(attached.status).toBe(0);
    expect(attached.command.model_lock.decision).toBe("accept");
    expect(attached.command.model_lock.mode).toBe("gateway-model");
  }, 60_000);

  test("rejects gateway-model without gateway URL, mismatched model, or non-gateway fallback", () => {
    const fixture = createTraceFixture(
      `printf 'FAKEAGY_ARGS: %s\\n' "$*"`,
      "1.9.9-fake",
    );
    const noUrl = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: ["--model", "mock-teamwork", "--print=hi"],
    });
    expect(noUrl.status).toBe(2);
    expect(noUrl.spawned).toBe(false);
    expect(noUrl.command.model_lock.decision).toBe("reject");
    expect(noUrl.command.model_lock.mode).toBe("locked");
    expect(noUrl.command.model_lock.reason).toContain("AGY_LLM_GATEWAY_URL");
    expect(noUrl.command.gateway.url_set).toBe(false);
    expect(noUrl.stdoutLog).not.toContain("FAKEAGY_ARGS");

    const env = { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787" };
    const mismatch = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: ["--model", "another-model", "--print=hi"],
      env,
    });
    expect(mismatch.status).toBe(2);
    expect(mismatch.spawned).toBe(false);
    expect(mismatch.command.model_lock.reason).toBe(
      "model 'another-model' != --gateway-model 'mock-teamwork'",
    );

    const heliumFallback = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: ["--model", "gemini-helium-medium", "--print=hi"],
      env,
    });
    expect(heliumFallback.status).toBe(2);
    expect(heliumFallback.spawned).toBe(false);
    expect(heliumFallback.command.model_lock.decision).toBe("reject");

    const envOverride = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: ["--model", "mock-teamwork", "--print=hi"],
      env: { ...env, AGY_MODEL: "another-model" },
    });
    expect(envOverride.status).toBe(2);
    expect(envOverride.spawned).toBe(false);
    expect(envOverride.command.model_lock.reason).toContain("AGY_MODEL");
  }, 60_000);

  test("rejects gateway-model when AGY_LLM_GATEWAY_URL is explicitly empty", () => {
    const fixture = createTraceFixture(
      `printf 'FAKEAGY_ARGS: %s\\n' "$*"`,
      "1.9.9-fake",
    );
    const emptyUrl = runTraceWithBundle(fixture, TEAM_ID, {
      harnessOptions: ["--gateway-model", "mock-teamwork"],
      agyArgs: ["--model", "mock-teamwork", "--print=hi"],
      env: { AGY_LLM_GATEWAY_URL: "" },
    });
    expect(emptyUrl.status).toBe(2);
    expect(emptyUrl.spawned).toBe(false);
    expect(emptyUrl.command.model_lock.decision).toBe("reject");
    expect(emptyUrl.command.model_lock.mode).toBe("locked");
    expect(emptyUrl.command.model_lock.reason).toContain("AGY_LLM_GATEWAY_URL");
    expect(emptyUrl.command.gateway.url_set).toBe(false);
    expect(emptyUrl.stdoutLog).not.toContain("FAKEAGY_ARGS");
  }, 30_000);

  test("rejects empty or whitespace gateway model before creating a bundle or spawning", () => {
    const cases: Array<{ harnessOptions: string[]; label: string }> = [
      { harnessOptions: ["--gateway-model="], label: "empty" },
      { harnessOptions: ["--gateway-model", "bad model"], label: "whitespace" },
    ];
    const fixture = createTraceFixture(
      `printf 'FAKEAGY_ARGS: %s\\n' "$*"`,
      "1.9.9-fake",
    );
    for (const testCase of cases) {
      const res = spawnSync(
        "bash",
        [
          fixture.harness,
          TEAM_ID,
          "--workspace",
          fixture.workspace,
          ...testCase.harnessOptions,
          "--",
          "--model",
          "mock-teamwork",
          "--print=hi",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
            HOME: fixture.home,
            STUB_INVOKED_MARKER: fixture.markerPath,
            AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787",
          },
        },
      );
      expect(res.status, testCase.label).toBe(64);
      expect(existsSync(fixture.markerPath), testCase.label).toBe(false);
      expect(res.stderr, testCase.label).toContain("--gateway-model");
      expect(bundlesFor(fixture, TEAM_ID), testCase.label).toEqual([]);
    }
  }, 30_000);
});

describe("subagent frontmatter allows teamwork_swarm_channel without privilege expansion", () => {
  const expectedAllowByAgent: Record<(typeof SUBAGENT_FILES)[number], string[]> = {
    worker: [
      "edit",
      "external_directory",
      "glob",
      "grep",
      "read",
      "shell",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_swarm_channel",
    ],
    narrator: [
      "read",
      "teamwork_board_read",
      "teamwork_swarm_channel",
      "teamwork_view_write",
    ],
    monitor: [
      "read",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_monitor_wait",
      "teamwork_swarm_channel",
    ],
    verifier: [
      "external_directory",
      "glob",
      "grep",
      "read",
      "shell",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_swarm_channel",
      "teamwork_swarm_status",
    ],
  };

  for (const agent of SUBAGENT_FILES) {
    test(`${agent}.md keeps deny-all and allows teamwork_swarm_channel on * only`, () => {
      const markdown = readFileSync(join(REPO_ROOT, "agents", `${agent}.md`), "utf8");
      const rules = parsePermissions(markdown, `agents/${agent}.md`);

      expect(
        rules.filter((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny"),
      ).toHaveLength(1);
      expect(
        rules.filter((rule) => rule.action === "teamwork_swarm_channel" && rule.effect === "allow"),
      ).toEqual([{ action: "teamwork_swarm_channel", resource: "*", effect: "allow" }]);
      expect(
        rules.filter((rule) => rule.action === "teamwork_swarm_channel" && rule.effect !== "allow"),
      ).toEqual([]);
      expect(
        rules.filter((rule) => rule.effect === "allow" && rule.action === "*"),
      ).toEqual([]);
      expect(allowedActions(rules)).toEqual(expectedAllowByAgent[agent]);
    });
  }
});
