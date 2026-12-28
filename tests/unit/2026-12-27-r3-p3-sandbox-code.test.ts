import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27-r3, cluster `p3-sandbox-code`:
 * - #1155: dump.sh temp archive/digest paths must not follow planted symlinks.
 * - #1206: concurrent same-second default dumps allocate distinct names.
 * - #1211: compose passes AGY_VERSION/AGY_SHA256 build args; --no-build never builds.
 * - #1214: mock_gateway routes are matched exactly (no slash normalization or colon chains).
 * - #1215: mock_gateway startup validates nested parts[].functionCall/text shapes.
 * - #1216: alias_proxy maps GET /v1beta/models/<id> paths too.
 * - #1217: dump.sh excludes pre-existing output/.sha256 from the archived workspace.
 * - #1223: redaction splits semicolon-delimited credential query params.
 * - #1226: mock_gateway rejects unlisted model ids on GenAI inference routes.
 * - #1227: alias_proxy decodes and forwards chunked request bodies.
 * - #1269: alias_proxy treats SSE Content-Type case-insensitively.
 * - #1278: alias_proxy strips client credential headers before forwarding.
 * - #1279: alias_proxy records in-flight requests before upstream response.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const RUN_SH = join(SANDBOX_DIR, "run.sh");
const COMPOSE_YAML = join(SANDBOX_DIR, "compose.yaml");
const NOBUILD_YAML = join(SANDBOX_DIR, "compose.nobuild.yaml");
const PYTHON = "python3";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r3-p3-sandbox-${label}-`));
  tempRoots.push(root);
  return root;
}

function runPython(
  script: string,
  env: Record<string, string | undefined> = {},
  timeout = 60_000,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(PYTHON, ["-c", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout,
    env: { ...process.env, SANDBOX_DIR, ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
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

function tarMembers(archive: string): string[] {
  const res = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim().split("\n");
}

describe("#1155 dump.sh temp paths resist planted symlinks", () => {
  test("planted ${OUTPUT}.tmp.<pid> and .sha256.tmp.<pid> symlinks do not redirect writes", () => {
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

    const realPython = spawnSync(PYTHON, ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    }).stdout.trim();
    const shim = join(shimDir, "python3");
    writeFileSync(
      shim,
      [
        "#!/bin/sh",
        'case "$*" in *interactive-dump.meta.json*) sleep 1.2 ;; esac',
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
PATH="$SHIM_DIR:$PATH" bash "$DUMP_SH" --run-dir "$RUN_DIR" --team-id team-03 --audit-traces "$TRACES" --output "$OUT" >"$TRACES/dump.out" 2>"$TRACES/dump.err" &
pid=$!
sleep 0.25
ln -sfn "$VICTIM_TAR" "\${OUT}.tmp.\${pid}"
ln -sfn "$VICTIM_SHA" "\${OUT}.sha256.tmp.\${pid}"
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
    ]);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout.trim()).toBe("dump_rc=0");
    expect(readFileSync(victimTar, "utf8")).toBe("VICTIM_ORIGINAL_A\n");
    expect(readFileSync(victimSha, "utf8")).toBe("VICTIM_ORIGINAL_B\n");
    expect(existsSync(out)).toBe(true);
    expect(lstatSync(out).isSymbolicLink()).toBe(false);
    expect(tarMembers(out)).toContain("interactive-dump.meta.json");
  });
});

describe("#1206 same-second default dumps do not overwrite each other", () => {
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
});

describe("#1217 dump.sh excludes previous output and digest from archived workspace", () => {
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

  test("re-run with --output inside custom --workspace does not nest prior archive/.sha256", () => {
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
    expect(existsSync(`${out}.sha256`)).toBe(true);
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
});

describe("#1211 compose build args and --no-build behavior", () => {
  test("compose passes AGY_VERSION/AGY_SHA256 build args and ships a no-build override", () => {
    const compose = readFileSync(COMPOSE_YAML, "utf8");
    expect(compose).toMatch(
      /build:\s*\n\s+context:\s*\.\s*\n\s+dockerfile:\s*Dockerfile\s*\n\s+args:\s*\n\s+AGY_VERSION:\s*\$\{AGY_VERSION:-1\.6\.4\}\s*\n\s+AGY_SHA256:\s*\$\{AGY_SHA256:-043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9\}/,
    );
    const nobuild = readFileSync(NOBUILD_YAML, "utf8");
    expect(nobuild).toContain("sandbox:");
    expect(nobuild).toContain("sandbox-magpie:");
    expect((nobuild.match(/build: !reset null/g) ?? []).length).toBe(2);
  });

  test("run.sh --no-build uses the no-build override, never calls build, and exports pin overrides", () => {
    const root = makeTemp("run1211");
    const binDir = join(root, "bin");
    const home = join(root, "home");
    const logPath = join(root, "docker.log");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const dockerStub = join(binDir, "docker");
    writeFileSync(
      dockerStub,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf \'CALL %s\\n\' "$*" >> "$FAKE_DOCKER_LOG"',
        'printf \'ENV AGY_VERSION=%s AGY_SHA256=%s\\n\' "${AGY_VERSION-}" "${AGY_SHA256-}" >> "$FAKE_DOCKER_LOG"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(dockerStub, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HOME: home,
      FAKE_DOCKER_LOG: logPath,
      AGY_VERSION: "1.6.5",
      AGY_SHA256: "deadbeef",
    };
    delete env.AGY_SANDBOX_MAGPIE_KEY;
    const res = spawnSync(
      "bash",
      [
        RUN_SH,
        "--no-build",
        "--backend",
        "mock",
        "--team-id",
        "team-08",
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
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const call = lines.find((line) => line.startsWith("CALL ")) ?? "";
    const envLine = lines.find((line) => line.startsWith("ENV ")) ?? "";
    expect(call).toContain("compose -f");
    expect(call).toContain("compose.nobuild.yaml");
    expect(call).toContain("run --rm");
    expect(call).toContain("--pull never");
    expect(call).not.toContain(" build ");
    expect(call.trim().endsWith("sandbox")).toBe(true);
    expect(envLine).toBe("ENV AGY_VERSION=1.6.5 AGY_SHA256=deadbeef");

    writeFileSync(logPath, "");
    const envDefault: NodeJS.ProcessEnv = { ...env };
    delete envDefault.AGY_VERSION;
    delete envDefault.AGY_SHA256;
    const resDefault = spawnSync(
      "bash",
      [
        RUN_SH,
        "--no-build",
        "--backend",
        "mock",
        "--run-dir",
        join(root, "run2"),
        "--workspace",
        join(root, "ws2"),
        "--audit-traces",
        join(root, "traces"),
      ],
      { encoding: "utf8", timeout: 20_000, env: envDefault },
    );
    expect(resDefault.status, `${resDefault.stdout}\n${resDefault.stderr}`).toBe(0);
    const defaultEnvLine =
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .find((line) => line.startsWith("ENV ")) ?? "";
    expect(defaultEnvLine).toBe(
      "ENV AGY_VERSION=1.6.4 AGY_SHA256=043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9",
    );
  });
});

describe("#1214 mock_gateway exact route matching", () => {
  test("trailing/double slash GET and colon-chained POST return 404 without consuming responses", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "RESP0"}, {"text": "RESP1"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    def req(method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        data = json.dumps(body).encode() if body is not None else None
        c.request(method, path, body=data, headers={"Content-Type": "application/json"})
        r = c.getresponse()
        raw = r.read().decode("utf-8")
        status = r.status
        c.close()
        return status, raw
    results = []
    try:
        results.append(["get_trailing", *req("GET", "/v1beta/models/gemini-4-neon/")])
        results.append(["get_double_slash", *req("GET", "/v1beta/models//gemini-4-neon")])
        results.append(["get_extra", *req("GET", "/v1beta/models/gemini-4-neon/extra")])
        results.append(["get_valid", *req("GET", "/v1beta/models/gemini-4-neon?alt=json")])
        results.append(["get_list", *req("GET", "/v1beta/models")])
        results.append(["post_colon_chain", *req("POST", "/v1beta/models/gemini-4-neon:countTokens:generateContent", {"contents": []})])
        results.append(["post_trailing_extra", *req("POST", "/v1beta/models/gemini-4-neon:generateContent/extra", {"contents": []})])
        idx_before = st.inference_index
        valid_status, valid_raw = req("POST", "/v1beta/models/gemini-4-neon:generateContent", {"contents": []})
        idx_after = st.inference_index
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "results": [(name, status) for name, status, _ in results],
        "valid_status": valid_status,
        "valid_text": json.loads(valid_raw)["candidates"][0]["content"]["parts"][0]["text"],
        "idx_before": idx_before,
        "idx_after": idx_after,
        "inference": [e for e in entries if e.get("kind") == "inference"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<[string, number]>;
      valid_status: number;
      valid_text: string;
      idx_before: number;
      idx_after: number;
      inference: Array<{ model: string; response_index: number }>;
    };
    expect(data.results).toEqual([
      ["get_trailing", 404],
      ["get_double_slash", 404],
      ["get_extra", 404],
      ["get_valid", 200],
      ["get_list", 200],
      ["post_colon_chain", 404],
      ["post_trailing_extra", 404],
    ]);
    expect(data.idx_before).toBe(0);
    expect(data.valid_status).toBe(200);
    expect(data.valid_text).toBe("RESP0");
    expect(data.idx_after).toBe(1);
    expect(data.inference).toHaveLength(1);
    expect(data.inference[0]?.response_index).toBe(0);
  });
});

describe("#1215 mock_gateway startup validation covers nested parts", () => {
  test("malformed nested functionCall and non-string text raise ValueError at startup", () => {
    const py = `
