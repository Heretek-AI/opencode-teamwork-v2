import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27-r2, cluster `p3-sandbox-code`:
 * - #985: JSONL header redaction includes Proxy-Authorization and X-Api-Key
 *   (both mock_gateway.py and alias_proxy.py).
 * - #1033 / #1052: query-string redaction allowlists cover password,
 *   refresh_token, id_token, sig, auth_token, and bracketed key[] forms in
 *   both backends, including 404 bodies and upstream paths.
 * - #1034: mock_gateway.py matches /v1/chat/completions exactly (no prefix
 *   match, no consuming scenario responses for invalid paths).
 * - #1053: malformed scenario entries are rejected at startup and request-time
 *   ValueError is logged and returned as a JSON error response.
 * - #1003: dump.sh cache excludes are anchored to the top-level home/ dir.
 * - #1004: dump.sh metadata is per-invocation and never follows/deletes a
 *   planted symlink at the shared run-dir meta path.
 * - #1089: entrypoint wait_health verifies backend PID liveness and health
 *   service identity instead of accepting a foreign listener.
 * - #1091: run.sh interactive dump includes a custom --workspace directory
 *   under workspace/ in the archive.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const RUN_SH = join(SANDBOX_DIR, "run.sh");

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r2-p3-sandbox-${label}-`));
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
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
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

describe("JSONL header redaction (#985)", () => {
  test("mock_gateway.py redacts Proxy-Authorization and X-Api-Key headers", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request(
            "GET",
            "/v1beta/models",
            headers={
                "Proxy-Authorization": "Basic SECRET_PA_1",
                "X-Api-Key": "SECRET_XAK_2",
                "Authorization": "Bearer SECRET_AUTH_3",
                "X-Goog-Api-Key": "SECRET_GOOG_4",
                "X-Trace": "keep-me",
            },
        )
        r = c.getresponse()
        r.read()
        status = r.status
        c.close()
    finally:
        srv.shutdown()
        srv.server_close()
    raw = open(log, encoding="utf-8").read()
    entry = json.loads(raw.splitlines()[0])
    lowered = {k.lower(): v for k, v in entry["headers"].items()}
    print(json.dumps({"status": status, "raw": raw, "headers": lowered}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      raw: string;
      headers: Record<string, string>;
    };
    expect(data.status).toBe(200);
    for (const secret of [
      "SECRET_PA_1",
      "SECRET_XAK_2",
      "SECRET_AUTH_3",
      "SECRET_GOOG_4",
    ]) {
      expect(data.raw).not.toContain(secret);
    }
    expect(data.headers["proxy-authorization"]).toBe("[REDACTED]");
    expect(data.headers["x-api-key"]).toBe("[REDACTED]");
    expect(data.headers["authorization"]).toBe("[REDACTED]");
    expect(data.headers["x-goog-api-key"]).toBe("[REDACTED]");
    expect(data.headers["x-trace"]).toBe("keep-me");
  });

  test("alias_proxy.py redacts Proxy-Authorization and X-Api-Key headers", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class Upstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "p.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request(
            "GET",
            "/v1beta/models/gemini-4-neon",
            headers={
                "Proxy-Authorization": "Basic SECRET_PA_B",
                "X-Api-Key": "SECRET_XAK_C",
            },
        )
        r = c.getresponse()
        r.read()
        status = r.status
        c.close()
    finally:
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
    raw = open(log, encoding="utf-8").read()
    entry = json.loads(raw.splitlines()[0])
    lowered = {k.lower(): v for k, v in entry["headers"].items()}
    print(json.dumps({"status": status, "raw": raw, "headers": lowered}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      raw: string;
      headers: Record<string, string>;
    };
    expect(data.status).toBe(200);
    expect(data.raw).not.toContain("SECRET_PA_B");
    expect(data.raw).not.toContain("SECRET_XAK_C");
    expect(data.headers["proxy-authorization"]).toBe("[REDACTED]");
    expect(data.headers["x-api-key"]).toBe("[REDACTED]");
  });
});

describe("query-string redaction allowlists (#1033, #1052)", () => {
  test("mock_gateway.py redacts extended credential params, bracketed key[], and 404 bodies", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading, urllib.parse
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request(
            "GET",
            "/nope?password=SYNTH_PASS_1&refresh_token=SYNTH_REFRESH_2&id_token=SYNTH_ID_3&sig=SYNTH_SIG_4&auth_token=SYNTH_AUTH_5&key%5B%5D=SYNTH_BRACKET_6&alt=json",
        )
        r = c.getresponse()
        body = r.read().decode("utf-8")
        status = r.status
        c.close()
        c2 = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c2.request("GET", "/v1beta/models/gemini-4-neon?auth_token=AUTH_SECRET&key[]=KEY_BRACKET_SECRET&alt=json")
        r2 = c2.getresponse()
        r2.read()
        status2 = r2.status
        c2.close()
    finally:
        srv.shutdown()
        srv.server_close()
    raw = open(log, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw.splitlines() if line.strip()]
    logged_query = urllib.parse.urlsplit(entries[0]["path"]).query
    parsed = urllib.parse.parse_qs(logged_query, keep_blank_values=True)
    print(json.dumps({
        "status": status,
        "body": body,
        "status2": status2,
        "raw": raw,
        "paths": [e["path"] for e in entries],
        "parsed": parsed,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      body: string;
      status2: number;
      raw: string;
      paths: string[];
      parsed: Record<string, string[]>;
    };
    expect(data.status).toBe(404);
    expect(data.status2).toBe(200);
    for (const secret of [
      "SYNTH_PASS_1",
      "SYNTH_REFRESH_2",
      "SYNTH_ID_3",
      "SYNTH_SIG_4",
      "SYNTH_AUTH_5",
      "SYNTH_BRACKET_6",
      "AUTH_SECRET",
      "KEY_BRACKET_SECRET",
    ]) {
      expect(data.raw).not.toContain(secret);
      expect(data.body).not.toContain(secret);
    }
    expect(data.parsed.password).toEqual(["[REDACTED]"]);
    expect(data.parsed.refresh_token).toEqual(["[REDACTED]"]);
    expect(data.parsed.id_token).toEqual(["[REDACTED]"]);
    expect(data.parsed.sig).toEqual(["[REDACTED]"]);
    expect(data.parsed.auth_token).toEqual(["[REDACTED]"]);
    expect(data.parsed["key[]"]).toEqual(["[REDACTED]"]);
    expect(data.parsed.alt).toEqual(["json"]);
    expect(data.paths[1]).toContain("auth_token=[REDACTED]");
    expect(data.paths[1]).toContain("key[]=[REDACTED]");
    expect(data.paths[1]).toContain("alt=json");
  });

  test("alias_proxy.py redacts extended credential params in path and upstream_path", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, urllib.parse
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class Upstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "p.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request(
            "GET",
            "/v1beta/models/gemini-4-neon?password=SYNTH_PASS_A&refresh_token=SYNTH_REFRESH_B&id_token=SYNTH_ID_C&sig=SYNTH_SIG_D&auth_token=SYNTH_AUTH_E&key%5B%5D=SYNTH_BRACKET_F&alt=json",
        )
        r = c.getresponse()
        r.read()
        status = r.status
        c.close()
    finally:
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
    raw = open(log, encoding="utf-8").read()
    entry = json.loads(raw.splitlines()[0])
    parsed_path = urllib.parse.parse_qs(urllib.parse.urlsplit(entry["path"]).query)
    parsed_up = urllib.parse.parse_qs(urllib.parse.urlsplit(entry["upstream_path"]).query)
    print(json.dumps({
        "status": status,
        "raw": raw,
        "entry": entry,
        "parsed_path": parsed_path,
        "parsed_up": parsed_up,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      raw: string;
      entry: { path: string; upstream_path: string };
      parsed_path: Record<string, string[]>;
      parsed_up: Record<string, string[]>;
    };
    expect(data.status).toBe(200);
    for (const secret of [
      "SYNTH_PASS_A",
      "SYNTH_REFRESH_B",
      "SYNTH_ID_C",
      "SYNTH_SIG_D",
      "SYNTH_AUTH_E",
      "SYNTH_BRACKET_F",
    ]) {
      expect(data.raw).not.toContain(secret);
    }
    for (const parsed of [data.parsed_path, data.parsed_up]) {
      expect(parsed.password).toEqual(["[REDACTED]"]);
      expect(parsed.refresh_token).toEqual(["[REDACTED]"]);
      expect(parsed.id_token).toEqual(["[REDACTED]"]);
      expect(parsed.sig).toEqual(["[REDACTED]"]);
      expect(parsed.auth_token).toEqual(["[REDACTED]"]);
      expect(parsed["key[]"]).toEqual(["[REDACTED]"]);
      expect(parsed.alt).toEqual(["json"]);
    }
    expect(data.entry.upstream_path).toContain("auth_token=[REDACTED]");
    expect(data.entry.upstream_path).toContain("key[]=[REDACTED]");
  });
});

describe("mock_gateway.py exact route match (#1034)", () => {
  test("invalid /v1/chat/completions prefixes return 404 without consuming responses", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "r1"}, {"text": "r2"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    statuses = []
    try:
        for path in ["/v1/chat/completions-evil", "/v1/chat/completions/extra", "/v1/unknown"]:
            c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
            c.request("POST", path, body=b'{"model":"gemini-4-neon","messages":[]}', headers={"Content-Type": "application/json"})
            r = c.getresponse()
            r.read()
            c.close()
            statuses.append((path, r.status))
        idx_after_invalid = st.inference_index
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request("POST", "/v1/chat/completions?stream=false", body=b'{"model":"gemini-4-neon","messages":[]}', headers={"Content-Type": "application/json"})
        r = c.getresponse()
        payload = json.loads(r.read().decode("utf-8"))
        valid_status = r.status
        c.close()
        idx_after_valid = st.inference_index
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "statuses": statuses,
        "idx_after_invalid": idx_after_invalid,
        "valid_status": valid_status,
        "content": payload["choices"][0]["message"]["content"],
        "idx_after_valid": idx_after_valid,
        "kinds": [e["kind"] for e in entries],
        "response_indices": [e.get("response_index") for e in entries if e["kind"] == "inference"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      statuses: Array<[string, number]>;
      idx_after_invalid: number;
      valid_status: number;
      content: string;
      idx_after_valid: number;
      kinds: string[];
      response_indices: Array<number | null>;
    };
    expect(data.statuses).toEqual([
      ["/v1/chat/completions-evil", 404],
      ["/v1/chat/completions/extra", 404],
      ["/v1/unknown", 404],
    ]);
    expect(data.idx_after_invalid).toBe(0);
    expect(data.valid_status).toBe(200);
    expect(data.content).toBe("r1");
    expect(data.idx_after_valid).toBe(1);
    expect(data.response_indices).toEqual([0]);
  });
});

describe("scenario validation and request-time errors (#1053)", () => {
  test("load_scenario rejects malformed models/responses/parts shapes at startup", () => {
    const py = `
