import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

/**
 * Regression tests for Wave P3 cluster `agy-sandbox`:
 * - #929: contrib/agy-sandbox/mock_gateway.py
 *   - strip query string before route/model lookup on GET /v1beta/models[/<model>], /v1/models, /healthz
 *   - redact credential query parameters in JSONL logs and 404 error messages
 *   - serialize append_log writes under state.lock for ThreadingHTTPServer safety
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");

function runPython(script: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("python3", ["-c", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, SANDBOX_DIR },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("mock_gateway.py (#929)", () => {
  test("GET /v1beta/models/<model>?key=... returns 200 and redacts credential query params in log", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request("GET", "/v1beta/models/gemini-4-neon?key=MOCK_SECRET_KEY&alt=json")
        r = c.getresponse()
        body = r.read().decode("utf-8")
        status = r.status
        c.close()
    finally:
        srv.shutdown()
        srv.server_close()

    with open(log, encoding="utf-8") as fh:
        raw_log = fh.read()
    entry = json.loads(raw_log.strip())
    print(json.dumps({"status": status, "body": json.loads(body), "entry": entry, "raw_log": raw_log}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      body: { name?: string };
      entry: { path: string };
      raw_log: string;
    };
    expect(data.status).toBe(200);
    expect(data.body.name).toBe("models/gemini-4-neon");
    expect(data.raw_log).not.toContain("MOCK_SECRET_KEY");
    expect(data.entry.path).toBe("/v1beta/models/gemini-4-neon?key=[REDACTED]&alt=json");
  });

  test("GET list/healthz endpoints ignore query strings and redact credential params in logs and 404s", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    results = []
    try:
        for req_path in [
            "/healthz?check=1",
            "/v1beta/models?key=BETA_LIST_SECRET&pageSize=10",
            "/v1/models?api_key=OPENAI_LIST_SECRET",
            "/nope?token=NOTFOUND_SECRET",
        ]:
            c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
            c.request("GET", req_path)
            r = c.getresponse()
            body = r.read().decode("utf-8")
            results.append({"req": req_path, "status": r.status, "body": body})
            c.close()
    finally:
        srv.shutdown()
        srv.server_close()

    with open(log, encoding="utf-8") as fh:
        raw_log = fh.read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    print(json.dumps({"results": results, "entries": entries, "raw_log": raw_log}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<{ req: string; status: number; body: string }>;
      entries: Array<{ path: string }>;
      raw_log: string;
    };
    expect(data.results[0].status).toBe(200);
    expect(data.results[1].status).toBe(200);
    expect(data.results[2].status).toBe(200);
    expect(data.results[3].status).toBe(404);
    expect(data.results[3].body).not.toContain("NOTFOUND_SECRET");
    expect(data.raw_log).not.toContain("BETA_LIST_SECRET");
    expect(data.raw_log).not.toContain("OPENAI_LIST_SECRET");
    expect(data.raw_log).not.toContain("NOTFOUND_SECRET");
    expect(data.entries.map((e) => e.path)).toEqual([
      "/v1beta/models?key=[REDACTED]&pageSize=10",
      "/v1/models?api_key=[REDACTED]",
      "/nope?token=[REDACTED]",
    ]);
  });

  test("POST endpoints redact credential query params in logs and 404 responses", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    results = []
    try:
        for req_path, payload in [
            ("/v1beta/models/gemini-4-neon:generateContent?key=POST_GEN_SECRET", {"contents": []}),
            ("/v1beta/models/gemini-4-neon:countTokens?x-goog-api-key=POST_CNT_SECRET", {"contents": []}),
            ("/v1/chat/completions?access_token=POST_OAI_SECRET", {"model": "gemini-4-neon", "messages": []}),
            ("/missing?client_secret=POST_MISS_SECRET", {}),
        ]:
            c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
            raw = json.dumps(payload).encode("utf-8")
            c.request("POST", req_path, body=raw, headers={"Content-Type": "application/json", "Content-Length": str(len(raw))})
            r = c.getresponse()
            body = r.read().decode("utf-8")
            results.append({"req": req_path, "status": r.status, "body": body})
            c.close()
    finally:
        srv.shutdown()
        srv.server_close()

    with open(log, encoding="utf-8") as fh:
        raw_log = fh.read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    print(json.dumps({"results": results, "entries": entries, "raw_log": raw_log}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<{ req: string; status: number; body: string }>;
      entries: Array<{ path: string }>;
      raw_log: string;
    };
    expect(data.results[0].status).toBe(200);
    expect(data.results[1].status).toBe(200);
    expect(data.results[2].status).toBe(200);
    expect(data.results[3].status).toBe(404);
    expect(data.results[3].body).not.toContain("POST_MISS_SECRET");
    expect(data.raw_log).not.toContain("POST_GEN_SECRET");
    expect(data.raw_log).not.toContain("POST_CNT_SECRET");
    expect(data.raw_log).not.toContain("POST_OAI_SECRET");
    expect(data.raw_log).not.toContain("POST_MISS_SECRET");
    expect(data.entries.map((e) => e.path)).toEqual([
      "/v1beta/models/gemini-4-neon:generateContent?key=[REDACTED]",
      "/v1beta/models/gemini-4-neon:countTokens?x-goog-api-key=[REDACTED]",
      "/v1/chat/completions?access_token=[REDACTED]",
      "/missing?client_secret=[REDACTED]",
    ]);
  });

  test("append_log serializes concurrent writes with state.lock", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    errors = []

    def worker(idx):
        try:
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            c.request("GET", f"/v1beta/models/gemini-4-neon?key=SECRET_{idx}&n={idx}")
            r = c.getresponse()
            r.read()
            assert r.status == 200, f"expected 200 got {r.status}"
            c.close()
        except Exception as exc:
            errors.append(str(exc))

    try:
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    finally:
        srv.shutdown()
        srv.server_close()

    with open(log, encoding="utf-8") as fh:
        lines = [line for line in fh.read().splitlines() if line.strip()]
    parsed = [json.loads(line) for line in lines]
    print(json.dumps({"errors": errors, "count": len(parsed), "has_lock": hasattr(st, "lock")}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as { errors: string[]; count: number; has_lock: boolean };
    expect(data.errors).toEqual([]);
    expect(data.count).toBe(12);
    expect(data.has_lock).toBe(true);
  });
});
