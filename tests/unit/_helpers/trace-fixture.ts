import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
export const HARNESS = resolve(REPO_ROOT, ".audit-traces", "bin", "trace-agy.sh");
export const TEAM_ID = "trace-unit";
export const LOCKED_MODEL = "gemini-helium-medium";
export const RESULT_LINE =
  '{"event":"result","result":{"status":"SUCCESS","response":"fake"}}';
export const RESULT_STUB = `printf '%s\\n' '${RESULT_LINE}'`;

export interface CommandLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

export interface GatewayBlock {
  model: string | null;
  url_set: boolean;
  wire_protocol: string | null;
}

export interface CommandJson {
  agy_argv: string[];
  exit_code: number | string;
  output_format_requested: string | null;
  attributed_conversation_ids: string[];
  model_lock: CommandLock;
  gateway: GatewayBlock;
  note: string;
}

export interface TraceFixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

export interface FixtureOptions {
  setupWorkspace?: (workspace: string, fixture: TraceFixture) => void;
  setupHome?: (home: string, fixture: TraceFixture) => void;
  extraBin?: Record<string, string>;
  workspaceName?: string;
  workspaceIsAuditedRoot?: boolean;
}

export interface RunOptions {
  agyArgs: string[];
  harnessArgs?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  cwd?: string;
  withoutStrace?: boolean;
  removeMarker?: boolean;
  versionProbe?: string;
}

export interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  command: CommandJson | null;
  commandRaw: string;
  stdoutLog: string;
  stderrLog: string;
  streamLog: string;
  skippedLog: string;
  subprocessesLog: string;
  fsDiff: string;
}

export function stubSource(body: string, version = "1.9.9-fake"): string {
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

const BASE_TMP = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

let cachedNoStracePath: string | null = null;

function pathWithoutStrace(): string {
  if (cachedNoStracePath !== null) return cachedNoStracePath;
  const dir = mkdtempSync(join(BASE_TMP, "trace-nostrace-"));
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup at process exit.
    }
  });
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry === "" || !existsSync(entry)) continue;
    let items;
    try {
      items = readdirSync(entry, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (item.name === "strace") continue;
      if (!item.isFile() && !item.isSymbolicLink()) continue;
      const dest = join(dir, item.name);
      if (existsSync(dest)) continue;
      try {
        symlinkSync(join(entry, item.name), dest);
      } catch {
        // Duplicate/unreadable PATH entries are skipped.
      }
    }
  }
  cachedNoStracePath = dir;
  return dir;
}

export function createTraceFixture(
  stubBody: string,
  options: FixtureOptions = {},
): TraceFixture {
  const root = mkdtempSync(join(BASE_TMP, "trace-fixture-"));
  const auditedRoot = join(root, "audited");
  const workspace = options.workspaceIsAuditedRoot === true
    ? auditedRoot
    : join(root, options.workspaceName ?? "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  try {
    const init = spawnSync("git", ["init", "-q"], {
      cwd: auditedRoot,
      encoding: "utf8",
    });
    if (init.status !== 0) {
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(stubPath, stubSource(stubBody));
    chmodSync(stubPath, 0o755);
    for (const [name, script] of Object.entries(options.extraBin ?? {})) {
      const p = join(binDir, name);
      writeFileSync(p, script);
      chmodSync(p, 0o755);
    }
    const markerPath = join(root, "agy-invoked.marker");
    const fixture: TraceFixture = {
      root,
      auditedRoot,
      workspace,
      home,
      binDir,
      harness,
      markerPath,
    };
    options.setupWorkspace?.(workspace, fixture);
    options.setupHome?.(home, fixture);
    return fixture;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function withTraceFixture(
  stubBodyOrFixture: string | TraceFixture,
  body: (fixture: TraceFixture) => void,
  options: FixtureOptions = {},
): void {
  const fixture =
    typeof stubBodyOrFixture === "string"
      ? createTraceFixture(stubBodyOrFixture, options)
      : stubBodyOrFixture;
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

export function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

export function bundlesUnder(repoRoot: string, teamId: string): string[] {
  const teamDir = join(repoRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

export function runHarness(
  fixture: TraceFixture,
  options: RunOptions,
): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fixture.home,
    PATH: `${fixture.binDir}${delimiter}${
      options.withoutStrace === false
        ? (process.env["PATH"] ?? "")
        : pathWithoutStrace()
    }`,
    QUIESCE_SECS: "0",
    TRACE_PROC_POLL_SECS: "0.01",
    STUB_INVOKED_MARKER: fixture.markerPath,
  };
  for (const name of [
    "AGY_MODEL",
    "ANTIGRAVITY_MODEL",
    "GEMINI_MODEL",
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  ]) {
    delete env[name];
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  if (options.removeMarker !== false) rmSync(fixture.markerPath, { force: true });
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
  const harnessArgs = options.harnessArgs ?? ["--timeout", "20"];
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      ...harnessArgs,
      "--",
      ...options.agyArgs,
    ],
    {
      cwd: options.cwd ?? fixture.root,
      env,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 30_000,
    },
  );
  const newBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
    (bundle) => !before.has(bundle),
  );
  const bundle = newBundles.at(-1) ?? "";
  let command: CommandJson | null = null;
  let commandRaw = "";
  if (bundle !== "") {
    const commandPath = join(bundle, "command.json");
    if (existsSync(commandPath)) {
      commandRaw = readFileSync(commandPath, "utf8");
      command = JSON.parse(commandRaw) as CommandJson;
    }
  }
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    commandRaw,
    stdoutLog: bundle === "" ? "" : readIfExists(join(bundle, "stdout.log")),
    stderrLog: bundle === "" ? "" : readIfExists(join(bundle, "stderr.log")),
    streamLog: bundle === "" ? "" : readIfExists(join(bundle, "stream.jsonl")),
    skippedLog: bundle === "" ? "" : readIfExists(join(bundle, "skipped-files.log")),
    subprocessesLog:
      bundle === "" ? "" : readIfExists(join(bundle, "subprocesses.log")),
    fsDiff: bundle === "" ? "" : readIfExists(join(bundle, "fs-diff.patch")),
  };
}

export function expectManifestStrict(bundle: string): void {
  const res = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`MANIFEST check failed: ${String(res.stderr)}`);
  }
}

export function allFiles(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    const rel = p.slice(base.length + 1);
    if (entry.isDirectory()) out.push(...allFiles(p, base));
    else out.push(rel);
  }
  return out.sort();
}

export function writeFixtureFile(
  root: string,
  rel: string,
  content: string,
  mode?: number,
): string {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
  return path;
}