import json, os, sys, tempfile
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

bad_cases = {
    "nested_functionCall_string": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": "oops"}]}]},
    "nested_part_text_number": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"text": 123}]}]},
    "nested_functionCall_missing_name": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": {"args": {}}}]}]},
    "nested_functionCall_non_object_args": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": {"name": "f", "args": []}}]}]},
    "top_level_text_number": {"models": ["gemini-4-neon"], "responses": [{"text": 123}]},
}
results = {}
with tempfile.TemporaryDirectory() as td:
    for name, payload in bad_cases.items():
        path = os.path.join(td, name + ".json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        try:
            mock_gateway.load_scenario(path)
            results[name] = "accepted"
        except ValueError as exc:
            results[name] = "ValueError: " + str(exc)
    good = os.path.join(td, "good.json")
    with open(good, "w", encoding="utf-8") as fh:
        json.dump({
            "models": ["gemini-4-neon"],
            "responses": [
                {"parts": [{"functionCall": {"name": "invoke_subagent", "args": {"TypeName": "teamwork"}}}]},
                {"parts": [{"text": "ok"}]},
                {"text": "plain"},
            ],
            "fallback": {"text": "fb"},
        }, fh)
    try:
        mock_gateway.load_scenario(good)
        results["good"] = "accepted"
    except Exception as exc:
        results["good"] = type(exc).__name__ + ": " + str(exc)
print(json.dumps(results))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<string, string>;
    for (const name of [
      "nested_functionCall_string",
      "nested_part_text_number",
      "nested_functionCall_missing_name",
      "nested_functionCall_non_object_args",
      "top_level_text_number",
    ]) {
      expect(data[name], name).toMatch(/^ValueError:/);
    }
    expect(data.good).toBe("accepted");
  });
});