import json, os, sys, tempfile
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

bad_cases = {
    "responses_not_list": {"models": ["m1"], "responses": "nope"},
    "response_not_object": {"models": ["m1"], "responses": ["not-an-object"]},
    "parts_not_list": {"models": ["m1"], "responses": [{"parts": "nope"}]},
    "part_not_object": {"models": ["m1"], "responses": [{"parts": ["nope"]}]},
    "models_not_list": {"models": "m1", "responses": []},
    "model_not_string": {"models": [123], "responses": []},
    "fallback_bad": {"models": ["m1"], "responses": [], "fallback": 42},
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
            "models": ["m1"],
            "responses": [{"text": "hi"}, {"parts": [{"text": "x"}]}],
            "fallback": {"text": "ok"},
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
      "responses_not_list",
      "response_not_object",
      "parts_not_list",
      "part_not_object",
      "models_not_list",
      "model_not_string",
      "fallback_bad",
    ]) {
      expect(data[name], name).toMatch(/^ValueError:/);
    }
    expect(data.good).toBe("accepted");
  });

  test("request-time malformed scenario returns logged JSON error instead of dropping connection", () => {
    const py = `
import contextlib, http.client, io, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

mock_gateway.MockHandler.log_message = lambda self, *a: None
with tempfile.TemporaryDirectory() as td:
    log_path = os.path.join(td, "mock.jsonl")
    scenario = {"models": ["m1"], "responses": ["not-an-object", "also-not-an-object"], "fallback": {"text": "ok"}}
    st = mock_gateway.ScenarioState(scenario)
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log_path)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    err_buf = io.StringIO()
    results = []
    try:
        with contextlib.redirect_stderr(err_buf):
            for path in [
                "/v1beta/models/m1:generateContent",
                "/v1/chat/completions",
            ]:
                raw = b'{"contents":[]}'
                c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
                c.request("POST", path, body=raw, headers={"Content-Type": "application/json"})
                r = c.getresponse()
                body = r.read().decode("utf-8")
                status = r.status
                c.close()
                try:
                    parsed = json.loads(body)
                    code = parsed["error"]["code"]
                    message = parsed["error"]["message"]
                except Exception:
                    code = None
                    message = body
                results.append({"path": path, "status": status, "code": code, "message": message})
    finally:
        srv.shutdown()
        srv.server_close()
    raw_log = open(log_path, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    print(json.dumps({
        "results": results,
        "entries": entries,
        "raw_log": raw_log,
        "stderr": err_buf.getvalue(),
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<{ path: string; status: number; code: number | null; message: string }>;
      entries: Array<{ kind: string; path: string; error?: string }>;
      raw_log: string;
      stderr: string;
    };
    expect(data.results.map((r) => r.status)).toEqual([500, 500]);
    for (const item of data.results) {
      expect(item.code, item.path).toBe(500);
      expect(item.message, item.path).toContain("scenario");
    }
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0]?.error).toContain("must be an object");
    expect(data.entries[1]?.error).toContain("must be an object");
    expect(data.stderr).toContain("scenario");
    expect(data.stderr).not.toContain("Traceback");
  });
});

describe("dump.sh anchored cache excludes (#1003)", () => {
  test("workspace/home/.cache|.local|.npm are retained while top-level home caches stay excluded", () => {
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
    expect(members.some((m) => m === "home/.cache" || m.startsWith("home/.cache/"))).toBe(
      false,
    );
  });
});

describe("dump.sh per-invocation metadata safety (#1004)", () => {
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
    spawnSync("ln", ["-s", victim, metaPath], { encoding: "utf8" });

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
    const res = spawnSync(
      "bash",
      [scriptPath, DUMP_SH, runDir, tracesDir, "3"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toEqual(["trial 1 A=A.tar.gz B=B.tar.gz", "trial 2 A=A.tar.gz B=B.tar.gz", "trial 3 A=A.tar.gz B=B.tar.gz"]);
    expect(existsSync(join(runDir, "interactive-dump.meta.json"))).toBe(false);
    const leftovers = readdirSync(join(tracesDir, "probe")).filter(
      (name) => name.includes(".tmp.") || name.includes(".meta."),
    );
    expect(leftovers).toEqual([]);
  });
});

describe("entrypoint health identity and liveness (#1089)", () => {
  test("fails closed when backend exits and a foreign listener answers /healthz", () => {
    const py = `
import http.server, json, os, subprocess, tempfile, threading

sandbox = os.environ["SANDBOX_DIR"]

class Foreign(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        body = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

def run_case(foreign_body, backend, fake_python_body):
    with tempfile.TemporaryDirectory() as root:
        bin_dir = os.path.join(root, "bin")
        home = os.path.join(root, "home")
        ws = os.path.join(root, "ws")
        os.makedirs(bin_dir)
        os.makedirs(home)
        os.makedirs(ws)
        py_stub = os.path.join(bin_dir, "python3")
        agy_stub = os.path.join(bin_dir, "agy")
        with open(py_stub, "w", encoding="utf-8") as fh:
            fh.write(fake_python_body)
        with open(agy_stub, "w", encoding="utf-8") as fh:
            fh.write("#!/usr/bin/env bash\\necho FAKE_AGY_RAN\\nexit 0\\n")
        os.chmod(py_stub, 0o755)
        os.chmod(agy_stub, 0o755)

        class Foreign2(Foreign):
            def do_GET(self):
                body = foreign_body
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Foreign2)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        env = dict(os.environ)
        env.update({
            "PATH": bin_dir + os.pathsep + env.get("PATH", ""),
            "HOME": home,
            "AGY_SANDBOX_BACKEND": backend,
            "AGY_SANDBOX_MOCK_PORT": str(port),
            "AGY_SANDBOX_WORKSPACE": ws,
            "AGY_SANDBOX_HOME": home,
            "AGY_SANDBOX_INTERACTIVE": "1",
        })
        try:
            proc = subprocess.run(
                ["bash", os.path.join(sandbox, "entrypoint.sh")],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
        finally:
            srv.shutdown()
            srv.server_close()
        log_path = os.path.join(ws, ".agy-sandbox", "mock-server.log")
        backend_log = open(log_path, encoding="utf-8").read() if os.path.exists(log_path) else ""
        return {
            "rc": proc.returncode,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "backend_log": backend_log,
        }

dead_backend = """#!/usr/bin/env bash
if [ "\${1:-}" = "-u" ]; then
  echo "simulated backend bind failure: Address already in use" >&2
  exit 1
fi
exec /usr/bin/python3 "$@"
"""
alive_backend = """#!/usr/bin/env bash
if [ "\${1:-}" = "-u" ]; then
  exec sleep 30
fi
exec /usr/bin/python3 "$@"
"""
foreign_ok = b'{"ok": true}'
foreign_wrong_identity = b'{"ok": true, "backend": "mock"}'
results = {
    "dead_plus_foreign": run_case(foreign_ok, "mock", dead_backend),
    "alive_plus_foreign_no_identity": run_case(foreign_ok, "mock", alive_backend),
    "alive_magpie_plus_mock_identity": run_case(foreign_wrong_identity, "magpie", alive_backend),
}
print(json.dumps(results))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<
      string,
      { rc: number; stdout: string; stderr: string; backend_log: string }
    >;
    const dead = data.dead_plus_foreign!;
    expect(dead.rc).not.toBe(0);
    expect(dead.stdout).not.toContain("FAKE_AGY_RAN");
    expect(dead.stderr).toContain("model backend did not become healthy");
    expect(dead.backend_log).toContain("Address already in use");

    for (const key of ["alive_plus_foreign_no_identity", "alive_magpie_plus_mock_identity"]) {
      const item = data[key]!;
      expect(item.rc, key).not.toBe(0);
      expect(item.stdout, key).not.toContain("FAKE_AGY_RAN");
      expect(item.stderr, key).toContain("model backend did not become healthy");
    }
  });

  test("healthz payloads identify the expected backend service", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway, alias_proxy

with tempfile.TemporaryDirectory() as td:
    st = mock_gateway.ScenarioState({"models": ["m1"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, os.path.join(td, "m.jsonl"))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request("GET", "/healthz")
        r = c.getresponse()
        mock_health = json.loads(r.read().decode("utf-8"))
        c.close()
    finally:
        srv.shutdown()
        srv.server_close()

    class Upstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", os.path.join(td, "p.jsonl"))
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request("GET", "/healthz")
        r = c.getresponse()
        proxy_health = json.loads(r.read().decode("utf-8"))
        c.close()
    finally:
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
    print(json.dumps({"mock": mock_health, "proxy": proxy_health}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      mock: { ok?: boolean; backend?: string };
      proxy: { ok?: boolean; backend?: string };
    };
    expect(data.mock.ok).toBe(true);
    expect(data.mock.backend).toBe("mock");
    expect(data.proxy.ok).toBe(true);
    expect(data.proxy.backend).toBe("magpie");
  });
});

describe("run.sh interactive dump includes custom workspace (#1091)", () => {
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

  test("dump.sh --workspace archives the custom directory as workspace/ and honors --skip-workspace", () => {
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
});

describe("dump.sh custom-workspace transform and in-workspace output staging", () => {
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

  test("does not archive temp/meta/output files when --output is inside the custom workspace", () => {
    const scratch = makeTemp("dump-in-ws");
    const runDir = join(scratch, "run");
    const wsDir = join(scratch, "custom-ws");
    const tracesDir = join(scratch, "traces");
    const out = join(wsDir, "dump.tar.gz");
    mkdirSync(join(runDir, "home"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(runDir, "home", "state.txt"), "home-state\n");
    writeFileSync(join(wsDir, "evidence.txt"), "workspace-evidence\n");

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
    expect(members).toContain("workspace/evidence.txt");
    expect(members).not.toContain("workspace/dump.tar.gz");
    expect(members.some((m) => m.includes(".tmp."))).toBe(false);
    expect(
      members.some(
        (m) => m.includes(".meta.") && m !== "interactive-dump.meta.json",
      ),
    ).toBe(false);
    expect(existsSync(`${out}.sha256`)).toBe(true);
    const leftovers = readdirSync(wsDir).filter(
      (name) => name.includes(".tmp.") || name.includes(".meta."),
    );
    expect(leftovers).toEqual([]);
  });
});
