import { afterEach, describe, expect, test } from "bun:test";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

/**
 * Pin-only regression coverage for remediation cycle 2026-12-27-r3, cluster
 * `p3-sandbox-tests`:
 * - #1228: dump.sh stages outside and excludes temp/meta when --output is
 *   inside RUN_DIR/home.
 * - #1229: run.sh exports AGY_SANDBOX_TEAM_ID to the compose child.
 * - #1230: team-id path-character guards in dump.sh and trace-agy.sh.
 * - #1231: trace-agy.sh --state-dir registration in snapshots/fs-diff.
 * - #1232: trace-agy.sh scrubs caller TRACE_* evidence env vars.
 * - #1233: mock_gateway.py/alias_proxy.py log-redact the full header
 *   allowlist (cookie, set-cookie, api-key + existing headers).
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const RUN_SH = join(SANDBOX_DIR, "run.sh");
const HARNESS = resolve(REPO_ROOT, ".audit-traces", "bin", "trace-agy.sh");
const LOCKED_MODEL = "gemini-helium-medium";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-sandbox-tests-${label}-`));
  tempRoots.push(root);
  return root;
}

function runPython(
  script: string,
  env: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("python3", ["-c", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, SANDBOX_DIR, ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function tarMembers(archive: string): string[] {
  const res = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

describe("dump.sh RUN_DIR/home output staging guard (#1228)", () => {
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

describe("run.sh AGY_SANDBOX_TEAM_ID env wiring (#1229)", () => {
  test("passes the requested --team-id into the compose child environment", () => {
    const root = makeTemp("run-team-env");
    const binDir = join(root, "bin");
    const logPath = join(root, "docker.log");
    mkdirSync(binDir, { recursive: true });
    const dockerStub = join(binDir, "docker");
    writeFileSync(
      dockerStub,
      [
        "#!/usr/bin/env bash",
        `printf 'AGY_SANDBOX_TEAM_ID=%s\\n' "\${AGY_SANDBOX_TEAM_ID-<unset>}" >> "$FAKE_DOCKER_LOG"`,
        `printf 'ARGV=%s\\n' "$*" >> "$FAKE_DOCKER_LOG"`,
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(dockerStub, 0o755);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      HOME: home,
      FAKE_DOCKER_LOG: logPath,
    };
    delete env.AGY_SANDBOX_TEAM_ID;

    const res = spawnSync(
      "bash",
      [
        RUN_SH,
        "--no-build",
        "--backend",
        "mock",
        "--team-id",
        "mockteam",
        "--run-dir",
        join(root, "run"),
        "--workspace",
        join(root, "ws"),
        "--audit-traces",
        join(root, "traces"),
      ],
      { encoding: "utf8", timeout: 20_000, env },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("agy-sandbox: backend=mock model=gemini-4-neon team=mockteam");

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toContain("AGY_SANDBOX_TEAM_ID=mockteam");
    const argvLine = lines.find((line) => line.startsWith("ARGV="));
    expect(argvLine).toBeDefined();
    expect(argvLine).toContain("compose -f");
    expect(argvLine).toContain("run --rm");
    expect(argvLine?.trimEnd().endsWith("sandbox")).toBe(true);
  }, 30_000);
});

describe("team-id path-character validation (#1230)", () => {
  test("dump.sh rejects traversal and malformed team ids before writing outside --audit-traces", () => {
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

  test("trace-agy.sh rejects traversal and malformed team ids before creating any bundle", () => {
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
});

describe("trace-agy.sh --state-dir registration (#1231)", () => {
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
});

describe("trace-agy.sh TRACE_* evidence env scrubbing (#1232)", () => {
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

const PROBE_HEADERS: Record<string, string> = {
  Authorization: "Bearer SECRET_A1",
  "Proxy-Authorization": "Basic SECRET_P2",
  "X-Api-Key": "SECRET_XK3",
  "X-Goog-Api-Key": "SECRET_G4",
  "Api-Key": "SECRET_AK5",
  Cookie: "session=SECRET_C6",
  "Set-Cookie": "sid=SECRET_SC7",
  "X-Trace": "keep-me",
};

const HEADER_PROBE_SCRIPT = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
backend = os.environ["PROBE_BACKEND"]
headers = json.loads(os.environ["PROBE_HEADERS"])
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "requests.jsonl")
    upstream = None
    if backend == "mock_gateway":
        import mock_gateway
        state = mock_gateway.ScenarioState(
            {"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]}
        )
        server = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, state, log)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        path = "/v1beta/models"
    else:
        import alias_proxy
        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_GET(self):
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        state = alias_proxy.ProxyState(
            f"http://127.0.0.1:{upstream.server_address[1]}", {}, "k", log
        )
        server = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, state)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        path = "/v1beta/models/gemini-4-neon"
    try:
        c = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
        c.request("GET", path, headers=headers)
        r = c.getresponse()
        r.read()
        status = r.status
        c.close()
    finally:
        server.shutdown()
        server.server_close()
        if upstream is not None:
            upstream.shutdown()
            upstream.server_close()
    raw = open(log, encoding="utf-8").read()
    entry = json.loads(raw.splitlines()[0])
    lowered = {k.lower(): v for k, v in entry["headers"].items()}
    print(json.dumps({"status": status, "raw": raw, "headers": lowered}))
`;

interface HeaderProbeResult {
  status: number;
  raw: string;
  headers: Record<string, string>;
}

function runHeaderProbe(backend: "mock_gateway" | "alias_proxy"): HeaderProbeResult {
  const res = runPython(HEADER_PROBE_SCRIPT, {
    PROBE_BACKEND: backend,
    PROBE_HEADERS: JSON.stringify(PROBE_HEADERS),
  });
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as HeaderProbeResult;
}

describe("sandbox header redaction allowlist (#1233)", () => {
  for (const backend of ["mock_gateway", "alias_proxy"] as const) {
    test(`${backend}.py log-redacts the full header allowlist including cookie/set-cookie/api-key`, () => {
      const data = runHeaderProbe(backend);
      expect(data.status).toBe(200);
      for (const [name, value] of Object.entries(PROBE_HEADERS)) {
        if (name === "X-Trace") continue;
        expect(data.raw, name).not.toContain(value);
        expect(data.headers[name.toLowerCase()], name).toBe("[REDACTED]");
      }
      expect(data.headers["x-trace"]).toBe("keep-me");
      expect(data.raw).toContain("keep-me");
    }, 30_000);
  }
});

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
}

function stubAgy(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf '1.6.4\\n'",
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

function createTraceFixture(stubBody: string): TraceFixture {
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
  writeFileSync(stubPath, stubAgy(stubBody));
  chmodSync(stubPath, 0o755);
  const markerPath = join(root, "agy-invoked.marker");
  return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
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
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    spawned: existsSync(fixture.markerPath),
  };
}

function bundlesFor(fixture: TraceFixture, teamId: string): string[] {
  const teamDir = join(fixture.auditedRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}
