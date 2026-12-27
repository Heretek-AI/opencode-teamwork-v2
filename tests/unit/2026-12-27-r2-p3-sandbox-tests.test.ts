import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27-r2, cluster `p3-sandbox-tests`:
 * - #1036: mock_gateway.py / alias_proxy.py JSONL log writes must be mutually
 *   excluded by state.lock (behavioral overlap probe fails for no-op locks).
 * - #1037: both backends must redact every base credential query parameter
 *   (containment only: extra keys added by hardening stay green).
 * - #1039: dump.sh --skip-workspace omits workspace/ while keeping home/meta.
 * - #1040: dump.sh .sha256 sidecar digest matches the archive bytes.
 * - #1043: run.sh rejects invalid --backend (exit 64, before docker) and
 *   dispatches valid mock/magpie backends to the expected compose service.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const RUN_SH = join(SANDBOX_DIR, "run.sh");

const REQUIRED_QUERY_KEYS = [
  "key",
  "api_key",
  "api-key",
  "apikey",
  "access_token",
  "token",
  "auth",
  "secret",
  "x-goog-api-key",
  "client_secret",
];

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r2-p3-sandbox-tests-${label}-`));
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

function makeFakeDocker(root: string): { binDir: string; logPath: string } {
  const binDir = join(root, "bin");
  const logPath = join(root, "docker-calls.log");
  mkdirSync(binDir, { recursive: true });
  const dockerStub = join(binDir, "docker");
  writeFileSync(
    dockerStub,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'printf \'%s\\n\' "$*" >> "$FAKE_DOCKER_LOG"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(dockerStub, 0o755);
  return { binDir, logPath };
}

function sandboxEnv(binDir: string, logPath: string, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    FAKE_DOCKER_LOG: logPath,
    HOME: home,
  };
  delete env.AGY_SANDBOX_MAGPIE_KEY;
  return env;
}

function tarMembers(archive: string): string[] {
  const res = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim().split("\n");
}

describe("JSONL log serialization lock behavioral coverage (#1036)", () => {
  test(
    "mock_gateway.py serializes concurrent append_log writes under state.lock",
    () => {
      const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

real_open = open
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    cond = threading.Condition()
    state = {"active": 0, "overlap": False}

    class TrackedHandle:
        def __init__(self, handle):
            self._handle = handle
        def __enter__(self):
            self._handle.__enter__()
            return self
        def __exit__(self, *exc):
            return self._handle.__exit__(*exc)
        def write(self, data):
            with cond:
                state["active"] += 1
                if state["active"] > 1:
                    state["overlap"] = True
                    cond.notify_all()
                else:
                    cond.wait(timeout=0.35)
            try:
                return self._handle.write(data)
            finally:
                with cond:
                    state["active"] -= 1
                    cond.notify_all()

    def tracked_open(file, mode="r", *args, **kwargs):
        handle = real_open(file, mode, *args, **kwargs)
        if os.path.abspath(file) == os.path.abspath(log) and "a" in mode:
            return TrackedHandle(handle)
        return handle

    mock_gateway.open = tracked_open
    errors = []
    barrier = threading.Barrier(8)

    def worker(idx):
        try:
            barrier.wait(timeout=10)
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
            c.request("GET", f"/v1beta/models/gemini-4-neon?key=SECRET_{idx}&n={idx}")
            r = c.getresponse()
            r.read()
            assert r.status == 200, f"expected 200 got {r.status}"
            c.close()
        except Exception as exc:
            errors.append(str(exc))

    try:
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=20)
    finally:
        mock_gateway.open = real_open
        srv.shutdown()
        srv.server_close()

    entries = [json.loads(line) for line in real_open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({"overlap": state["overlap"], "errors": errors, "count": len(entries)}))
`;
      const res = runPython(py);
      expect(res.status, res.stderr).toBe(0);
      const data = JSON.parse(res.stdout) as {
        overlap: boolean;
        errors: string[];
        count: number;
      };
      expect(data.errors).toEqual([]);
      expect(data.count).toBe(8);
      expect(data.overlap).toBe(false);
    },
    45_000,
  );

  test(
    "alias_proxy.py serializes concurrent append_log writes under state.lock",
    () => {
      const py = `
import json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

real_open = open
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState("http://127.0.0.1:1", {}, "k", log)
    entries = []
    for i in range(8):
        entry = {"seq": ps.next_seq(), "path": f"/x?key=S{i}", "upstream_path": f"/x?key=S{i}"}
        ps.register_pending_log(entry)
        entries.append(entry)

    cond = threading.Condition()
    state = {"active": 0, "overlap": False}

    class TrackedHandle:
        def __init__(self, handle):
            self._handle = handle
        def __enter__(self):
            self._handle.__enter__()
            return self
        def __exit__(self, *exc):
            return self._handle.__exit__(*exc)
        def write(self, data):
            with cond:
                state["active"] += 1
                if state["active"] > 1:
                    state["overlap"] = True
                    cond.notify_all()
                else:
                    cond.wait(timeout=0.35)
            try:
                return self._handle.write(data)
            finally:
                with cond:
                    state["active"] -= 1
                    cond.notify_all()

    def tracked_open(file, mode="r", *args, **kwargs):
        handle = real_open(file, mode, *args, **kwargs)
        if os.path.abspath(file) == os.path.abspath(log) and "a" in mode:
            return TrackedHandle(handle)
        return handle

    alias_proxy.open = tracked_open
    errors = []
    barrier = threading.Barrier(8)

    def worker(entry):
        try:
            barrier.wait(timeout=10)
            ps.finish_pending_log(entry)
        except Exception as exc:
            errors.append(str(exc))

    try:
        threads = [threading.Thread(target=worker, args=(e,)) for e in entries]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=20)
    finally:
        alias_proxy.open = real_open

    lines = [line for line in real_open(log, encoding="utf-8") if line.strip()]
    parsed = [json.loads(line) for line in lines]
    print(json.dumps({
        "overlap": state["overlap"],
        "errors": errors,
        "count": len(parsed),
        "unique_seqs": len({e["seq"] for e in parsed}),
    }))
`;
      const res = runPython(py);
      expect(res.status, res.stderr).toBe(0);
      const data = JSON.parse(res.stdout) as {
        overlap: boolean;
        errors: string[];
        count: number;
        unique_seqs: number;
      };
      expect(data.errors).toEqual([]);
      expect(data.count).toBe(8);
      expect(data.unique_seqs).toBe(8);
      expect(data.overlap).toBe(false);
    },
    45_000,
  );
});

