import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import { delimiter, join, resolve } from "node:path";

/**
 * agy-sandbox server/container contract suite:
 * - mock_gateway.py: strict route matching, startup/request scenario
 *   validation, unlisted-model 404 without consuming responses, SSE/stream
 *   responses, serialized JSONL logging, credential/header/query redaction,
 *   healthz service identity.
 * - alias_proxy.py: streaming pass-through, chunked requests, client
 *   credential stripping, in-flight request persistence, 502 handling, query
 *   and stderr redaction, lock serialization, stdin key isolation.
 * - entrypoint.sh / run.sh / compose.yaml: upstream key isolation, health
 *   identity/liveness fail-closed checks, backend validation/dispatch,
 *   no-build/version-pin behavior, offline mock default.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const RUN_SH = join(SANDBOX_DIR, "run.sh");
const COMPOSE_YAML = join(SANDBOX_DIR, "compose.yaml");
const NOBUILD_YAML = join(SANDBOX_DIR, "compose.nobuild.yaml");
const PYTHON = "python3";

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
  "authorization",
  "bearer",
  "cookie",
  "set-cookie",
  "passwd",
  "private_key",
  "secret_key",
  "access_key",
  "aws_secret_access_key",
  "x-amz-security-token",
];

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-agy-sandbox-${label}-`));
  tempRoots.push(root);
  return root;
}

function runPython(
  script: string,
  env: Record<string, string | undefined> = {},
  timeout = 30_000,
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

describe("mock_gateway.py routes, validation, and logging", () => {
  test("GET model/list/healthz endpoints ignore query strings and redact credential params in logs and 404 bodies", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    results = []
    try:
        for req_path in [
            "/v1beta/models/gemini-4-neon?key=MOCK_SECRET_KEY&alt=json",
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
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<{ req: string; status: number; body: string }>;
      entries: Array<{ path: string }>;
      raw_log: string;
    };
    expect(data.results.map((r) => r.status)).toEqual([200, 200, 200, 200, 404]);
    expect(JSON.parse(data.results[0]!.body) as { name?: string }).toMatchObject({
      name: "models/gemini-4-neon",
    });
    expect(data.results[4]?.body).not.toContain("NOTFOUND_SECRET");
    for (const secret of [
      "MOCK_SECRET_KEY",
      "BETA_LIST_SECRET",
      "OPENAI_LIST_SECRET",
      "NOTFOUND_SECRET",
    ]) {
      expect(data.raw_log).not.toContain(secret);
    }
    expect(data.entries.map((e) => e.path)).toEqual([
      "/v1beta/models/gemini-4-neon?key=[REDACTED]&alt=json",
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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<{ req: string; status: number; body: string }>;
      entries: Array<{ path: string }>;
      raw_log: string;
    };
    expect(data.results.map((r) => r.status)).toEqual([200, 200, 200, 404]);
    expect(data.results[3]?.body).not.toContain("POST_MISS_SECRET");
    for (const secret of [
      "POST_GEN_SECRET",
      "POST_CNT_SECRET",
      "POST_OAI_SECRET",
      "POST_MISS_SECRET",
    ]) {
      expect(data.raw_log).not.toContain(secret);
    }
    expect(data.entries.map((e) => e.path)).toEqual([
      "/v1beta/models/gemini-4-neon:generateContent?key=[REDACTED]",
      "/v1beta/models/gemini-4-neon:countTokens?x-goog-api-key=[REDACTED]",
      "/v1/chat/completions?access_token=[REDACTED]",
      "/missing?client_secret=[REDACTED]",
    ]);
  });

  test("matches GET model, GenAI, and chat-completions routes exactly without consuming scenarios", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "RESP0"}, {"text": "RESP1"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
        results.append(["post_colon_chain", *req("POST", "/v1beta/models/gemini-4-neon:countTokens:generateContent", {"contents": []})])
        results.append(["post_trailing_extra", *req("POST", "/v1beta/models/gemini-4-neon:generateContent/extra", {"contents": []})])
        results.append(["chat_prefix", *req("POST", "/v1/chat/completions-evil", {"model": "gemini-4-neon", "messages": []})])
        results.append(["chat_extra", *req("POST", "/v1/chat/completions/extra", {"model": "gemini-4-neon", "messages": []})])
        results.append(["unknown", *req("POST", "/v1/unknown", {"model": "gemini-4-neon", "messages": []})])
        idx_after_invalid = st.inference_index
        get_valid_status, get_valid_raw = req("GET", "/v1beta/models/gemini-4-neon?alt=json")
        get_list_status, _ = req("GET", "/v1beta/models")
        chat_status, chat_raw = req("POST", "/v1/chat/completions?stream=false", {"model": "gemini-4-neon", "messages": []})
        idx_after_chat = st.inference_index
        gen_status, gen_raw = req("POST", "/v1beta/models/gemini-4-neon:generateContent", {"contents": []})
        idx_after_gen = st.inference_index
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "results": [(name, status) for name, status, _ in results],
        "idx_after_invalid": idx_after_invalid,
        "get_valid_status": get_valid_status,
        "get_valid_name": json.loads(get_valid_raw)["name"],
        "get_list_status": get_list_status,
        "chat_status": chat_status,
        "chat_content": json.loads(chat_raw)["choices"][0]["message"]["content"],
        "idx_after_chat": idx_after_chat,
        "gen_status": gen_status,
        "gen_text": json.loads(gen_raw)["candidates"][0]["content"]["parts"][0]["text"],
        "idx_after_gen": idx_after_gen,
        "inference": [e for e in entries if e.get("kind") == "inference"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Array<[string, number]>;
      idx_after_invalid: number;
      get_valid_status: number;
      get_valid_name: string;
      get_list_status: number;
      chat_status: number;
      chat_content: string;
      idx_after_chat: number;
      gen_status: number;
      gen_text: string;
      idx_after_gen: number;
      inference: Array<{ protocol: string; model: string; response_index: number }>;
    };
    expect(data.results).toEqual([
      ["get_trailing", 404],
      ["get_double_slash", 404],
      ["get_extra", 404],
      ["post_colon_chain", 404],
      ["post_trailing_extra", 404],
      ["chat_prefix", 404],
      ["chat_extra", 404],
      ["unknown", 404],
    ]);
    expect(data.idx_after_invalid).toBe(0);
    expect(data.get_valid_status).toBe(200);
    expect(data.get_valid_name).toBe("models/gemini-4-neon");
    expect(data.get_list_status).toBe(200);
    expect(data.chat_status).toBe(200);
    expect(data.chat_content).toBe("RESP0");
    expect(data.idx_after_chat).toBe(1);
    expect(data.gen_status).toBe(200);
    expect(data.gen_text).toBe("RESP1");
    expect(data.idx_after_gen).toBe(2);
    expect(data.inference).toHaveLength(2);
    expect(data.inference[0]).toMatchObject({
      protocol: "openai",
      model: "gemini-4-neon",
      response_index: 0,
    });
    expect(data.inference[1]).toMatchObject({
      protocol: "genai",
      model: "gemini-4-neon",
      response_index: 1,
    });
  });

  test("load_scenario validates malformed top-level and nested response/part shapes at startup", () => {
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
    "nested_functionCall_string": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": "oops"}]}]},
    "nested_part_text_number": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"text": 123}]}]},
    "nested_functionCall_missing_name": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": {"args": {}}}]}]},
    "nested_functionCall_non_object_args": {"models": ["gemini-4-neon"], "responses": [{"parts": [{"functionCall": {"name": "f", "args": []}}]}]},
    "top_level_text_number": {"models": ["gemini-4-neon"], "responses": [{"text": 123}]},
}
results = {}
with tempfile.TemporaryDirectory() as td:
    os.environ["AGY_SANDBOX_SCENARIO_ROOT"] = td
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
                {"parts": [{"text": "x"}]},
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
      "responses_not_list",
      "response_not_object",
      "parts_not_list",
      "part_not_object",
      "models_not_list",
      "model_not_string",
      "fallback_bad",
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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    err_buf = io.StringIO()
    results = []
    try:
        with contextlib.redirect_stderr(err_buf):
            for path in [
                "/v1beta/models/m1:generateContent",
                "/v1/chat/completions",
            ]:
                raw = b'{"model":"m1","contents":[]}'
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

  test(
    "serializes concurrent append_log writes under state.lock",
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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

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
                    cond.wait(timeout=0.1)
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
      const res = runPython(py, {}, 45_000);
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

  test("both allowlists contain every required base credential query key", () => {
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
    "both backends redact every required base key from JSONL logs and mock 404 bodies while forwarding intact",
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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    proxy_log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(
        f"http://127.0.0.1:{u.server_address[1]}",
        {"gemini-4-neon": "group/agy-teamwork"},
        "k",
        proxy_log,
    )
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
        proxy_entry: { seq: number; path: string; upstream_path: string };
        proxy_raw: string;
        seen_path: string;
      };
      expect(data.mock_status).toBe(404);
      expect(data.proxy_status).toBe(200);
      expect(data.proxy_entry.seq).toBe(1);
      for (const secret of data.secrets) {
        expect(data.mock_body, `mock 404 body leaked ${secret}`).not.toContain(secret);
        expect(data.mock_raw, `mock JSONL leaked ${secret}`).not.toContain(secret);
        expect(data.proxy_raw, `proxy JSONL leaked ${secret}`).not.toContain(secret);
      }
      for (const [index, key] of REQUIRED_QUERY_KEYS.entries()) {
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
        expect(data.seen_path, `upstream dropped original ${key}`).toContain(
          `${key}=LOG_SECRET_${index}_VALUE`,
        );
      }
      expect(data.mock_entry_path).toContain("alt=json");
      expect(data.proxy_entry.path).toContain("alt=json");
      expect(data.proxy_entry.upstream_path).toContain("alt=json");
      expect(data.seen_path).toContain("alt=json");
    },
    30_000,
  );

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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

  test("OpenAI path refuses unlisted models and unreadable bodies, and logs chunked bodies (#1436)", () => {
    const py = `
import json, os, socket, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

mock_gateway.MockHandler.log_message = lambda self, *a: None
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["m1"], "responses": [{"text": "RESP0"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    def post(framing, payload):
        s = socket.create_connection(srv.server_address, timeout=5)
        head = "POST /v1/chat/completions HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n" + framing + "\\r\\n\\r\\n"
        s.sendall(head.encode() + payload)
        s.shutdown(socket.SHUT_WR)
        raw = b""
        while True:
            part = s.recv(65536)
            if not part:
                break
            raw += part
        s.close()
        return int(raw.split(b" ", 2)[1]), raw.decode("utf-8", "replace")
    def plain(body):
        data = json.dumps(body).encode()
        return post("Content-Length: %d" % len(data), data)
    try:
        refused = [
            plain({"model": "evil", "messages": []})[0],
            plain({"messages": []})[0],
            plain([])[0],
        ]
        unreadable = [
            post("Transfer-Encoding: chunked", b"zz\\r\\n")[0],
            post("Transfer-Encoding: gzip, chunked", b"0\\r\\n\\r\\n")[0],
            post("Content-Length: nope", b"")[0],
            post("Content-Length: 50", b"{}")[0],
        ]
        index = st.inference_index
        data = json.dumps({"model": "m1", "messages": [{"role": "user", "content": "HELLO"}]}).encode()
        chunks = b"".join(b"%x\\r\\n%s\\r\\n" % (len(c), c) for c in (data[:7], data[7:]))
        good = post("Transfer-Encoding: chunked", chunks + b"0\\r\\n\\r\\n")
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "refused": refused, "unreadable": unreadable, "index": index,
        "good": good[0], "text": good[1], "kinds": [e["kind"] for e in entries],
        "body": entries[-1]["body"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      refused: number[];
      unreadable: number[];
      index: number;
      good: number;
      text: string;
      kinds: string[];
      body: { messages: Array<{ content: string }> };
    };
    expect(data.refused).toEqual([404, 404, 404]);
    expect(data.unreadable).toEqual([400, 400, 400, 400]);
    expect(data.index).toBe(0);
    expect(data.good).toBe(200);
    expect(data.text).toContain("RESP0");
    expect(data.kinds).toEqual([
      "other", "other", "other", "error", "error", "error", "error", "inference",
    ]);
    expect(data.body.messages[0]?.content).toBe("HELLO");
  });

  test("both launchers refuse a bad team id or timeout before touching Docker (#1436)", () => {
    for (const script of [RUN_SH, resolve(SANDBOX_DIR, "../opencode-sandbox/run.sh")]) {
      for (const [flag, value] of [
        ["--team-id", "../escape"],
        ["--team-id", "Upper"],
        ["--timeout", "soon"],
        ["--timeout", "0"],
        ["--timeout", "08"],
      ] as const) {
        const res = spawnSync("bash", [script, flag, value], {
          encoding: "utf8",
          env: { ...process.env, PATH: "/usr/bin:/bin" },
          timeout: 10_000,
        });
        expect(res.status, `${script} ${flag} ${value}: ${res.stderr}`).toBe(64);
        expect(res.stderr).toContain(flag);
      }
    }
  });

  test("streamGenerateContent and chat/completions streaming emit SSE events and log inference", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "stream.jsonl")
    st = mock_gateway.ScenarioState({
        "models": ["gemini-4-neon"],
        "responses": [
            {"text": "streamed-hello"},
            {"parts": [{"functionCall": {"name": "invoke_subagent", "args": {"TypeName": "teamwork"}}}]},
        ],
    })
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    def post(path, payload):
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        raw = json.dumps(payload).encode("utf-8")
        c.request("POST", path, body=raw, headers={"Content-Type": "application/json", "Content-Length": str(len(raw))})
        r = c.getresponse()
        body = r.read().decode("utf-8")
        headers = {k.lower(): v for k, v in r.getheaders()}
        status = r.status
        c.close()
        return status, headers, body
    try:
        genai_status, genai_headers, genai_body = post("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {"contents": []})
        oai_status, oai_headers, oai_body = post("/v1/chat/completions", {"model": "gemini-4-neon", "stream": True, "messages": []})
    finally:
        srv.shutdown()
        srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "genai": {"status": genai_status, "content_type": genai_headers.get("content-type"), "body": genai_body},
        "oai": {"status": oai_status, "content_type": oai_headers.get("content-type"), "body": oai_body},
        "inference": [e for e in entries if e.get("kind") == "inference"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      genai: { status: number; content_type: string | null; body: string };
      oai: { status: number; content_type: string | null; body: string };
      inference: Array<{
        protocol: string;
        response_kind: string;
        response_index: number;
      }>;
    };
    expect(data.genai.status).toBe(200);
    expect(data.genai.content_type).toBe("text/event-stream");
    const genaiEvents = data.genai.body
      .split("\r\n\r\n")
      .filter((chunk) => chunk.length > 0)
      .map((chunk) => JSON.parse(chunk.replace(/^data: /, "")) as {
        candidates: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
      });
    expect(genaiEvents).toHaveLength(2);
    expect(genaiEvents[0]?.candidates[0]?.content?.parts?.[0]?.text).toBe("streamed-hello");
    expect(genaiEvents[1]?.candidates[0]?.finishReason).toBe("STOP");

    expect(data.oai.status).toBe(200);
    expect(data.oai.content_type).toBe("text/event-stream");
    const oaiEvents = data.oai.body.split("\n\n").filter((chunk) => chunk.length > 0);
    expect(oaiEvents.at(-1)).toBe("data: [DONE]");
    const oaiChunks = oaiEvents.slice(0, -1).map(
      (chunk) => JSON.parse(chunk.replace(/^data: /, "")) as {
        choices: Array<{
          delta?: { tool_calls?: Array<{ function?: { name?: string } }> };
          finish_reason?: string | null;
        }>;
      },
    );
    expect(oaiChunks).toHaveLength(2);
    expect(oaiChunks[0]?.choices[0]?.delta?.tool_calls?.[0]?.function?.name).toBe(
      "invoke_subagent",
    );
    expect(oaiChunks[1]?.choices[0]?.finish_reason).toBe("tool_calls");

    expect(data.inference).toHaveLength(2);
    expect(data.inference[0]).toMatchObject({
      protocol: "genai",
      response_kind: "text",
      response_index: 0,
    });
    expect(data.inference[1]).toMatchObject({
      protocol: "openai",
      response_kind: "functionCall",
      response_index: 1,
    });
  });
});

describe("alias_proxy.py streaming, redaction, and isolation", () => {
  test("returns clean 502 and logs once on non-SSE IncompleteRead", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class FlakyUpstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "100")
            self.end_headers()
            self.wfile.write(b'{"partial":')
            self.wfile.flush()

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FlakyUpstream)
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=3)
    c.request("POST", "/v1beta/models/gemini-4-neon:incomplete", body=b'{}', headers={"Content-Type": "application/json"})
    r = c.getresponse()
    status = r.status
    try:
        raw = r.read().decode("utf-8", "replace")
    except Exception as e:
        raw = f"READ_ERR: {e}"
    c.close()

    p.shutdown()
    u.shutdown()
    p.server_close()
    u.server_close()

    entries = [json.loads(line) for line in open(log, encoding="utf-8")]
    print(json.dumps({"status": status, "raw": raw, "entries": entries}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      raw: string;
      entries: Array<{ seq: number; upstream_status?: number; error?: string }>;
    };
    expect(data.status).toBe(502);
    expect(data.raw).not.toContain("READ_ERR");
    expect(JSON.parse(data.raw).error.code).toBe(502);
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]!.seq).toBe(1);
    expect(data.entries[0]!.upstream_status).toBe(200);
    expect(data.entries[0]!.error).toContain("IncompleteRead");
  });

  test("logs once and does not emit HTTP 502 after 200 SSE headers on client disconnect", () => {
    const py = `
import http.server, io, json, os, socket, struct, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class SSEUpstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            try:
                for i in range(40):
                    self.wfile.write((f"data: chunk-{i}-" + ("x" * 2048) + "\\n\\n").encode())
                    self.wfile.flush()
                    time.sleep(0.02)
            except OSError:
                pass

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    stderr_buf = io.StringIO()
    old_stderr = sys.stderr
    sys.stderr = stderr_buf
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    try:
        sock = socket.create_connection(("127.0.0.1", p.server_address[1]), timeout=5)
        req = (
            "POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\\r\\n"
            f"Host: 127.0.0.1:{p.server_address[1]}\\r\\n"
            "Content-Type: application/json\\r\\n"
            "Content-Length: 2\\r\\n\\r\\n{}"
        ).encode()
        sock.sendall(req)
        sock.recv(1024)
        # Force TCP RST so the proxy hits ConnectionResetError/BrokenPipeError mid-stream.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        sock.close()
        deadline = time.monotonic() + 2
        entries = []
        while time.monotonic() < deadline:
            if os.path.exists(log):
                try:
                    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
                except ValueError:
                    # The proxy replaced the line while it was read; look again.
                    entries = []
                if entries and entries[0].get("error"):
                    break
            time.sleep(0.01)
    finally:
        p.shutdown()
        u.shutdown()
        p.server_close()
        u.server_close()
        sys.stderr = old_stderr

    print(json.dumps({"entries": entries, "server_log": stderr_buf.getvalue()}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      entries: Array<{ seq: number; upstream_status?: number; error?: string }>;
      server_log: string;
    };
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]!.seq).toBe(1);
    expect(data.entries[0]!.upstream_status).toBe(200);
    expect(data.entries[0]!.error).toBeTruthy();
    expect(data.server_log).not.toContain(" 502 ");
    expect(data.server_log).toContain(" 200 ");
  });

  test("delivers first SSE bytes promptly for close-delimited and chunked upstreams", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

alias_proxy.ProxyHandler.log_message = lambda self, *a: None

def run_case(chunked):
    gate = threading.Event()
    class SSEUpstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            if chunked:
                self.send_header("Transfer-Encoding", "chunked")
            else:
                self.send_header("Connection", "close")
            self.end_headers()
            def emit(payload):
                if chunked:
                    self.wfile.write(("%x\\r\\n" % len(payload)).encode() + payload + b"\\r\\n")
                else:
                    self.wfile.write(payload)
                self.wfile.flush()
            emit(b"data: first-event\\r\\n\\r\\n")
            gate.wait(timeout=2.0)
            emit(b"data: second-event\\r\\n\\r\\n")
            if chunked:
                self.wfile.write(b"0\\r\\n\\r\\n")
                self.wfile.flush()
            self.close_connection = True

    with tempfile.TemporaryDirectory() as td:
        u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
        threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        ps = alias_proxy.ProxyState(
            f"http://127.0.0.1:{u.server_address[1]}",
            {"gemini-4-neon": "group/agy-teamwork"},
            "k",
            os.path.join(td, "proxy.jsonl"),
        )
        p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
        threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        try:
            t0 = time.monotonic()
            c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=10)
            c.request(
                "POST",
                "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                body=b"{}",
                headers={"Content-Type": "application/json"},
            )
            r = c.getresponse()
            first = r.read(20)
            delay = time.monotonic() - t0
            gate.set()
            rest = r.read()
            status = r.status
            c.close()
        finally:
            gate.set()
            p.shutdown()
            u.shutdown()
            p.server_close()
            u.server_close()
        return {
            "mode": "chunked" if chunked else "close-delimited",
            "status": status,
            "first_bytes": first.decode("utf-8", "replace"),
            "rest": rest.decode("utf-8", "replace"),
            "delay_sec": round(delay, 3),
        }

print(json.dumps([run_case(False), run_case(True)]))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const cases = JSON.parse(res.stdout) as Array<{
      mode: string;
      status: number;
      first_bytes: string;
      rest: string;
      delay_sec: number;
    }>;
    expect(cases.map((c) => c.mode)).toEqual(["close-delimited", "chunked"]);
    for (const item of cases) {
      expect(item.status, item.mode).toBe(200);
      expect(item.first_bytes, item.mode).toContain("data: first-event");
      expect(item.delay_sec, item.mode).toBeLessThan(0.2);
      expect(item.rest, item.mode).toContain("data: second-event");
    }
  });

  test("both backends redact extended credential params, bracketed key[], and mock 404 bodies", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, urllib.parse
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway, alias_proxy

EXTENDED_QUERY = "password=SYNTH_PASS&refresh_token=SYNTH_REFRESH&id_token=SYNTH_ID&sig=SYNTH_SIG&auth_token=SYNTH_AUTH&key%5B%5D=SYNTH_BRACKET&alt=json"
EXTENDED_SECRETS = ["SYNTH_PASS", "SYNTH_REFRESH", "SYNTH_ID", "SYNTH_SIG", "SYNTH_AUTH", "SYNTH_BRACKET"]

with tempfile.TemporaryDirectory() as td:
    mock_log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, mock_log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request("GET", "/nope?" + EXTENDED_QUERY)
        r = c.getresponse()
        mock_body = r.read().decode("utf-8")
        mock_status = r.status
        c.close()
        c2 = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c2.request("GET", "/v1beta/models/gemini-4-neon?auth_token=AUTH_SECRET&key[]=KEY_BRACKET_SECRET&alt=json")
        r2 = c2.getresponse()
        r2.read()
        mock_status2 = r2.status
        c2.close()
    finally:
        srv.shutdown()
        srv.server_close()
    mock_raw = open(mock_log, encoding="utf-8").read()
    mock_entries = [json.loads(line) for line in mock_raw.splitlines() if line.strip()]
    mock_parsed = urllib.parse.parse_qs(urllib.parse.urlsplit(mock_entries[0]["path"]).query, keep_blank_values=True)

    seen = []
    class Upstream(http.server.BaseHTTPRequestHandler):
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
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    proxy_log = os.path.join(td, "p.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", proxy_log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request("GET", "/v1beta/models/gemini-4-neon?" + EXTENDED_QUERY)
        r = c.getresponse()
        r.read()
        proxy_status = r.status
        c.close()
    finally:
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
    proxy_raw = open(proxy_log, encoding="utf-8").read()
    proxy_entry = json.loads(proxy_raw.splitlines()[0])
    parsed_path = urllib.parse.parse_qs(urllib.parse.urlsplit(proxy_entry["path"]).query)
    parsed_up = urllib.parse.parse_qs(urllib.parse.urlsplit(proxy_entry["upstream_path"]).query)

    print(json.dumps({
        "mock_status": mock_status,
        "mock_body": mock_body,
        "mock_status2": mock_status2,
        "mock_raw": mock_raw,
        "mock_paths": [e["path"] for e in mock_entries],
        "mock_parsed": mock_parsed,
        "proxy_status": proxy_status,
        "proxy_raw": proxy_raw,
        "proxy_entry": proxy_entry,
        "parsed_path": parsed_path,
        "parsed_up": parsed_up,
        "seen": seen,
        "secrets": EXTENDED_SECRETS + ["AUTH_SECRET", "KEY_BRACKET_SECRET"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      mock_status: number;
      mock_body: string;
      mock_status2: number;
      mock_raw: string;
      mock_paths: string[];
      mock_parsed: Record<string, string[]>;
      proxy_status: number;
      proxy_raw: string;
      proxy_entry: { path: string; upstream_path: string };
      parsed_path: Record<string, string[]>;
      parsed_up: Record<string, string[]>;
      seen: string[];
      secrets: string[];
    };
    expect(data.mock_status).toBe(404);
    expect(data.mock_status2).toBe(200);
    expect(data.proxy_status).toBe(200);
    for (const secret of data.secrets) {
      expect(data.mock_raw, `mock JSONL leaked ${secret}`).not.toContain(secret);
      expect(data.mock_body, `mock 404 body leaked ${secret}`).not.toContain(secret);
      expect(data.proxy_raw, `proxy JSONL leaked ${secret}`).not.toContain(secret);
    }
    for (const parsed of [data.mock_parsed, data.parsed_path, data.parsed_up]) {
      expect(parsed.password).toEqual(["[REDACTED]"]);
      expect(parsed.refresh_token).toEqual(["[REDACTED]"]);
      expect(parsed.id_token).toEqual(["[REDACTED]"]);
      expect(parsed.sig).toEqual(["[REDACTED]"]);
      expect(parsed.auth_token).toEqual(["[REDACTED]"]);
      expect(parsed["key[]"]).toEqual(["[REDACTED]"]);
      expect(parsed.alt).toEqual(["json"]);
    }
    expect(data.mock_paths[1]).toContain("auth_token=[REDACTED]");
    expect(data.mock_paths[1]).toContain("key[]=[REDACTED]");
    expect(data.mock_paths[1]).toContain("alt=json");
    expect(data.proxy_entry.upstream_path).toContain("auth_token=[REDACTED]");
    expect(data.proxy_entry.upstream_path).toContain("key[]=[REDACTED]");
    expect(data.proxy_entry.upstream_path).toContain("alt=json");
    expect(data.seen[0]).toContain("password=SYNTH_PASS");
    expect(data.seen[0]).toContain("key%5B%5D=SYNTH_BRACKET");
  });

  test("helper, mock JSONL/stderr/404, and alias JSONL/stderr leak no semicolon secret", () => {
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
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    mock_log = os.path.join(td, "mock.jsonl")
    st = mock_gateway.ScenarioState({"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]})
    m = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, mock_log)
    threading.Thread(target=m.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    proxy_log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", proxy_log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
    length = None
    for line in captured["head"].split("\\r\\n")[1:]:
        if line.lower().startswith("content-length:"):
            length = int(line.split(":", 1)[1].strip())
    if length is not None:
        while len(captured["body"]) < length:
            d = conn.recv(65536)
            if not d:
                break
            captured["body"] += d
    else:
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
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

  test("mixed-case Text/Event-Stream streams first event before upstream EOF", () => {
    const py = `
import http.client, http.server, json, os, socket, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

def run_case(content_type):
    gate = threading.Event()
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
                gate.wait(timeout=2.0)
                self.wfile.write(b"data: two\\n\\n")
                self.wfile.flush()
            except OSError:
                pass
    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
    u.content_type = content_type
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    with tempfile.TemporaryDirectory() as td:
        log = os.path.join(td, "proxy.jsonl")
        ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
        p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
        threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
        try:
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
                    gate.set()
        finally:
            gate.set()
            s.close()
            p.shutdown()
            p.server_close()
            u.shutdown()
            u.server_close()
        total = time.monotonic() - start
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
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "real-upstream-key", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

  test("in-flight upstream request is on disk before proxy shutdown/SIGTERM and not duplicated", () => {
    const py = `
import http.server, json, os, socket, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

class SlowUpstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        time.sleep(1.0)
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
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    port = p.server_address[1]
    body = b'{"contents":[{"parts":[{"text":"timed out"}]}]}'
    req = (
        f"POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\\r\\n"
        f"Host: 127.0.0.1:{port}\\r\\nContent-Type: application/json\\r\\n"
        f"Content-Length: {len(body)}\\r\\n\\r\\n"
    ).encode() + body
    s = socket.create_connection(("127.0.0.1", port), timeout=0.25)
    s.sendall(req)
    timed_out = False
    try:
        s.recv(1024)
    except socket.timeout:
        timed_out = True
    s.close()
    time.sleep(0.05)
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

  test(
    "serializes concurrent append_log writes under state.lock",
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
                    cond.wait(timeout=0.1)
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
      const res = runPython(py, {}, 45_000);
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

  test("mock_gateway.py redacts query secrets in stderr access logs", () => {
    const py = `
import http.client, json, os, subprocess, sys, tempfile
td = tempfile.mkdtemp(prefix="mock-log-")
sc = os.path.join(td, "scenario.json")
with open(sc, "w", encoding="utf-8") as fh:
    json.dump({"models": ["gemini-4-neon"], "responses": [{"text": "hi"}]}, fh)
err_path = os.path.join(td, "mock-server.log")
with open(err_path, "w+", encoding="utf-8") as err:
    p = subprocess.Popen(
        [
            sys.executable, "-u", os.path.join(os.environ["SANDBOX_DIR"], "mock_gateway.py"),
            "--host", "127.0.0.1", "--port", "0",
            "--log", os.path.join(td, "mock.jsonl"), "--scenario", sc,
        ],
        stdout=subprocess.PIPE, stderr=err, text=True,
        env={**os.environ, "AGY_SANDBOX_SCENARIO_ROOT": td},
    )
    port = int(p.stdout.readline().split()[1])
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    statuses = []
    for path in [
        "/v1beta/models/gemini-4-neon?key=MOCK_QUERY_SECRET_123&api_key=MOCK_API_SECRET_456&alt=json",
        "/nope?token=MOCK_TOKEN_SECRET_789",
    ]:
        c.request("GET", path)
        r = c.getresponse()
        r.read()
        statuses.append(r.status)
    c.close()
    p.terminate()
    p.wait(timeout=5)
stderr_text = open(err_path, encoding="utf-8").read()
jsonl_text = open(os.path.join(td, "mock.jsonl"), encoding="utf-8").read()
print(json.dumps({"statuses": statuses, "stderr": stderr_text, "jsonl": jsonl_text}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      statuses: number[];
      stderr: string;
      jsonl: string;
    };
    expect(data.statuses).toEqual([200, 404]);
    for (const secret of [
      "MOCK_QUERY_SECRET_123",
      "MOCK_API_SECRET_456",
      "MOCK_TOKEN_SECRET_789",
    ]) {
      expect(data.stderr).not.toContain(secret);
      expect(data.jsonl).not.toContain(secret);
    }
    expect(data.stderr).toContain("key=[REDACTED]");
    expect(data.stderr).toContain("api_key=[REDACTED]");
    expect(data.stderr).toContain("token=[REDACTED]");
    expect(data.stderr).toContain("alt=json");
  });

  test("alias_proxy.py redacts query secrets in stderr access logs", () => {
    const py = `
import contextlib, http.client, http.server, io, json, os, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class Upstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_GET(self):
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    log_path = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(
        f"http://127.0.0.1:{u.server_address[1]}",
        {"gemini-4-neon": "group/agy-teamwork"},
        "k",
        log_path,
    )
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    stderr_buf = io.StringIO()
    try:
        with contextlib.redirect_stderr(stderr_buf):
            c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
            c.request(
                "GET",
                "/v1beta/models/gemini-4-neon?key=PROXY_QUERY_SECRET_ABC&access_token=PROXY_TOKEN_SECRET_DEF&alt=json",
            )
            r = c.getresponse()
            r.read()
            status = r.status
            c.close()
            time.sleep(0.05)
    finally:
        p.shutdown()
        u.shutdown()
        p.server_close()
        u.server_close()
    print(json.dumps({
        "status": status,
        "stderr": stderr_buf.getvalue(),
        "jsonl": open(log_path, encoding="utf-8").read(),
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      stderr: string;
      jsonl: string;
    };
    expect(data.status).toBe(200);
    for (const secret of ["PROXY_QUERY_SECRET_ABC", "PROXY_TOKEN_SECRET_DEF"]) {
      expect(data.stderr).not.toContain(secret);
      expect(data.jsonl).not.toContain(secret);
    }
    expect(data.stderr).toContain("key=[REDACTED]");
    expect(data.stderr).toContain("access_token=[REDACTED]");
    expect(data.stderr).toContain("alt=json");
  });

  test("queryless request lines tokenize once and query-bearing tokens still redact", () => {
    const py = `
import json, os, sys, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy, mock_gateway
long_line = "x" * 32768
mixed = '127.0.0.1 "GET /v1beta/models/m?key=SECRET_TEST&alt=json HTTP/1.1" 200 -'
out = {}
for name, mod in [("mock", mock_gateway), ("proxy", alias_proxy)]:
    t0 = time.monotonic()
    unchanged = mod.redact_log_line(long_line)
    elapsed = time.monotonic() - t0
    redacted = mod.redact_log_line(mixed)
    out[name] = {
        "unchanged": unchanged == long_line,
        "elapsed": elapsed,
        "redacted": redacted,
    }
print(json.dumps(out))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<
      string,
      { unchanged: boolean; elapsed: number; redacted: string }
    >;
    for (const name of ["mock", "proxy"]) {
      const item = data[name];
      expect(item, name).toBeDefined();
      if (item === undefined) continue;
      expect(item.unchanged, name).toBe(true);
      expect(item.elapsed, name).toBeLessThan(1);
      expect(item.redacted, name).toContain("key=[REDACTED]");
      expect(item.redacted, name).not.toContain("SECRET_TEST");
      expect(item.redacted, name).toContain("alt=json");
      expect(item.redacted, name).toContain('HTTP/1.1" 200 -');
    }
  });

  test("alias_proxy reads key from stdin, rejects argv key, and keeps argv/env clean", () => {
    const py = `
import http.client, http.server, json, os, subprocess, sys, tempfile, threading
sandbox = os.environ["SANDBOX_DIR"]
key = "PROXY_STDIN_KEY_SYNTHETIC_42"
auth_seen = []

class Upstream(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def do_GET(self):
        auth_seen.append(self.headers.get("Authorization"))
        body = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
try:
    with tempfile.TemporaryDirectory() as td:
        env = {k: v for k, v in os.environ.items() if k != "AGY_SANDBOX_MAGPIE_KEY"}
        env["AGY_SANDBOX_LOG_ROOT"] = td
        p = subprocess.Popen(
            [
                sys.executable, "-u", os.path.join(sandbox, "alias_proxy.py"),
                "--listen-host", "127.0.0.1", "--port", "0",
                "--upstream", f"http://127.0.0.1:{u.server_address[1]}",
                "--map", "gemini-4-neon=group/agy-teamwork",
                "--upstream-key-stdin",
                "--log", os.path.join(td, "proxy.jsonl"),
            ],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, env=env,
        )
        p.stdin.write(key + "\\n")
        p.stdin.flush()
        p.stdin.close()
        line = p.stdout.readline().strip()
        port = int(line.split()[1])
        cmdline = open(f"/proc/{p.pid}/cmdline", "rb").read().decode("utf-8", "replace")
        environ = open(f"/proc/{p.pid}/environ", "rb").read().decode("utf-8", "replace")
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", "/v1beta/models/gemini-4-neon?alt=json")
        r = c.getresponse()
        r.read()
        status = r.status
        c.close()
        p.terminate()
        p.wait(timeout=5)
        log_text = open(os.path.join(td, "proxy.jsonl"), encoding="utf-8").read()

        rejected = subprocess.run(
            [
                sys.executable, os.path.join(sandbox, "alias_proxy.py"),
                "--upstream-key", key,
                "--upstream", "http://127.0.0.1:1",
                "--log", os.path.join(td, "unused.jsonl"),
            ],
            capture_output=True, text=True, timeout=5,
        )
        print(json.dumps({
            "line": line,
            "status": status,
            "auth_seen": auth_seen,
            "cmdline": cmdline,
            "environ": environ,
            "log_text": log_text,
            "rejected_rc": rejected.returncode,
            "rejected_stderr": rejected.stderr,
        }))
finally:
    u.shutdown()
    u.server_close()
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      line: string;
      status: number;
      auth_seen: Array<string | null>;
      cmdline: string;
      environ: string;
      log_text: string;
      rejected_rc: number;
      rejected_stderr: string;
    };
    const key = "PROXY_STDIN_KEY_SYNTHETIC_42";
    expect(data.line).toMatch(/^PROXY_LISTENING \d+$/);
    expect(data.status).toBe(200);
    expect(data.auth_seen).toEqual([`Bearer ${key}`]);
    expect(data.cmdline).not.toContain(key);
    expect(data.cmdline).not.toContain("--upstream-key\\u0000");
    expect(data.environ).not.toContain(key);
    expect(data.log_text).not.toContain(key);
    expect(data.rejected_rc).not.toBe(0);
    expect(data.rejected_stderr).toContain("unrecognized arguments");
  });
});

describe("sandbox header redaction allowlist", () => {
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
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
        threading.Thread(target=upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        state = alias_proxy.ProxyState(
            f"http://127.0.0.1:{upstream.server_address[1]}", {}, "k", log
        )
        server = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, state)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

describe("entrypoint and run.sh security and behavior", () => {
  test("entrypoint moves key off env/argv/proc before starting proxy and agy", () => {
    const root = makeTemp("entrypoint");
    const binDir = join(root, "bin");
    const recordDir = join(root, "record");
    const homeDir = join(root, "home");
    const workspaceDir = join(root, "workspace");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(recordDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const probe = "SYNTHETIC_MAGPIE_PROBE_KEY_987654";
    const fakePython = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "-" ]; then
  if [ -f "$STUB_RECORD_DIR/backend.pid" ]; then
    exit 0
  fi
  exit 1
fi
record="$STUB_RECORD_DIR/backend.record"
{
  printf 'BACKEND_ARGC=%s\\n' "$#"
  printf 'BACKEND_ARGV=%s\\n' "$*"
  printf 'BACKEND_ARGV_HAS_KEY=%s\\n' "$(printf '%s\\n' "$@" | grep -c '${probe}' || true)"
  printf 'BACKEND_ENV_HAS_KEY=%s\\n' "$(env | grep -c '^AGY_SANDBOX_MAGPIE_KEY=' || true)"
  printf 'BACKEND_ENV_HAS_INTERNAL_FD=%s\\n' "$(env | grep -c '^AGY_SANDBOX_INTERNAL_KEY_FD=' || true)"
  printf 'BACKEND_PROC_ENV_HAS_KEY=%s\\n' "$(tr '\\0' '\\n' < "/proc/$$/environ" | grep -c '${probe}' || true)"
  printf 'BACKEND_PROC_CMDLINE_HAS_KEY=%s\\n' "$(tr '\\0' ' ' < "/proc/$$/cmdline" | grep -c '${probe}' || true)"
} > "$record"
IFS= read -r key || true
printf 'BACKEND_STDIN_KEY=%s\\n' "$key" >> "$record"
printf '%s\\n' "$$" > "$STUB_RECORD_DIR/backend.pid"
exec sleep 30
`;
    const fakeAgy = `#!/usr/bin/env bash
set -euo pipefail
record="$STUB_RECORD_DIR/agy.record"
backend_pid="$(cat "$STUB_RECORD_DIR/backend.pid" 2>/dev/null || true)"
{
  printf 'AGY_ARGC=%s\\n' "$#"
  printf 'AGY_ARGV=%s\\n' "$*"
  printf 'AGY_ARGV_HAS_KEY=%s\\n' "$(printf '%s\\n' "$@" | grep -c '${probe}' || true)"
  printf 'AGY_ENV_HAS_KEY=%s\\n' "$(env | grep -c '^AGY_SANDBOX_MAGPIE_KEY=' || true)"
  printf 'AGY_ENV_HAS_INTERNAL_FD=%s\\n' "$(env | grep -c '^AGY_SANDBOX_INTERNAL_KEY_FD=' || true)"
  printf 'AGY_PROC_ENV_HAS_KEY=%s\\n' "$(tr '\\0' '\\n' < "/proc/$$/environ" | grep -c '${probe}' || true)"
  printf 'AGY_PROC_CMDLINE_HAS_KEY=%s\\n' "$(tr '\\0' ' ' < "/proc/$$/cmdline" | grep -c '${probe}' || true)"
  printf 'AGY_PARENT_PROC_ENV_HAS_KEY=%s\\n' "$(tr '\\0' '\\n' < "/proc/$PPID/environ" | grep -c '${probe}' || true)"
  printf 'BACKEND_PID_PRESENT=%s\\n' "$([ -n "$backend_pid" ] && echo 1 || echo 0)"
  if [ -n "$backend_pid" ] && [ -r "/proc/$backend_pid/environ" ]; then
    printf 'BACKEND_PROC_ENV_HAS_KEY=%s\\n' "$(tr '\\0' '\\n' < "/proc/$backend_pid/environ" | grep -c '${probe}' || true)"
    printf 'BACKEND_PROC_CMDLINE_HAS_KEY=%s\\n' "$(tr '\\0' ' ' < "/proc/$backend_pid/cmdline" | grep -c '${probe}' || true)"
  else
    printf 'BACKEND_PROC_READABLE=0\\n'
  fi
} > "$record"
exit 0
`;
    const pythonStub = join(binDir, "python3");
    const agyStub = join(binDir, "agy");
    writeFileSync(pythonStub, fakePython);
    writeFileSync(agyStub, fakeAgy);
    chmodSync(pythonStub, 0o755);
    chmodSync(agyStub, 0o755);

    const res = spawnSync("bash", [join(SANDBOX_DIR, "entrypoint.sh")], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        HOME: homeDir,
        STUB_RECORD_DIR: recordDir,
        AGY_SANDBOX_HOME: homeDir,
        AGY_SANDBOX_WORKSPACE: workspaceDir,
        AGY_SANDBOX_BACKEND: "magpie",
        AGY_SANDBOX_INTERACTIVE: "1",
        AGY_SANDBOX_MODEL: "gemini-4-neon",
        AGY_SANDBOX_MAGPIE_URL: "http://127.0.0.1:1",
        AGY_SANDBOX_MAGPIE_KEY: probe,
      },
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).not.toContain(probe);

    function parseRecord(path: string): Record<string, string> {
      const out: Record<string, string> = {};
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const idx = line.indexOf("=");
        if (idx < 0) continue;
        out[line.slice(0, idx)] = line.slice(idx + 1);
      }
      return out;
    }

    const backend = parseRecord(join(recordDir, "backend.record"));
    expect(backend.BACKEND_STDIN_KEY).toBe(probe);
    expect(backend.BACKEND_ARGV_HAS_KEY).toBe("0");
    expect(backend.BACKEND_ARGV).toContain("--upstream-key-stdin");
    expect(backend.BACKEND_ARGV).not.toMatch(/--upstream-key(?!-stdin)/);
    expect(backend.BACKEND_ENV_HAS_KEY).toBe("0");
    expect(backend.BACKEND_ENV_HAS_INTERNAL_FD).toBe("0");
    expect(backend.BACKEND_PROC_ENV_HAS_KEY).toBe("0");
    expect(backend.BACKEND_PROC_CMDLINE_HAS_KEY).toBe("0");

    const agy = parseRecord(join(recordDir, "agy.record"));
    expect(agy.AGY_ARGV_HAS_KEY).toBe("0");
    expect(agy.AGY_ENV_HAS_KEY).toBe("0");
    expect(agy.AGY_ENV_HAS_INTERNAL_FD).toBe("0");
    expect(agy.AGY_PROC_ENV_HAS_KEY).toBe("0");
    expect(agy.AGY_PROC_CMDLINE_HAS_KEY).toBe("0");
    expect(agy.AGY_PARENT_PROC_ENV_HAS_KEY).toBe("0");
    expect(agy.BACKEND_PID_PRESENT).toBe("1");
    expect(agy.BACKEND_PROC_ENV_HAS_KEY).toBe("0");
    expect(agy.BACKEND_PROC_CMDLINE_HAS_KEY).toBe("0");
  }, 30_000);

  test("compose does not declare the magpie key and run.sh forwards it with -e at runtime", () => {
    const compose = readFileSync(join(SANDBOX_DIR, "compose.yaml"), "utf8");
    expect(compose).not.toContain("AGY_SANDBOX_MAGPIE_KEY");
    expect(compose).not.toContain("magpie-agy");
    const runner = readFileSync(RUN_SH, "utf8");
    expect(runner).toContain("RUN_ENV+=(-e AGY_SANDBOX_MAGPIE_KEY)");
    expect(runner).toMatch(/"\$\{COMPOSE\[@\]\}" run --rm "\$\{RUN_ENV\[@\]\}"/);
    const entrypoint = readFileSync(join(SANDBOX_DIR, "entrypoint.sh"), "utf8");
    expect(entrypoint).toContain("unset AGY_SANDBOX_MAGPIE_KEY");
    expect(entrypoint).toContain("--upstream-key-stdin");
    expect(entrypoint).not.toMatch(/--upstream-key(?!-stdin)/);
    const proxy = readFileSync(join(SANDBOX_DIR, "alias_proxy.py"), "utf8");
    expect(proxy).toContain("--upstream-key-stdin");
    expect(proxy).not.toMatch(/--upstream-key(?!-stdin)/);
  });

  test("healthz payloads identify the expected backend service", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway, alias_proxy

with tempfile.TemporaryDirectory() as td:
    st = mock_gateway.ScenarioState({"models": ["m1"], "responses": [{"text": "hi"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, os.path.join(td, "m.jsonl"))
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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
    threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", os.path.join(td, "p.jsonl"))
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

  test("entrypoint fails closed when backend exits or a foreign listener answers /healthz", () => {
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
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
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

  test("compose passes AGY_VERSION/AGY_SHA256 build args and ships a no-build override", () => {
    const compose = readFileSync(COMPOSE_YAML, "utf8");
    expect(compose).toMatch(
      /build:\s*\n\s+context:\s*\.\s*\n\s+dockerfile:\s*Dockerfile\s*\n\s+args:\s*\n\s+AGY_VERSION:\s*\$\{AGY_VERSION:-1\.6\.4\}\s*\n\s+AGY_SHA256:\s*\$\{AGY_SHA256:-043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9\}\s*\n\s+AGY_TARBALL_SHA256:\s*\$\{AGY_TARBALL_SHA256:-67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0\}/,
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
        'printf \'ENV AGY_VERSION=%s AGY_SHA256=%s TARBALL=%s\\n\' "${AGY_VERSION-}" "${AGY_SHA256-}" "${AGY_TARBALL_SHA256-}" >> "$FAKE_DOCKER_LOG"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(dockerStub, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      HOME: home,
      FAKE_DOCKER_LOG: logPath,
      AGY_VERSION: "1.6.5",
      AGY_SHA256: "deadbeef",
      AGY_TARBALL_SHA256: "cafebabe",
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
    expect(envLine).toBe("ENV AGY_VERSION=1.6.5 AGY_SHA256=deadbeef TARBALL=cafebabe");

    writeFileSync(logPath, "");
    const envDefault: NodeJS.ProcessEnv = { ...env };
    delete envDefault.AGY_VERSION;
    delete envDefault.AGY_SHA256;
    delete envDefault.AGY_TARBALL_SHA256;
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
      "ENV AGY_VERSION=1.6.4 AGY_SHA256=043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9 TARBALL=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0",
    );
  });

  test("rejects invalid or missing --backend with exit 64 before invoking docker", () => {
    const root = makeTemp("run-backend-invalid");
    const binDir = join(root, "bin");
    const logPath = join(root, "docker-calls.log");
    const home = join(root, "home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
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
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_DOCKER_LOG: logPath,
      HOME: home,
    };
    delete env.AGY_SANDBOX_MAGPIE_KEY;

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
  });

  test("dispatches valid mock and magpie backends to the expected compose service", () => {
    const root = makeTemp("run-backend-valid");
    const binDir = join(root, "bin");
    const logPath = join(root, "docker-calls.log");
    const home = join(root, "home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(home, { recursive: true });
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
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_DOCKER_LOG: logPath,
      HOME: home,
    };
    delete env.AGY_SANDBOX_MAGPIE_KEY;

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
  });

  test("run.sh passes the requested --team-id into the compose child environment", () => {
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
  });
});

describe("sandbox container files and smoke scenario contract", () => {
  test("container files exist with pinned binary, offline mock default, magpie profile, and gateway smoke scenario", () => {
    const files = [
      "Dockerfile",
      "compose.yaml",
      "entrypoint.sh",
      "mock_gateway.py",
      "alias_proxy.py",
      "run.sh",
      "dump.sh",
      "README.md",
      "scenarios/teamwork-smoke.json",
    ];
    for (const rel of files) {
      expect(existsSync(join(SANDBOX_DIR, rel)), rel).toBe(true);
    }
    const dockerfile = readFileSync(join(SANDBOX_DIR, "Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9",
    );
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).not.toContain("AGY_SANDBOX_MAGPIE_KEY");
    expect(dockerfile).not.toContain("magpie-agy");
    const compose = readFileSync(join(SANDBOX_DIR, "compose.yaml"), "utf8");
    expect(compose).toContain("network_mode: none");
    expect(compose).toContain("profiles: [\"magpie\"]");
    expect(compose).toContain("network_mode: host");
    expect(compose).toContain("group/agy-teamwork");
    const entrypoint = readFileSync(join(SANDBOX_DIR, "entrypoint.sh"), "utf8");
    expect(entrypoint).toContain("--gateway-model");
    expect(entrypoint).toContain("AGY_SANDBOX_INTERACTIVE");
    expect(entrypoint).toContain("/audit/.audit-traces/bin/trace-agy.sh");
    const runner = readFileSync(RUN_SH, "utf8");
    expect(runner).toContain("--interactive");
    expect(runner).toContain("dump.sh");
    const scenario = JSON.parse(
      readFileSync(join(SANDBOX_DIR, "scenarios", "teamwork-smoke.json"), "utf8"),
    ) as {
      models: string[];
      responses: Array<{
        parts?: Array<{ functionCall?: { name?: string; args?: { TypeName?: string } } }>;
      }>;
    };
    expect(scenario.models).toContain("gemini-4-neon");
    expect(scenario.responses[0]?.parts?.[0]?.functionCall?.name).toBe("invoke_subagent");
    expect(scenario.responses[0]?.parts?.[0]?.functionCall?.args?.TypeName).toBe("teamwork");
  });
});

describe("sandbox path confinement and response hardening", () => {
  test("load_scenario rejects traversal, outside paths, and symlink escapes", () => {
    const py = `
import json, os, sys, tempfile
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

with tempfile.TemporaryDirectory() as td:
    root = os.path.join(td, "allowed")
    outside = os.path.join(td, "outside")
    os.makedirs(root)
    os.makedirs(outside)
    payload = {"models": ["gemini-4-neon"], "responses": [{"text": "ok"}]}
    good = os.path.join(root, "good.json")
    bad = os.path.join(outside, "bad.json")
    json.dump(payload, open(good, "w", encoding="utf-8"))
    json.dump(payload, open(bad, "w", encoding="utf-8"))
    link = os.path.join(root, "link.json")
    os.symlink(bad, link)
    results = {}
    cases = {
        "inside": good,
        "outside": bad,
        "symlink": link,
        "dotdot": os.path.join(root, "..", "outside", "bad.json"),
    }
    for name, path in cases.items():
        try:
            mock_gateway.load_scenario(path, root)
            results[name] = "accepted"
        except ValueError as exc:
            results[name] = "ValueError: " + str(exc)
    try:
        mock_gateway.load_scenario(good, "/")
        results["root"] = "accepted"
    except ValueError as exc:
        results["root"] = "ValueError: " + str(exc)
    print(json.dumps(results))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<string, string>;
    expect(data.inside).toBe("accepted");
    expect(data.root).toBe("accepted");
    for (const name of ["outside", "symlink", "dotdot"]) {
      expect(data[name], name).toMatch(/^ValueError: scenario path .* outside allowed directory/);
    }
  });

  test("log path confinement rejects outside and symlink escapes, including at the CLI boundary", () => {
    const py = `
import json, os, subprocess, sys, tempfile
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import sandbox_paths

sandbox = os.environ["SANDBOX_DIR"]
with tempfile.TemporaryDirectory() as td:
    root = os.path.join(td, "logs")
    outside = os.path.join(td, "outside")
    os.makedirs(root)
    os.makedirs(outside)
    inner = os.path.join(root, "proxy.jsonl")
    outer = os.path.join(outside, "proxy.jsonl")
    link = os.path.join(root, "link.jsonl")
    os.symlink(outer, link)
    results = {}
    for name, path in {
        "inside": inner,
        "outside": outer,
        "symlink": link,
        "dotdot": os.path.join(root, "..", "outside", "proxy.jsonl"),
    }.items():
        try:
            sandbox_paths.resolve_within(path, root, "log path")
            results[name] = "accepted"
        except ValueError as exc:
            results[name] = "ValueError: " + str(exc)
    try:
        sandbox_paths.resolve_within(inner, "/", "log path")
        results["root"] = "accepted"
    except ValueError as exc:
        results["root"] = "ValueError: " + str(exc)
    env = {**os.environ, "AGY_SANDBOX_LOG_ROOT": root}
    rejected = subprocess.run(
        [
            sys.executable, os.path.join(sandbox, "alias_proxy.py"),
            "--upstream", "http://127.0.0.1:1",
            "--log", outer,
        ],
        capture_output=True, text=True, env=env, timeout=5,
    )
    results["cli_rc"] = str(rejected.returncode)
    results["cli_stderr"] = rejected.stderr
    print(json.dumps(results))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<string, string>;
    expect(data.inside).toBe("accepted");
    expect(data.root).toBe("accepted");
    for (const name of ["outside", "symlink", "dotdot"]) {
      expect(data[name], name).toMatch(/^ValueError: log path .* outside allowed directory/);
    }
    expect(data.cli_rc).not.toBe("0");
    expect(data.cli_stderr).toContain("outside allowed directory");
  });

  test("sanitize_upstream_path rejects traversal and proxy returns 400 without forwarding", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

seen = []
class Upstream(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        seen.append(self.path)
        body = b'{}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=u.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
with tempfile.TemporaryDirectory() as td:
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {}, "k", os.path.join(td, "p.jsonl"))
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
        c.request("GET", "/v1beta/models/gemini-4-neon:generateContent/..%2f..%2fsecret?alt=json")
        r = c.getresponse()
        status = r.status
        body = r.read().decode("utf-8")
        c.close()
        good = alias_proxy.sanitize_upstream_path("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=a%20b")
    finally:
        p.shutdown()
        p.server_close()
        u.shutdown()
        u.server_close()
    bad_results = []
    for bad in ["/v1beta/models/../secret", "/v1beta/models/%2e%2e/secret", "/..", "relative"]:
        try:
            alias_proxy.sanitize_upstream_path(bad)
            bad_results.append("accepted")
        except ValueError:
            bad_results.append("rejected")
    print(json.dumps({
        "status": status,
        "body": body,
        "bad_results": bad_results,
        "good": good,
        "seen": seen,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      body: string;
      bad_results: string[];
      good: string;
      seen: string[];
    };
    expect(data.status).toBe(400);
    expect(JSON.parse(data.body).error.code).toBe(400);
    expect(data.bad_results).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect(data.good).toBe("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=a%20b");
    expect(data.seen).toEqual([]);
  });

  test("mock JSON responses escape HTML-sensitive characters and send nosniff", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_gateway

payload = {"x": "</script><b>&\\u2028\\u2029"}
encoded = mock_gateway.encode_json(payload)
decoded = json.loads(encoded.decode("utf-8"))
raw_text = encoded.decode("utf-8")
assert decoded == payload
assert "<" not in raw_text and ">" not in raw_text and "&" not in raw_text
assert "\\\\u003c" in raw_text and "\\\\u003e" in raw_text and "\\\\u0026" in raw_text

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "m.jsonl")
    st = mock_gateway.ScenarioState({"models": ["m1"], "responses": [{"text": "ok"}]})
    srv = mock_gateway.MockServer(("127.0.0.1", 0), mock_gateway.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        c.request("GET", "/healthz")
        r = c.getresponse()
        nosniff = r.getheader("X-Content-Type-Options")
        body = json.loads(r.read().decode("utf-8"))
        c.close()
    finally:
        srv.shutdown()
        srv.server_close()
    print(json.dumps({"nosniff": nosniff, "ok": body.get("ok"), "decoded": decoded}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      nosniff: string | null;
      ok: boolean;
      decoded: { x: string };
    };
    expect(data.nosniff).toBe("nosniff");
    expect(data.ok).toBe(true);
    expect(data.decoded.x).toBe("</script><b>&\u2028\u2029");
  });
});