describe("#1216 alias_proxy maps GET /v1beta/models/<id> paths", () => {
  test("GET model-info paths and colon inference paths are all mapped and logged", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

seen = []
class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        seen.append(("GET", self.path))
        data = b'{"name":"models/group/agy-teamwork"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        seen.append(("POST", self.path))
        data = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=u.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    statuses = []
    for method, path in [
        ("GET", "/v1beta/models/gemini-4-neon?alt=json"),
        ("GET", "/v1beta/models/gemini-4-neon/"),
        ("POST", "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"),
        ("POST", "/v1beta/models/gemini-4-neon:countTokens"),
    ]:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request(method, path, body=(b"{}" if method == "POST" else None), headers={"Content-Type": "application/json"})
        r = c.getresponse()
        r.read()
        statuses.append(r.status)
        c.close()
    p.shutdown()
    p.server_close()
    u.shutdown()
    u.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({"seen": seen, "statuses": statuses, "entries": entries}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      seen: Array<[string, string]>;
      statuses: number[];
      entries: Array<{
        method: string;
        path: string;
        upstream_path: string;
        original_model: string | null;
        mapped_model: string | null;
      }>;
    };
    expect(data.statuses).toEqual([200, 200, 200, 200]);
    expect(data.seen).toEqual([
      ["GET", "/v1beta/models/group/agy-teamwork?alt=json"],
      ["GET", "/v1beta/models/group/agy-teamwork/"],
      ["POST", "/v1beta/models/group/agy-teamwork:streamGenerateContent?alt=sse"],
      ["POST", "/v1beta/models/group/agy-teamwork:countTokens"],
    ]);
    expect(data.entries).toHaveLength(4);
    for (const entry of data.entries) {
      expect(entry.original_model).toBe("gemini-4-neon");
      expect(entry.mapped_model).toBe("group/agy-teamwork");
      expect(entry.upstream_path).toContain("/v1beta/models/group/agy-teamwork");
    }
    expect(data.entries[0]?.upstream_path).toBe("/v1beta/models/group/agy-teamwork?alt=json");
    expect(data.entries[1]?.upstream_path).toBe("/v1beta/models/group/agy-teamwork/");
  });
});