describe("query-parameter redaction coverage (#1037)", () => {
  test("both backends' allowlists contain every required base credential key", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway, alias_proxy

keys = json.loads(os.environ["REQUIRED_KEYS"])
query = "&".join(f"{k}=VALUE_{i}_SYNTH" for i, k in enumerate(keys)) + "&alt=json"
path = "/v1beta/models/gemini-4-neon?" + query
print(json.dumps({
    "mock_set": sorted(mock_gateway.REDACTED_QUERY_PARAMS),
    "alias_set": sorted(alias_proxy.REDACTED_QUERY_PARAMS),
    "mock_redacted": mock_gateway.redact_path_query(path),
    "alias_redacted": alias_proxy.redact_path_query(path),
}))
`;
    const res = runPython(py, { REQUIRED_KEYS: JSON.stringify(REQUIRED_QUERY_KEYS) });
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      mock_set: string[];
      alias_set: string[];
      mock_redacted: string;
      alias_redacted: string;
    };
    for (const key of REQUIRED_QUERY_KEYS) {
      expect(data.mock_set, `mock_gateway missing ${key}`).toContain(key);
      expect(data.alias_set, `alias_proxy missing ${key}`).toContain(key);
      expect(data.mock_redacted, `mock_gateway did not redact ${key}`).toContain(
        `${key}=[REDACTED]`,
      );
      expect(data.alias_redacted, `alias_proxy did not redact ${key}`).toContain(
        `${key}=[REDACTED]`,
      );
    }
    expect(data.mock_redacted).toContain("alt=json");
    expect(data.mock_redacted).toBe(data.alias_redacted);
  });

  test(
    "both backends redact every required base key from JSONL logs and mock 404 bodies",
    () => {
      const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway, alias_proxy

keys = json.loads(os.environ["REQUIRED_KEYS"])
query = "&".join(f"{k}=LOG_SECRET_{i}_VALUE" for i, k in enumerate(keys)) + "&alt=json"
secrets = [f"LOG_SECRET_{i}_VALUE" for i in range(len(keys))]

with tempfile.TemporaryDirectory() as td:
    mock_log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, mock_log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
        c.request("GET", "/nope?" + query)
        r = c.getresponse()
        mock_body = r.read().decode("utf-8")
        mock_status = r.status
        c.close()
    finally:
        srv.shutdown()
        srv.server_close()
    mock_raw = open(mock_log, encoding="utf-8").read()
    mock_entry = json.loads(mock_raw.strip())

with tempfile.TemporaryDirectory() as td:
    seen = []
    class Upstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_GET(self):
            seen.append(self.path)
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    proxy_log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(
        f"http://127.0.0.1:{u.server_address[1]}",
        {"gemini-4-neon": "group/agy-teamwork"},
        "k",
        proxy_log,
    )
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=10)
        c.request("GET", "/v1beta/models/gemini-4-neon?" + query)
        r = c.getresponse()
        r.read()
        proxy_status = r.status
        c.close()
    finally:
        p.shutdown()
        u.shutdown()
        p.server_close()
        u.server_close()
    proxy_raw = open(proxy_log, encoding="utf-8").read()
    proxy_entry = json.loads(proxy_raw.strip())

print(json.dumps({
    "secrets": secrets,
    "mock_status": mock_status,
    "mock_body": mock_body,
    "mock_entry_path": mock_entry["path"],
    "mock_raw": mock_raw,
    "proxy_status": proxy_status,
    "proxy_entry": proxy_entry,
    "proxy_raw": proxy_raw,
    "seen_path": seen[0] if seen else "",
}))
`;
      const res = runPython(py, { REQUIRED_KEYS: JSON.stringify(REQUIRED_QUERY_KEYS) });
      expect(res.status, res.stderr).toBe(0);
      const data = JSON.parse(res.stdout) as {
        secrets: string[];
        mock_status: number;
        mock_body: string;
        mock_entry_path: string;
        mock_raw: string;
        proxy_status: number;
        proxy_entry: { path: string; upstream_path: string };
        proxy_raw: string;
        seen_path: string;
      };
      expect(data.mock_status).toBe(404);
      expect(data.proxy_status).toBe(200);
      for (const secret of data.secrets) {
        expect(data.mock_body, `mock 404 body leaked ${secret}`).not.toContain(secret);
        expect(data.mock_raw, `mock JSONL leaked ${secret}`).not.toContain(secret);
        expect(data.proxy_raw, `proxy JSONL leaked ${secret}`).not.toContain(secret);
      }
      for (const key of REQUIRED_QUERY_KEYS) {
        expect(data.mock_entry_path, `mock log missing redaction for ${key}`).toContain(
          `${key}=[REDACTED]`,
        );
        expect(data.proxy_entry.path, `proxy path missing redaction for ${key}`).toContain(
          `${key}=[REDACTED]`,
        );
        expect(
          data.proxy_entry.upstream_path,
          `proxy upstream_path missing redaction for ${key}`,
        ).toContain(`${key}=[REDACTED]`);
      }
      expect(data.mock_entry_path).toContain("alt=json");
      expect(data.proxy_entry.path).toContain("alt=json");
      expect(data.proxy_entry.upstream_path).toContain("alt=json");
      expect(data.seen_path).toContain("alt=json");
    },
    30_000,
  );
});

describe("dump.sh skip-workspace and checksum sidecar (#1039, #1040)", () => {
  test("--skip-workspace omits workspace/ while keeping home/ and meta (#1039)", () => {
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
  }, 30_000);

  test("writes a .sha256 sidecar whose digest matches the archive (#1040)", () => {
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
  }, 30_000);
});

describe("run.sh --backend validation and dispatch (#1043)", () => {
  test("rejects invalid or missing --backend with exit 64 before invoking docker", () => {
    const root = makeTemp("run-backend-invalid");
    const { binDir, logPath } = makeFakeDocker(root);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const env = sandboxEnv(binDir, logPath, home);

    const cases: Array<{ label: string; args: string[]; expected: string[] }> = [
      {
        label: "separate value",
        args: ["--backend", "typo", "--no-build"],
        expected: ["--backend must be 'mock' or 'magpie'", "typo"],
      },
      {
        label: "attached value",
        args: ["--backend=bogus", "--no-build"],
        expected: ["--backend must be 'mock' or 'magpie'", "bogus"],
      },
      {
        label: "missing value",
        args: ["--backend"],
        expected: ["--backend needs a value"],
      },
    ];

    for (const testCase of cases) {
      const res = spawnSync(
        "bash",
        [
          RUN_SH,
          ...testCase.args,
          ...(testCase.args.includes("--backend") &&
          testCase.args[testCase.args.length - 1] === "--backend"
            ? []
            : [
                "--run-dir",
                join(root, `run-${testCase.label.replace(/\s+/g, "-")}`),
                "--workspace",
                join(root, `ws-${testCase.label.replace(/\s+/g, "-")}`),
                "--audit-traces",
                join(root, "traces"),
              ]),
        ],
        { encoding: "utf8", timeout: 20_000, env },
      );
      expect(res.status, `${testCase.label}: ${res.stderr}`).toBe(64);
      for (const fragment of testCase.expected) {
        expect(res.stderr, testCase.label).toContain(fragment);
      }
      expect(existsSync(logPath), `${testCase.label}: docker was invoked`).toBe(false);
    }
  }, 30_000);

  test("dispatches valid mock and magpie backends to the expected compose service", () => {
    const root = makeTemp("run-backend-valid");
    const { binDir, logPath } = makeFakeDocker(root);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const env = sandboxEnv(binDir, logPath, home);

    const mockRes = spawnSync(
      "bash",
      [
        RUN_SH,
        "--no-build",
        "--backend",
        "mock",
        "--team-id",
        "mockteam",
        "--run-dir",
        join(root, "run-mock"),
        "--workspace",
        join(root, "ws-mock"),
        "--audit-traces",
        join(root, "traces"),
      ],
      { encoding: "utf8", timeout: 20_000, env },
    );
    expect(mockRes.status, `${mockRes.stdout}\n${mockRes.stderr}`).toBe(0);
    expect(mockRes.stdout).toContain("agy-sandbox: backend=mock");
    expect(mockRes.stdout).toContain("team=mockteam");
    expect(existsSync(logPath)).toBe(true);
    const mockCalls = readFileSync(logPath, "utf8").trim().split("\n");
    expect(mockCalls).toHaveLength(1);
    expect(mockCalls[0]).toContain("compose -f");
    expect(mockCalls[0]).toContain("run --rm");
    expect(mockCalls[0]).not.toContain("--profile magpie");
    expect(mockCalls[0]).not.toContain("sandbox-magpie");
    expect(mockCalls[0]?.trim().endsWith("sandbox")).toBe(true);

    writeFileSync(logPath, "");
    const magpieRes = spawnSync(
      "bash",
      [
        RUN_SH,
        "--no-build",
        "--backend=magpie",
        "--team-id",
        "magpieteam",
        "--run-dir",
        join(root, "run-magpie"),
        "--workspace",
        join(root, "ws-magpie"),
        "--audit-traces",
        join(root, "traces"),
      ],
      { encoding: "utf8", timeout: 20_000, env },
    );
    expect(magpieRes.status, `${magpieRes.stdout}\n${magpieRes.stderr}`).toBe(0);
    expect(magpieRes.stdout).toContain("agy-sandbox: backend=magpie");
    expect(magpieRes.stdout).toContain("team=magpieteam");
    const magpieCalls = readFileSync(logPath, "utf8").trim().split("\n");
    expect(magpieCalls).toHaveLength(1);
    expect(magpieCalls[0]).toContain("--profile magpie");
    expect(magpieCalls[0]).toContain("run --rm");
    expect(magpieCalls[0]?.trim().endsWith("sandbox-magpie")).toBe(true);
  }, 30_000);
});