describe("#1223 semicolon-delimited query params are redacted", () => {
  test("helper, mock_gateway JSONL/stderr/404, and alias_proxy JSONL/stderr leak no semicolon secret", () => {
    const py = `
import contextlib, http.client, http.server, io, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy, mock_gateway
from redaction import redact_log_line, redact_path_query

direct = {
    "path": redact_path_query("/v1beta/models/m:generateContent?alt=json;key=SEMI_SECRET"),
    "path2": redact_path_query("/v1beta/models/m:generateContent?alt=json;api_key=SEMI_SECRET2"),
    "line": redact_log_line('127.0.0.1 "POST /v1beta/models/m:generateContent?alt=json;key=SEMI_SECRET HTTP/1.1" 200 -'),
}

class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        data = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=u.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    mock_log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    m = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, mock_log)
    threading.Thread(target=m.serve_forever, daemon=True).start()
    proxy_log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", proxy_log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    err_buf = io.StringIO()
    bodies = {}
    try:
        with contextlib.redirect_stderr(err_buf):
            for name, port, path in [
                ("mock", m.server_address[1], "/v1/models?alt=json;key=LIVE_MOCK_SECRET"),
                ("mock404", m.server_address[1], "/nope?alt=json;key=LIVE_404_SECRET"),
                ("alias", p.server_address[1], "/v1beta/models/gemini-4-neon?alt=json;api_key=LIVE_ALIAS_SECRET"),
            ]:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                c.request("GET", path)
                r = c.getresponse()
                bodies[name] = r.read().decode("utf-8")
                c.close()
    finally:
        m.shutdown(); m.server_close()
        p.shutdown(); p.server_close()
        u.shutdown(); u.server_close()
    mock_raw = open(mock_log, encoding="utf-8").read()
    proxy_raw = open(proxy_log, encoding="utf-8").read()
    stderr = err_buf.getvalue()
    print(json.dumps({
        "direct": direct,
        "mock_raw": mock_raw,
        "proxy_raw": proxy_raw,
        "stderr": stderr,
        "bodies": bodies,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      direct: { path: string; path2: string; line: string };
      mock_raw: string;
      proxy_raw: string;
      stderr: string;
      bodies: Record<string, string>;
    };
    for (const output of [data.direct.path, data.direct.path2, data.direct.line]) {
      expect(output).not.toContain("SEMI_SECRET");
      expect(output).toContain("[REDACTED]");
    }
    expect(data.direct.path).toContain("alt=json");
    const allLive = [
      data.mock_raw,
      data.proxy_raw,
      data.stderr,
      data.bodies.mock ?? "",
      data.bodies.mock404 ?? "",
      data.bodies.alias ?? "",
    ].join("\n");
    for (const secret of ["LIVE_MOCK_SECRET", "LIVE_404_SECRET", "LIVE_ALIAS_SECRET"]) {
      expect(allLive).not.toContain(secret);
    }
    expect(data.mock_raw).toContain("[REDACTED]");
    expect(data.proxy_raw).toContain("[REDACTED]");
  });
});

describe("#1226 mock_gateway rejects unlisted models on GenAI routes", () => {
  test("unlisted model inference returns 404 without consuming scripted responses or counting", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({
        "models": ["gemini-4-neon"],
        "responses": [{"text": "RESP0"}, {"text": "RESP1"}],
    })
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    def req(method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        data = json.dumps(body).encode() if body is not None else None
        c.request(method, path, body=data, headers={"Content-Type": "application/json"})
        r = c.getresponse()
        raw = r.read().decode("utf-8")
        status = r.status
        c.close()
        return status, raw
    try:
        health_before = json.loads(req("GET", "/healthz")[1])
        get_evil_status = req("GET", "/v1beta/models/evil-model")[0]
        evil_gen_status, evil_gen_body = req("POST", "/v1beta/models/evil-model:generateContent", {"contents": []})
        evil_stream_status = req("POST", "/v1beta/models/evil-model:streamGenerateContent?alt=sse", {"contents": []})[0]
        evil_count_status = req("POST", "/v1beta/models/evil-model:countTokens", {"contents": []})[0]
        idx_after_evil = st.inference_index
        health_after_evil = json.loads(req("GET", "/healthz")[1])
        valid_status, valid_body = req("POST", "/v1beta/models/gemini-4-neon:generateContent", {"contents": []})
        health_after_valid = json.loads(req("GET", "/healthz")[1])
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "health_before": health_before,
        "get_evil_status": get_evil_status,
        "evil_gen_status": evil_gen_status,
        "evil_gen_body": evil_gen_body,
        "evil_stream_status": evil_stream_status,
        "evil_count_status": evil_count_status,
        "idx_after_evil": idx_after_evil,
        "health_after_evil": health_after_evil,
        "valid_status": valid_status,
        "valid_text": json.loads(valid_body)["candidates"][0]["content"]["parts"][0]["text"],
        "health_after_valid": health_after_valid,
        "inference": [e for e in entries if e.get("kind") == "inference"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      health_before: { inference_requests: number };
      get_evil_status: number;
      evil_gen_status: number;
      evil_gen_body: string;
      evil_stream_status: number;
      evil_count_status: number;
      idx_after_evil: number;
      health_after_evil: { inference_requests: number };
      valid_status: number;
      valid_text: string;
      health_after_valid: { inference_requests: number };
      inference: Array<{ model: string; response_index: number }>;
    };
    expect(data.health_before.inference_requests).toBe(0);
    expect(data.get_evil_status).toBe(404);
    expect(data.evil_gen_status).toBe(404);
    expect(data.evil_gen_body).toContain("unknown model");
    expect(data.evil_stream_status).toBe(404);
    expect(data.evil_count_status).toBe(404);
    expect(data.idx_after_evil).toBe(0);
    expect(data.health_after_evil.inference_requests).toBe(0);
    expect(data.valid_status).toBe(200);
    expect(data.valid_text).toBe("RESP0");
    expect(data.health_after_valid.inference_requests).toBe(1);
    expect(data.inference).toHaveLength(1);
    expect(data.inference[0]).toMatchObject({ model: "gemini-4-neon", response_index: 0 });
  });
});

describe("#1227 alias_proxy decodes chunked request bodies", () => {
  test("chunked POST body reaches upstream with Content-Length and is logged parsed", () => {
    const py = `
import json, os, socket, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

up = socket.socket()
up.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
up.bind(("127.0.0.1", 0))
up.listen(1)
up_port = up.getsockname()[1]
captured = {}

def upstream():
    conn, _ = up.accept()
    conn.settimeout(2)
    buf = b""
    while b"\\r\\n\\r\\n" not in buf:
        d = conn.recv(4096)
        if not d:
            break
        buf += d
    head, _, rest = buf.partition(b"\\r\\n\\r\\n")
    captured["head"] = head.decode("utf-8", "replace")
    captured["body"] = rest
    conn.settimeout(0.4)
    try:
        while True:
            d = conn.recv(65536)
            if not d:
                break
            captured["body"] += d
    except socket.timeout:
        pass
    body = b'{"ok":true}'
    conn.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: " + str(len(body)).encode() + b"\\r\\nConnection: close\\r\\n\\r\\n" + body)
    conn.close()

t = threading.Thread(target=upstream, daemon=True)
t.start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{up_port}", {"gemini-4-neon": "group/agy-teamwork"}, "", log)
    srv = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]
    payload = json.dumps({"hello": "chunked"}).encode()
    req = (
        f"POST /v1beta/models/gemini-4-neon:streamGenerateContent HTTP/1.1\\r\\n"
        f"Host: 127.0.0.1:{port}\\r\\nContent-Type: application/json\\r\\n"
        f"Transfer-Encoding: chunked\\r\\n\\r\\n"
    ).encode() + f"{len(payload):x}\\r\\n".encode() + payload + b"\\r\\n0\\r\\n\\r\\n"
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    s.sendall(req)
    s.settimeout(3)
    resp = b""
    try:
        while True:
            d = s.recv(4096)
            if not d:
                break
            resp += d
    except socket.timeout:
        pass
    s.close()
    t.join(timeout=3)
    time.sleep(0.05)
    srv.shutdown()
    srv.server_close()
    up.close()
    entry = json.loads(open(log, encoding="utf-8").read().splitlines()[0])
    print(json.dumps({
        "status_line": resp.split(b"\\r\\n", 1)[0].decode(),
        "upstream_head": captured.get("head", ""),
        "upstream_body": captured.get("body", b"").decode("utf-8", "replace"),
        "log_body": entry.get("body"),
        "log_path": entry.get("path"),
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status_line: string;
      upstream_head: string;
      upstream_body: string;
      log_body: unknown;
      log_path: string;
    };
    expect(data.status_line).toBe("HTTP/1.1 200 OK");
    const head = data.upstream_head.toLowerCase();
    expect(head).not.toContain("transfer-encoding: chunked");
    expect(head).toContain("content-length:");
    expect(JSON.parse(data.upstream_body)).toEqual({ hello: "chunked" });
    expect(data.log_body).toEqual({ hello: "chunked" });
    expect(data.log_path).toBe("/v1beta/models/gemini-4-neon:streamGenerateContent");
  });
});

describe("#1269 alias_proxy SSE Content-Type is case-insensitive", () => {
  test("mixed-case Text/Event-Stream streams first event before upstream EOF", () => {
    const py = `
import http.client, http.server, json, os, socket, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

class SSEUpstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(200)
        self.send_header("Content-Type", self.server.content_type)
        self.end_headers()
        try:
            self.wfile.write(b"data: one\\n\\n")
            self.wfile.flush()
            time.sleep(0.8)
            self.wfile.write(b"data: two\\n\\n")
            self.wfile.flush()
        except OSError:
            pass

def run_case(content_type):
    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
    u.content_type = content_type
    threading.Thread(target=u.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory() as td:
        log = os.path.join(td, "proxy.jsonl")
        ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
        p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
        threading.Thread(target=p.serve_forever, daemon=True).start()
        port = p.server_address[1]
        body = b"{}"
        req = (
            f"POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\\r\\n"
            f"Host: 127.0.0.1:{port}\\r\\nContent-Type: application/json\\r\\n"
            f"Content-Length: {len(body)}\\r\\n\\r\\n"
        ).encode() + body
        s = socket.create_connection(("127.0.0.1", port), timeout=5)
        start = time.monotonic()
        s.sendall(req)
        s.settimeout(2)
        data = b""
        first_at = None
        while True:
            try:
                chunk = s.recv(4096)
            except socket.timeout:
                break
            if not chunk:
                break
            data += chunk
            if first_at is None and b"data: one" in data:
                first_at = time.monotonic() - start
        total = time.monotonic() - start
        s.close()
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
        return {"first_at": first_at, "total": total, "body": data.decode("utf-8", "replace")}

result = {
    "lower": run_case("text/event-stream"),
    "upper": run_case("Text/Event-Stream"),
}
print(json.dumps(result))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      lower: { first_at: number | null; body: string };
      upper: { first_at: number | null; body: string };
    };
    expect(data.lower.first_at).not.toBeNull();
    expect(data.upper.first_at).not.toBeNull();
    expect(data.lower.first_at ?? 99).toBeLessThan(0.4);
    expect(data.upper.first_at ?? 99).toBeLessThan(0.4);
    expect(data.lower.body).toContain("data: one");
    expect(data.upper.body).toContain("data: one");
    expect(data.upper.body).toContain("data: two");
  });
});

describe("#1278 alias_proxy strips client credential headers", () => {
  test("upstream sees only injected bearer auth, never client api-key/cookie/proxy-auth headers", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

seen = {}
class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        seen.update({k.lower(): v for k, v in self.headers.items()})
        data = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=u.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "real-upstream-key", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
    c.request(
        "POST",
        "/v1beta/models/gemini-4-neon:generateContent",
        body=b'{"contents":[]}',
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer client-token",
            "X-Goog-Api-Key": "client-goog-key",
            "X-Api-Key": "client-x-api-key",
            "Api-Key": "client-api-key",
            "Proxy-Authorization": "Basic Y2xpZW50OnNlY3JldA==",
            "Cookie": "session=client-cookie",
        },
    )
    r = c.getresponse()
    r.read()
    status = r.status
    c.close()
    p.shutdown()
    p.server_close()
    u.shutdown()
    u.server_close()
    entry = json.loads(open(log, encoding="utf-8").read().splitlines()[0])
    print(json.dumps({"status": status, "seen": seen, "logged_headers": entry.get("headers", {})}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      seen: Record<string, string>;
      logged_headers: Record<string, string>;
    };
    expect(data.status).toBe(200);
    expect(data.seen.authorization).toBe("Bearer real-upstream-key");
    expect(data.seen["x-goog-api-key"]).toBeUndefined();
    expect(data.seen["x-api-key"]).toBeUndefined();
    expect(data.seen["api-key"]).toBeUndefined();
    expect(data.seen["proxy-authorization"]).toBeUndefined();
    expect(data.seen.cookie).toBeUndefined();
    expect(data.seen["content-type"]).toBe("application/json");
    for (const key of [
      "Authorization",
      "X-Goog-Api-Key",
      "X-Api-Key",
      "Api-Key",
      "Proxy-Authorization",
      "Cookie",
    ]) {
      expect(data.logged_headers[key]).toBe("[REDACTED]");
    }
  });
});

describe("#1279 alias_proxy persists in-flight requests before bundle capture", () => {
  test("in-flight upstream request is on disk before proxy shutdown/SIGTERM and not duplicated", () => {
    const py = `
import http.server, json, os, socket, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

class SlowUpstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        time.sleep(1.2)
        try:
            data = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlowUpstream)
threading.Thread(target=u.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    port = p.server_address[1]
    body = b'{"contents":[{"parts":[{"text":"timed out"}]}]}'
    req = (
        f"POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\\r\\n"
        f"Host: 127.0.0.1:{port}\\r\\nContent-Type: application/json\\r\\n"
        f"Content-Length: {len(body)}\\r\\n\\r\\n"
    ).encode() + body
    s = socket.create_connection(("127.0.0.1", port), timeout=0.4)
    s.sendall(req)
    timed_out = False
    try:
        s.recv(1024)
    except socket.timeout:
        timed_out = True
    s.close()
    time.sleep(0.15)
    exists_before = os.path.exists(log)
    raw_before = open(log, encoding="utf-8").read() if exists_before else ""
    entries_before = [json.loads(line) for line in raw_before.splitlines() if line.strip()]
    p.shutdown()
    p.server_close()
    u.shutdown()
    u.server_close()
    raw_after = open(log, encoding="utf-8").read() if os.path.exists(log) else ""
    entries_after = [json.loads(line) for line in raw_after.splitlines() if line.strip()]
    print(json.dumps({
        "timed_out": timed_out,
        "exists_before": exists_before,
        "entries_before": entries_before,
        "entries_after": entries_after,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      timed_out: boolean;
      exists_before: boolean;
      entries_before: Array<{
        seq: number;
        path: string;
        original_model: string;
        mapped_model: string;
        body: unknown;
      }>;
      entries_after: Array<{ seq: number; path: string }>;
    };
    expect(data.timed_out).toBe(true);
    expect(data.exists_before).toBe(true);
    expect(data.entries_before).toHaveLength(1);
    expect(data.entries_before[0]?.seq).toBe(1);
    expect(data.entries_before[0]?.path).toBe(
      "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    );
    expect(data.entries_before[0]?.original_model).toBe("gemini-4-neon");
    expect(data.entries_before[0]?.mapped_model).toBe("group/agy-teamwork");
    expect(data.entries_before[0]?.body).toEqual({
      contents: [{ parts: [{ text: "timed out" }] }],
    });
    expect(data.entries_after).toHaveLength(1);
    expect(data.entries_after[0]?.seq).toBe(1);
  });
});
