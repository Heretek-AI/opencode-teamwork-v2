import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

/**
 * opencode-sandbox contract suite (runs without Docker / network / LLM spend):
 * - mock_openai_gateway.py: route-aware concurrent cursors, flat fallback,
 *   SSE tool_calls framing, placeholder resolution, /v1/models, /healthz,
 *   scenario switching, validation, request-time errors, redaction.
 * - openai_alias_proxy.py: JSON body model rewrite, SSE pass-through,
 *   stdin-only upstream key isolation, header stripping, redaction, healthz.
 * - bundle.py / scorecard.py / suite_runner.py: manifests, status aggregation,
 *   report.json/report.md, JSONL parsing, assertion evaluation.
 * - Dockerfile / compose.yaml / run.sh / entrypoint.sh / dump.sh / scenarios:
 *   pins, network modes, key isolation contract and Tier 1 tool coverage.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "opencode-sandbox");
const AGY_SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const RUN_SH = join(SANDBOX_DIR, "run.sh");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");
const ENTRYPOINT_SH = join(SANDBOX_DIR, "entrypoint.sh");
const COMPOSE_YAML = join(SANDBOX_DIR, "compose.yaml");
const NOBUILD_YAML = join(SANDBOX_DIR, "compose.nobuild.yaml");
const DOCKERFILE = join(SANDBOX_DIR, "Dockerfile");
const SCENARIOS_DIR = join(SANDBOX_DIR, "scenarios");
const EXPECTED_TOOLS = [
  "teamwork_ping",
  "teamwork_run_create",
  "teamwork_run_list",
  "teamwork_board_post",
  "teamwork_board_read",
  "teamwork_board_wait",
  "teamwork_monitor_wait",
  "teamwork_view_write",
  "teamwork_plan_write",
  "teamwork_swarm_add",
  "teamwork_swarm_status",
  "teamwork_swarm_kill",
  "teamwork_swarm_prompt",
  "teamwork_swarm_model",
  "teamwork_swarm_models",
  "teamwork_swarm_title",
  "teamwork_swarm_channel",
  "teamwork_workflow_run",
  "teamwork_workflow_status",
  "teamwork_start",
  "teamwork_interview",
  "teamwork_plan",
  "teamwork_spawn",
  "teamwork_rotate",
  "teamwork_gate",
  "teamwork_status",
];
const REQUIRED_ASSERTION_KEYS = [
  "exit_code",
  "required_tools",
  "ordered_tools",
  "forbidden_tools",
  "expect_files",
  "expect_xdg_files",
  "expect_board_contains",
  "expect_stderr_absent",
];

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-opencode-sandbox-${label}-`));
  tempRoots.push(root);
  return root;
}

function runPython(
  script: string,
  env: Record<string, string | undefined> = {},
  timeout = 30_000,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("python3", ["-c", script], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout,
    env: { ...process.env, SANDBOX_DIR, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("mock_openai_gateway.py route-aware protocol", () => {
  test("routes match top-to-bottom with independent concurrent cursors, SSE tool_calls, placeholder resolution and flat fallback", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    scenario = {
        "id": "routes-probe",
        "models": ["mock-swarm"],
        "routes": [
            {
                "id": "coordinator",
                "match": {"systemContains": "COORDINATOR_MARKER"},
                "responses": [
                    {"tool_calls": [{"name": "teamwork_run_create", "arguments": {"goal": "probe"}}]},
                    {"text": "COORD-SECOND"},
                ],
            },
            {
                "id": "worker",
                "match": {"systemContains": "WORKER_MARKER"},
                "responses": [
                    {"tool_calls": [{"name": "teamwork_board_post", "arguments": {"runId": "{{runId}}", "from": "{{memberName}}", "kind": "done", "text": "[done] brief=#1 ok"}}]},
                    {"text": "WORKER-SECOND"},
                ],
            },
        ],
        "fallback": {"text": "FALLBACK"},
    }
    state = m.ScenarioState(scenario)
    srv = m.MockServer(("127.0.0.1", 0), m.MockHandler, state, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    port = srv.server_address[1]

    def post(body):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        raw = json.dumps(body).encode()
        c.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json", "Authorization": "Bearer SECRET_TOKEN"})
        r = c.getresponse()
        data = r.read().decode("utf-8")
        headers = {k.lower(): v for k, v in r.getheaders()}
        status = r.status
        c.close()
        return status, headers, data

    def sse_events(body):
        status, headers, data = post(body)
        chunks = [chunk for chunk in data.split("\\n\\n") if chunk]
        events = []
        for chunk in chunks:
            if chunk == "data: [DONE]":
                events.append("[DONE]")
            else:
                events.append(json.loads(chunk[len("data: "):]))
        return status, headers, events

    coord = {"model": "mock-swarm", "messages": [{"role": "system", "content": "COORDINATOR_MARKER"}, {"role": "user", "content": "go"}], "stream": False}
    worker = {
        "model": "mock-swarm",
        "messages": [
            {"role": "system", "content": "WORKER_MARKER"},
            {"role": "user", "content": "[teamwork brief]\\nrunId: run-probe\\nmemberName: alpha\\nbriefSeq: 1\\n"},
        ],
        "stream": True,
    }
    try:
        status0, _, raw0 = post(coord)
        first = json.loads(raw0)
        worker_status, worker_headers, worker_events = sse_events(worker)
        status_unmatched, _, raw_unmatched = post({"model": "mock-swarm", "messages": [{"role": "system", "content": "TITLE"}], "stream": False})
        status1, _, raw1 = post(coord)
        worker_status2, worker_headers2, worker_events2 = sse_events(worker)
    finally:
        srv.shutdown()
        srv.server_close()

    raw_log = open(log, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    worker_tool_delta = [event for event in worker_events if isinstance(event, dict) and event.get("choices", [{}])[0].get("delta", {}).get("tool_calls")]
    print(json.dumps({
        "status0": status0,
        "first_choice": first["choices"][0],
        "first_usage": first.get("usage"),
        "worker_status": worker_status,
        "worker_content_type": worker_headers.get("content-type"),
        "worker_tool_delta": worker_tool_delta,
        "worker_last": worker_events[-1],
        "worker_event_count": len(worker_events),
        "unmatched_status": status_unmatched,
        "unmatched_text": json.loads(raw_unmatched)["choices"][0]["message"]["content"],
        "second_coord": json.loads(raw1)["choices"][0]["message"]["content"],
        "second_worker_events": [e for e in worker_events2 if isinstance(e, dict)],
        "entries": entries,
        "raw_log": raw_log,
        "health": json.loads(http.client.HTTPConnection("127.0.0.1", port, timeout=1).getresponse().read().decode()) if False else None,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status0: number;
      first_choice: { message: { tool_calls: Array<{ function: { name: string; arguments: string } }> }; finish_reason: string };
      first_usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      worker_status: number;
      worker_content_type: string;
      worker_tool_delta: Array<{ choices: Array<{ delta: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }> }>;
      worker_last: string;
      worker_event_count: number;
      unmatched_status: number;
      unmatched_text: string;
      second_coord: string;
      second_worker_events: Array<{ choices: Array<{ delta: { content?: string } }> }>;
      entries: Array<Record<string, unknown>>;
      raw_log: string;
    };
    expect(data.status0).toBe(200);
    expect(data.first_choice.message.tool_calls[0]?.function.name).toBe("teamwork_run_create");
    expect(JSON.parse(data.first_choice.message.tool_calls[0]!.function.arguments) as unknown).toEqual({ goal: "probe" });
    expect(data.first_choice.finish_reason).toBe("tool_calls");
    expect(data.first_usage.prompt_tokens).toBeGreaterThan(0);
    expect(data.worker_status).toBe(200);
    expect(data.worker_content_type).toBe("text/event-stream");
    expect(data.worker_last).toBe("[DONE]");
    expect(data.worker_event_count).toBe(4);
    expect(data.worker_tool_delta[0]?.choices[0]?.delta.tool_calls[0]?.function.name).toBe("teamwork_board_post");
    expect(
      JSON.parse(data.worker_tool_delta[0]!.choices[0]!.delta.tool_calls[0]!.function.arguments) as unknown,
    ).toEqual({
      runId: "run-probe",
      from: "alpha",
      kind: "done",
      text: "[done] brief=#1 ok",
    });
    expect(data.unmatched_status).toBe(200);
    expect(data.unmatched_text).toBe("FALLBACK");
    expect(data.second_coord).toBe("COORD-SECOND");
    expect(data.second_worker_events[0]?.choices[0]?.delta?.content).toBe("WORKER-SECOND");

    const inference = data.entries.filter((entry) => entry["kind"] === "inference");
    expect(inference).toHaveLength(5);
    expect(inference.map((entry) => entry["route_id"])).toEqual([
      "coordinator",
      "worker",
      null,
      "coordinator",
      "worker",
    ]);
    expect(inference[1]?.["headers"]).toMatchObject({ Authorization: "[REDACTED]" });
    expect(data.raw_log).not.toContain("SECRET_TOKEN");
    expect(data.raw_log).toContain('"response_kind": "tool_calls"');
  });

  test("flat responses remain backward compatible, model list and health work, and request-time scenario errors log 500", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "flat.jsonl")
    scenario = {
        "id": "flat-probe",
        "models": ["mock-swarm", "second-model"],
        "responses": [
            {"text": "FLAT-ONE"},
            {"tool_calls": [{"name": "teamwork_ping", "arguments": {"message": "x"}}]},
        ],
        "fallback": {"text": "FLAT-FALLBACK"},
    }
    state = m.ScenarioState(scenario)
    srv = m.MockServer(("127.0.0.1", 0), m.MockHandler, state, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    port = srv.server_address[1]

    def req(method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        raw = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if raw is not None else {}
        c.request(method, path, body=raw, headers=headers)
        r = c.getresponse()
        data = r.read().decode("utf-8")
        status = r.status
        c.close()
        return status, data

    try:
        health = json.loads(req("GET", "/healthz")[1])
        models = json.loads(req("GET", "/v1/models")[1])
        flat1 = json.loads(req("POST", "/v1/chat/completions?api_key=FLAT_SECRET", {"model": "mock-swarm", "messages": []})[1])
        flat2 = json.loads(req("POST", "/v1/chat/completions", {"model": "mock-swarm", "messages": []})[1])
        flat3 = json.loads(req("POST", "/v1/chat/completions", {"model": "mock-swarm", "messages": []})[1])
        not_found_status, not_found_body = req("POST", "/missing?token=NOT_FOUND_SECRET", {"x": 1})
        # Dynamic load replaces the scenario and resets cursors.
        control = json.loads(req("POST", "/__sandbox/scenario", {"id": "swap", "models": ["swap-model"], "responses": [{"text": "SWAPPED"}]})[1])
        after_swap = json.loads(req("POST", "/v1/chat/completions", {"model": "swap-model", "messages": []})[1])
        # A request-time malformed response (unresolved placeholder) returns logged 500.
        req("POST", "/__sandbox/scenario", {"id": "broken", "responses": [{"tool_calls": [{"name": "teamwork_ping", "arguments": {"message": "{{missing}}"}}]}]})
        broken_status, broken_body = req("POST", "/v1/chat/completions", {"model": "mock-swarm", "messages": []})
    finally:
        srv.shutdown()
        srv.server_close()
    raw_log = open(log, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    print(json.dumps({
        "health": health,
        "models": [item["id"] for item in models["data"]],
        "flat_texts": [flat1["choices"][0]["message"]["content"], flat2["choices"][0]["message"]["tool_calls"][0]["function"]["name"], flat3["choices"][0]["message"]["content"]],
        "not_found_status": not_found_status,
        "not_found_body": not_found_body,
        "control": control,
        "after_swap": after_swap["choices"][0]["message"]["content"],
        "broken_status": broken_status,
        "broken_error": json.loads(broken_body)["error"],
        "paths": [entry.get("path") for entry in entries],
        "raw_log": raw_log,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      health: { ok: boolean; backend: string; inference_requests: number };
      models: string[];
      flat_texts: string[];
      not_found_status: number;
      not_found_body: string;
      control: { ok: boolean; id: string };
      after_swap: string;
      broken_status: number;
      broken_error: { code: number; message: string };
      paths: string[];
      raw_log: string;
    };
    expect(data.health).toMatchObject({ ok: true, backend: "mock", inference_requests: 0 });
    expect(data.models).toEqual(["mock-swarm", "second-model"]);
    expect(data.flat_texts).toEqual(["FLAT-ONE", "teamwork_ping", "FLAT-FALLBACK"]);
    expect(data.not_found_status).toBe(404);
    expect(data.not_found_body).not.toContain("NOT_FOUND_SECRET");
    expect(data.control).toEqual({ ok: true, id: "swap" });
    expect(data.after_swap).toBe("SWAPPED");
    expect(data.broken_status).toBe(500);
    expect(data.broken_error.code).toBe(500);
    expect(data.broken_error.message).toContain("placeholder");
    expect(data.paths).toContain("/v1/chat/completions?api_key=[REDACTED]");
    expect(data.paths).toContain("/missing?token=[REDACTED]");
    expect(data.raw_log).not.toContain("FLAT_SECRET");
    expect(data.raw_log).not.toContain("NOT_FOUND_SECRET");
  });

  test("scenario validation rejects malformed routes, matches, responses and fallbacks", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m

bad = {
    "routes_not_list": {"routes": "nope"},
    "route_not_object": {"routes": ["nope"]},
    "route_missing_id": {"routes": [{"match": {"systemContains": "x"}, "responses": []}]},
    "route_missing_match": {"routes": [{"id": "r", "responses": []}]},
    "route_unknown_match": {"routes": [{"id": "r", "match": {"bogus": "x"}, "responses": []}]},
    "route_empty_match": {"routes": [{"id": "r", "match": {}, "responses": []}]},
    "route_duplicate_id": {"routes": [{"id": "r", "match": {"systemContains": "x"}, "responses": []}, {"id": "r", "match": {"systemContains": "y"}, "responses": []}]},
    "route_responses_not_list": {"routes": [{"id": "r", "match": {"systemContains": "x"}, "responses": "nope"}]},
    "response_no_text_or_tool": {"responses": [{"other": 1}]},
    "tool_calls_not_list": {"responses": [{"tool_calls": {}}]},
    "tool_call_no_name": {"responses": [{"tool_calls": [{"arguments": {}}]}]},
    "tool_call_bad_args": {"responses": [{"tool_calls": [{"name": "x", "arguments": []}]}]},
    "fallback_bad": {"fallback": 42},
    "models_bad": {"models": [123]},
}
results = {}
for name, payload in bad.items():
    try:
        m.validate_scenario(payload)
        results[name] = "accepted"
    except ValueError as exc:
        results[name] = "ValueError: " + str(exc)
good = {"id": "good", "models": ["mock-swarm"], "routes": [{"id": "coord", "match": {"systemContains": "coord"}, "responses": [{"text": "ok"}]}], "fallback": {"text": "fb"}}
try:
    m.validate_scenario(good)
    results["good"] = "accepted"
except Exception as exc:
    results["good"] = type(exc).__name__ + ": " + str(exc)
print(json.dumps(results))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as Record<string, string>;
    for (const key of Object.keys(data)) {
      if (key === "good") continue;
      expect(data[key], key).toMatch(/^ValueError:/);
    }
    expect(data.good).toBe("accepted");
  });
});

describe("openai_alias_proxy.py model rewrite, streaming and key isolation", () => {
  test("rewrites the JSON body model, streams SSE promptly, strips client credentials, redacts logs and reports health", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import openai_alias_proxy as proxy

with tempfile.TemporaryDirectory() as td:
    seen = []
    class Upstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_GET(self):
            seen.append({"path": self.path, "body": None, "headers": {k.lower(): v for k, v in self.headers.items()}})
            payload = b'{"object":"list","data":[]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            body = json.loads(raw.decode("utf-8")) if raw else None
            seen.append({"path": self.path, "body": body, "headers": {k.lower(): v for k, v in self.headers.items()}})
            if self.path.startswith("/v1/chat/completions"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b'data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\\n\\n')
                self.wfile.flush()
                time.sleep(0.02)
                self.wfile.write(b'data: [DONE]\\n\\n')
                self.wfile.flush()
                self.close_connection = True
                return
            payload = b'{"object":"list","data":[]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
    upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    log = os.path.join(td, "proxy.jsonl")
    state = proxy.ProxyState(
        f"http://127.0.0.1:{upstream.server_address[1]}",
        {"mock-swarm": "group/upstream"},
        "UPSTREAM_KEY_SECRET",
        log,
    )
    server = proxy.ProxyServer(("127.0.0.1", 0), proxy.ProxyHandler, state)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    port = server.server_address[1]
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        body = json.dumps({"model": "mock-swarm", "stream": True, "messages": [{"role": "user", "content": "hi"}]}).encode()
        conn.request("POST", "/v1/chat/completions?api_key=QUERY_SECRET", body=body, headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer CLIENT_SECRET",
            "X-Api-Key": "CLIENT_SECRET_2",
        })
        response = conn.getresponse()
        first = response.read(30)
        rest = response.read()
        status = response.status
        conn.close()
        conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn2.request("GET", "/v1/models?token=MODELS_SECRET", headers={"Authorization": "Bearer CLIENT_SECRET"})
        models_response = conn2.getresponse()
        models_body = models_response.read().decode()
        models_status = models_response.status
        conn2.close()
        health_conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        health_conn.request("GET", "/healthz")
        health = json.loads(health_conn.getresponse().read().decode())
        health_conn.close()
    finally:
        server.shutdown()
        upstream.shutdown()
        server.server_close()
        upstream.server_close()
    raw_log = open(log, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    print(json.dumps({
        "status": status,
        "first": first.decode("utf-8", "replace"),
        "rest": rest.decode("utf-8", "replace"),
        "models_status": models_status,
        "models_body": models_body,
        "health": health,
        "seen": seen,
        "entries": entries,
        "raw_log": raw_log,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      first: string;
      rest: string;
      models_status: number;
      models_body: string;
      health: { ok: boolean; backend: string; proxy_requests: number };
      seen: Array<{ path: string; body: { model?: string } | null; headers: Record<string, string> }>;
      entries: Array<Record<string, unknown>>;
      raw_log: string;
    };
    expect(data.status).toBe(200);
    expect(data.first + data.rest).toContain("hello");
    expect(data.rest).toContain("[DONE]");
    expect(data.models_status).toBe(200);
    expect(data.models_body).toContain('"object":"list"');
    expect(data.health).toEqual({ ok: true, backend: "magpie", proxy_requests: 2 });
    expect(data.seen[0]?.path).toBe("/v1/chat/completions?api_key=QUERY_SECRET");
    expect(data.seen[0]?.body?.model).toBe("group/upstream");
    expect(data.seen[0]?.headers.authorization).toBe("Bearer UPSTREAM_KEY_SECRET");
    expect(data.seen[0]?.headers["x-api-key"]).toBeUndefined();
    const pending = data.entries.filter((entry) => entry["phase"] === "pending");
    const completed = data.entries.filter((entry) => entry["phase"] === "completed");
    expect(pending).toHaveLength(2);
    expect(completed).toHaveLength(2);
    expect(pending[0]).toMatchObject({
      seq: 1,
      phase: "pending",
      original_model: "mock-swarm",
      mapped_model: "group/upstream",
    });
    expect(pending[0]?.["upstream_status"]).toBeUndefined();
    expect(completed[0]).toMatchObject({
      seq: 1,
      phase: "completed",
      original_model: "mock-swarm",
      mapped_model: "group/upstream",
      upstream_status: 200,
    });
    expect(pending[0]?.["body"]).toMatchObject({ model: "mock-swarm" });
    expect(pending[0]?.["headers"]).toMatchObject({ Authorization: "[REDACTED]", "X-Api-Key": "[REDACTED]" });
    for (const secret of [
      "UPSTREAM_KEY_SECRET",
      "CLIENT_SECRET",
      "CLIENT_SECRET_2",
      "QUERY_SECRET",
      "MODELS_SECRET",
    ]) {
      expect(data.raw_log, `proxy log leaked ${secret}`).not.toContain(secret);
    }
    expect(data.raw_log).toContain("/v1/chat/completions?api_key=[REDACTED]");
    expect(data.raw_log).toContain("/v1/models?token=[REDACTED]");
  });

  test("reads the upstream key from stdin only", () => {
    const py = `
import http.client, http.server, json, os, subprocess, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])

with tempfile.TemporaryDirectory() as td:
    seen = []
    class Upstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            seen.append({"body": json.loads(raw.decode()), "auth": self.headers.get("Authorization")})
            payload = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
    upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    env = dict(os.environ)
    env["OPENCODE_SANDBOX_LOG_ROOT"] = td
    proc = subprocess.Popen(
        [
            sys.executable, "-u", os.path.join(os.environ["SANDBOX_DIR"], "openai_alias_proxy.py"),
            "--listen-host", "127.0.0.1", "--port", "0",
            "--upstream", f"http://127.0.0.1:{upstream.server_address[1]}",
            "--map", "mock-swarm=group/stdin",
            "--upstream-key-stdin",
            "--log", log,
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        proc.stdin.write("FD_KEY_SECRET\\n")
        proc.stdin.flush()
        line = proc.stdout.readline().strip()
        assert line.startswith("PROXY_LISTENING "), line
        port = int(line.split()[-1])
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        raw = json.dumps({"model": "mock-swarm", "messages": [{"role": "user", "content": "hi"}]}).encode()
        conn.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        response_body = response.read().decode()
        status = response.status
        conn.close()
        cmdline = open(f"/proc/{proc.pid}/cmdline", "rb").read().decode("utf-8", "replace")
        environ = open(f"/proc/{proc.pid}/environ", "rb").read().decode("utf-8", "replace")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        upstream.shutdown()
        upstream.server_close()
    raw_log = open(log, encoding="utf-8").read()
    print(json.dumps({
        "status": status,
        "response_body": response_body,
        "seen": seen,
        "cmdline_has_key": "FD_KEY_SECRET" in cmdline,
        "environ_has_key": "FD_KEY_SECRET" in environ,
        "log_has_key": "FD_KEY_SECRET" in raw_log,
        "log": raw_log,
    }))
`;
    const res = runPython(py, {}, 45_000);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      response_body: string;
      seen: Array<{ body: { model?: string }; auth?: string }>;
      cmdline_has_key: boolean;
      environ_has_key: boolean;
      log_has_key: boolean;
    };
    expect(data.status).toBe(200);
    expect(data.seen[0]?.body.model).toBe("group/stdin");
    expect(data.seen[0]?.auth).toBe("Bearer FD_KEY_SECRET");
    expect(data.cmdline_has_key).toBe(false);
    expect(data.environ_has_key).toBe(false);
    expect(data.log_has_key).toBe(false);
  }, 45_000);

  test("returns a clean logged 502 when the upstream is unreachable", () => {
    const py = `
import http.client, json, os, socket, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import openai_alias_proxy as proxy

probe = socket.socket()
probe.bind(("127.0.0.1", 0))
closed_port = probe.getsockname()[1]
probe.close()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    state = proxy.ProxyState(f"http://127.0.0.1:{closed_port}", {"mock-swarm": "group/upstream"}, "k", log)
    server = proxy.ProxyServer(("127.0.0.1", 0), proxy.ProxyHandler, state)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
        raw = json.dumps({"model": "mock-swarm", "messages": []}).encode()
        conn.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        body = response.read().decode("utf-8")
        status = response.status
        conn.close()
    finally:
        server.shutdown()
        server.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({"status": status, "body": body, "entries": entries}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      body: string;
      entries: Array<{ seq: number; phase?: string; error?: string; mapped_model?: string; upstream_status?: number }>;
    };
    expect(data.status).toBe(502);
    expect(JSON.parse(data.body).error.message).toContain("alias proxy upstream error");
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0]).toMatchObject({ seq: 1, phase: "pending", mapped_model: "group/upstream" });
    expect(data.entries[1]).toMatchObject({ seq: 1, phase: "completed", mapped_model: "group/upstream" });
    expect(data.entries[1]?.error).toBeTruthy();
    expect(data.entries[1]?.upstream_status).toBeUndefined();
  });

  test("proxy persists pending requests before upstream completion and both backends resume log sequences", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m
import openai_alias_proxy as proxy

with tempfile.TemporaryDirectory() as td:
    mock_log = os.path.join(td, "mock.jsonl")
    with open(mock_log, "w", encoding="utf-8") as handle:
        handle.write(json.dumps({"seq": 5, "kind": "old"}) + "\\n")
    state = m.ScenarioState({"id": "resume", "models": ["mock-swarm"], "responses": [{"text": "ok"}], "fallback": {"text": "fb"}})
    srv = m.MockServer(("127.0.0.1", 0), m.MockHandler, state, mock_log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        raw = json.dumps({"model": "mock-swarm", "messages": []}).encode()
        c.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json"})
        r = c.getresponse(); r.read(); c.close()
        h = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        h.request("GET", "/healthz")
        mock_health = json.loads(h.getresponse().read().decode()); h.close()
    finally:
        srv.shutdown(); srv.server_close()
    mock_entries = [json.loads(line) for line in open(mock_log, encoding="utf-8") if line.strip()]

    started = threading.Event()
    release = threading.Event()
    class Upstream(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            started.set()
            release.wait(timeout=5)
            payload = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
    upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    proxy_log = os.path.join(td, "proxy.jsonl")
    with open(proxy_log, "w", encoding="utf-8") as handle:
        handle.write(json.dumps({"seq": 7, "phase": "completed", "kind": "old"}) + "\\n")
    pstate = proxy.ProxyState(f"http://127.0.0.1:{upstream.server_address[1]}", {"mock-swarm": "group/upstream"}, "k", proxy_log)
    pserver = proxy.ProxyServer(("127.0.0.1", 0), proxy.ProxyHandler, pstate)
    threading.Thread(target=pserver.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    client_result = {}
    def client_call():
        conn = http.client.HTTPConnection("127.0.0.1", pserver.server_address[1], timeout=10)
        raw = json.dumps({"model": "mock-swarm", "messages": []}).encode()
        conn.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json"})
        response = conn.getresponse()
        client_result["status"] = response.status
        client_result["body"] = response.read().decode("utf-8")
        conn.close()
    client = threading.Thread(target=client_call, daemon=True)
    pending_entry = None
    try:
        client.start()
        assert started.wait(timeout=5), "upstream request did not start"
        deadline = time.time() + 5
        while time.time() < deadline:
            lines = [line for line in open(proxy_log, encoding="utf-8") if line.strip()]
            current = [json.loads(line) for line in lines]
            found = [e for e in current if e.get("seq") == 8 and e.get("phase") == "pending"]
            if found:
                pending_entry = found[0]
                break
            time.sleep(0.02)
        release.set()
        client.join(timeout=10)
        health_conn = http.client.HTTPConnection("127.0.0.1", pserver.server_address[1], timeout=5)
        health_conn.request("GET", "/healthz")
        proxy_health = json.loads(health_conn.getresponse().read().decode())
        health_conn.close()
    finally:
        release.set()
        pserver.shutdown(); upstream.shutdown()
        pserver.server_close(); upstream.server_close()
    proxy_entries = [json.loads(line) for line in open(proxy_log, encoding="utf-8") if line.strip()]
    completed = [e for e in proxy_entries if e.get("seq") == 8 and e.get("phase") == "completed"]
    print(json.dumps({
        "mock_seqs": [e.get("seq") for e in mock_entries],
        "mock_health_log_seq": mock_health.get("log_seq"),
        "proxy_seq": pstate.seq,
        "proxy_health": proxy_health,
        "pending_visible": pending_entry is not None,
        "pending": pending_entry,
        "completed": completed[0] if completed else None,
        "proxy_entry_count": len(proxy_entries),
        "client": client_result,
    }))
`;
    const res = runPython(py, {}, 45_000);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      mock_seqs: number[];
      mock_health_log_seq: number;
      proxy_seq: number;
      proxy_health: { proxy_requests: number };
      pending_visible: boolean;
      pending: Record<string, unknown> | null;
      completed: Record<string, unknown> | null;
      proxy_entry_count: number;
      client: { status?: number; body?: string };
    };
    expect(data.mock_seqs).toEqual([5, 6]);
    expect(data.mock_health_log_seq).toBe(6);
    expect(data.proxy_seq).toBe(8);
    expect(data.proxy_health.proxy_requests).toBe(8);
    expect(data.pending_visible).toBe(true);
    expect(data.pending).toMatchObject({ seq: 8, phase: "pending", mapped_model: "group/upstream" });
    expect(data.completed).toMatchObject({ seq: 8, phase: "completed", mapped_model: "group/upstream", upstream_status: 200 });
    expect(typeof data.completed?.["duration_ms"]).toBe("number");
    expect(data.proxy_entry_count).toBe(3);
    expect(data.client.status).toBe(200);
  }, 45_000);
});

describe("bundle.py, scorecard.py and suite_runner.py helpers", () => {
  test("scorecard aggregates statuses per tier and renders report.json/report.md with provenance", () => {
    const py = `
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import scorecard

provenance = {
    "opencode_version": "v2.6.7",
    "opencode_sha256": "a" * 64,
    "bun_version": "1.4.4",
    "plugin_sha256": "b" * 64,
    "backend": "mock",
    "model": "mock-swarm",
    "upstream_model": None,
    "git_sha": "c" * 40,
    "timestamp_utc": "2026-12-28T00:00:00Z",
}
scenarios = [
    {"id": "t0-b", "tier": 0, "capability": "boot", "status": "PASS", "duration_ms": 10, "turns": 0, "prompt_tokens": 0, "completion_tokens": 0, "tools_called": [], "assertion_failures": [], "bundle_relpath": "scenarios/t0-b"},
    {"id": "t1-a", "tier": 1, "capability": "tools", "status": "PASS", "duration_ms": 100, "turns": 3, "prompt_tokens": 50, "completion_tokens": 10, "tools_called": ["teamwork_ping"], "assertion_failures": [], "bundle_relpath": "scenarios/t1-a"},
    {"id": "t1-b", "tier": 1, "capability": "denials", "status": "DEGRADED", "duration_ms": 40, "turns": 1, "prompt_tokens": 20, "completion_tokens": 5, "tools_called": [], "assertion_failures": ["missing tool"], "bundle_relpath": "scenarios/t1-b"},
    {"id": "t2-a", "tier": 2, "capability": "evals", "status": "FAIL", "duration_ms": 200, "turns": 5, "prompt_tokens": 100, "completion_tokens": 30, "tools_called": ["teamwork_run_create"], "assertion_failures": ["exit_code 1 != expected 0"], "bundle_relpath": "scenarios/t2-a"},
    {"id": "t2-b", "tier": 2, "capability": "evals", "status": "SKIPPED", "duration_ms": 0, "turns": 0, "prompt_tokens": 0, "completion_tokens": 0, "tools_called": [], "assertion_failures": [], "bundle_relpath": "scenarios/t2-b", "skip_reason": "backend mock"},
]
report = scorecard.build_report(provenance, scenarios)
with tempfile.TemporaryDirectory() as td:
    report_written = scorecard.write_scorecard(td, provenance, scenarios)
    json_text = Path(td, "report.json").read_text(encoding="utf-8")
    md_text = Path(td, "report.md").read_text(encoding="utf-8")
print(json.dumps({
    "summary": report["summary"],
    "ids": [s["id"] for s in report["scenarios"]],
    "provenance": report["provenance"],
    "json_matches": json.loads(json_text) == report_written,
    "md_has_tiers": all(label in md_text for label in ["Tier 0 Boot", "Tier 1 Contract/Tools", "Tier 2 Live Model Evals"]),
    "md_has_provenance": "opencode_version" in md_text and "v2.6.7" in md_text,
    "md_has_ids": all(sid in md_text for sid in ["t0-b", "t1-a", "t1-b", "t2-a", "t2-b"]),
    "md_has_skip": "backend mock" in md_text,
}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      summary: {
        total: number;
        pass: number;
        degraded: number;
        fail: number;
        skipped: number;
        duration_ms: number;
        turns: number;
        prompt_tokens: number;
        completion_tokens: number;
        tiers: Record<string, Record<string, number | string>>;
      };
      ids: string[];
      provenance: Record<string, string | null>;
      json_matches: boolean;
      md_has_tiers: boolean;
      md_has_provenance: boolean;
      md_has_ids: boolean;
      md_has_skip: boolean;
    };
    expect(data.summary).toMatchObject({
      total: 5,
      pass: 2,
      degraded: 1,
      fail: 1,
      skipped: 1,
      duration_ms: 350,
      turns: 9,
      prompt_tokens: 170,
      completion_tokens: 45,
    });
    expect(data.summary.tiers["0"]).toMatchObject({ total: 1, pass: 1, label: "Tier 0 Boot" });
    expect(data.summary.tiers["1"]).toMatchObject({ total: 2, pass: 1, degraded: 1, duration_ms: 140 });
    expect(data.summary.tiers["2"]).toMatchObject({ total: 2, fail: 1, skipped: 1, duration_ms: 200 });
    expect(data.ids).toEqual(["t0-b", "t1-a", "t1-b", "t2-a", "t2-b"]);
    expect(data.provenance).toMatchObject({
      opencode_version: "v2.6.7",
      backend: "mock",
      upstream_model: null,
    });
    expect(data.json_matches).toBe(true);
    expect(data.md_has_tiers).toBe(true);
    expect(data.md_has_provenance).toBe(true);
    expect(data.md_has_ids).toBe(true);
    expect(data.md_has_skip).toBe(true);
  });

  test("bundle helpers create validated run dirs, seal/verify manifests and detect tampering", () => {
    const py = `
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import bundle

with tempfile.TemporaryDirectory() as td:
    run_id, run_dir = bundle.create_run_directory(td, "team-a")
    scenario_dir = bundle.scenario_bundle_dir(run_dir, "t1-probe")
    bundle.write_json(scenario_dir / "result.json", {"ok": True})
    bundle.write_text(scenario_dir / "stdout.log", "hello\\n")
    bundle.write_bytes(scenario_dir / "empty.bin", b"")
    scenario_manifest = bundle.seal_directory(scenario_dir)
    (run_dir / "report.json").write_text('{"x":1}\\n', encoding="utf-8")
    manifest = bundle.seal_directory(run_dir)
    ok_before, problems_before = bundle.verify_manifest(run_dir)
    before = manifest.read_text(encoding="utf-8")
    (scenario_dir / "stdout.log").write_text("tampered\\n", encoding="utf-8")
    ok_after, problems_after = bundle.verify_manifest(run_dir)
    bad_team = None
    try:
        bundle.create_run_directory(td, "../escape")
    except ValueError as error:
        bad_team = str(error)
    bad_scenario = None
    try:
        bundle.scenario_bundle_dir(run_dir, "../escape")
    except ValueError as error:
        bad_scenario = str(error)
    print(json.dumps({
        "run_id_matches": bool(run_id) and run_dir.name == run_id,
        "run_dir_private": (os.stat(run_dir).st_mode & 0o777) == 0o700,
        "scenario_manifest_exists": scenario_manifest.is_file(),
        "manifest_exists": manifest.is_file(),
        "manifest_lines": [line.split("  ", 1)[1] for line in before.splitlines()],
        "ok_before": ok_before,
        "problems_before": problems_before,
        "ok_after": ok_after,
        "problems_after": problems_after,
        "bad_team": bad_team,
        "bad_scenario": bad_scenario,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      run_id_matches: boolean;
      run_dir_private: boolean;
      scenario_manifest_exists: boolean;
      manifest_exists: boolean;
      manifest_lines: string[];
      ok_before: boolean;
      problems_before: string[];
      ok_after: boolean;
      problems_after: string[];
      bad_team: string | null;
      bad_scenario: string | null;
    };
    expect(data.run_id_matches).toBe(true);
    expect(data.run_dir_private).toBe(true);
    expect(data.scenario_manifest_exists).toBe(true);
    expect(data.manifest_exists).toBe(true);
    expect(data.manifest_lines).toContain("report.json");
    expect(data.manifest_lines).toContain("scenarios/t1-probe/stdout.log");
    expect(data.ok_before).toBe(true);
    expect(data.problems_before).toEqual([]);
    expect(data.ok_after).toBe(false);
    expect(data.problems_after.join("\n")).toContain("sha256 mismatch");
    expect(data.bad_team).toContain("bad team-id");
    expect(data.bad_scenario).toContain("bad scenario id");
  });

  test("JSONL parsing and assertion evaluation cover tools, order, XDG/board/files, text and status classification", () => {
    const py = `
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

lines = [
    {"type": "step_start", "sessionID": "ses_1", "part": {}},
    {"type": "tool_use", "sessionID": "ses_1", "part": {"tool": "teamwork_ping", "state": {"status": "completed", "input": {}, "output": "pong:x"}}},
    {"type": "step_finish", "sessionID": "ses_1", "part": {"tokens": {"input": 12, "output": 3}}},
    {"type": "tool_use", "sessionID": "ses_1", "part": {"tool": "teamwork_run_create", "state": {"status": "completed", "input": {}, "output": "{\\"runId\\":\\"r1\\"}"}}},
    {"type": "step_finish", "sessionID": "ses_1", "part": {"tokens": {"input": 20, "output": 4}}},
    {"type": "tool_use", "sessionID": "ses_1", "part": {"tool": "teamwork_board_post", "state": {"status": "error", "error": "denied"}}},
    {"type": "text", "sessionID": "ses_1", "part": {"text": "done"}},
]
parsed = sr.parse_opencode_jsonl("\\n".join(json.dumps(line) for line in lines) + "\\nnot-json\\n")
with tempfile.TemporaryDirectory() as td:
    workspace = Path(td, "ws"); workspace.mkdir()
    (workspace / "artifact.txt").write_text("evidence", encoding="utf-8")
    xdg = Path(td, "xdg"); (xdg / "data" / "opencode" / "teamwork" / "key" / "r1").mkdir(parents=True)
    (xdg / "data" / "opencode" / "teamwork" / "key" / "r1" / "run.json").write_text("{}", encoding="utf-8")
    (xdg / "data" / "opencode" / "teamwork" / "key" / "r1" / "board.jsonl").write_text('{"text":"@all hi"}\\n', encoding="utf-8")
    scenario = {
        "id": "probe", "tier": 1, "capability": "probe",
        "assertions": {
            "exit_code": 0,
            "required_tools": ["teamwork_ping", "teamwork_board_post"],
            "ordered_tools": ["teamwork_ping", "teamwork_run_create"],
            "forbidden_tools": ["teamwork_swarm_kill"],
            "expect_files": ["artifact.txt"],
            "expect_xdg_files": ["run.json", "board.jsonl"],
            "expect_board_contains": ["@all hi"],
            "expect_stderr_absent": ["failed to load plugin"],
            "expect_stdout_contains": ["done"],
            "expect_tool_output_contains": ["denied", "pong:x"],
        },
    }
    run_result = {"exit_code": 0, "timed_out": False, "launch_error": None, "stdout": "done", "stderr": "ok"}
    failures, hard = sr.evaluate_assertions(scenario=scenario, run_result=run_result, parsed=parsed, workspace=workspace, xdg_root=xdg)
    bad = dict(scenario)
    bad["assertions"] = dict(scenario["assertions"], exit_code=1, forbidden_tools=["teamwork_ping"], expect_files=["missing.txt"], expect_board_contains=["absent"], expect_stderr_absent=["failed to load plugin"])
    bad_result = {"exit_code": 2, "timed_out": False, "launch_error": None, "stdout": "", "stderr": "failed to load plugin"}
    failures2, hard2 = sr.evaluate_assertions(scenario=bad, run_result=bad_result, parsed=parsed, workspace=workspace, xdg_root=xdg)
    print(json.dumps({
        "tools": parsed["tools_called"],
        "turns": parsed["turns"],
        "prompt_tokens": parsed["prompt_tokens"],
        "completion_tokens": parsed["completion_tokens"],
        "parse_errors": parsed["parse_errors"],
        "failures": failures,
        "hard": hard,
        "failures2": failures2,
        "hard2": hard2,
        "tiers": sr.parse_tiers("0,1,1"),
        "bad_tier": sr.parse_tiers("3") if False else None,
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      tools: string[];
      turns: number;
      prompt_tokens: number;
      completion_tokens: number;
      parse_errors: number;
      failures: string[];
      hard: boolean;
      failures2: string[];
      hard2: boolean;
      tiers: number[];
    };
    expect(data.tools).toEqual(["teamwork_ping", "teamwork_run_create", "teamwork_board_post"]);
    expect(data.turns).toBe(1);
    expect(data.prompt_tokens).toBe(32);
    expect(data.completion_tokens).toBe(7);
    expect(data.parse_errors).toBe(1);
    expect(data.failures).toEqual([]);
    expect(data.hard).toBe(false);
    expect(data.failures2.join("\n")).toContain("exit_code 2 != expected 1");
    expect(data.failures2.join("\n")).toContain("forbidden tool called: teamwork_ping");
    expect(data.failures2.join("\n")).toContain("expected file missing: missing.txt");
    expect(data.failures2.join("\n")).toContain("board does not contain 'absent'");
    expect(data.failures2.join("\n")).toContain("stderr contains forbidden text");
    expect(data.hard2).toBe(true);
    expect(data.tiers).toEqual([0, 1]);
  });
});

describe("Dockerfile, compose, entrypoint and launcher contract", () => {
  test("pinned binaries and Dockerfile layout mirror agy-sandbox", () => {
    const dockerfile = readFileSync(DOCKERFILE, "utf8");
    for (const fragment of [
      "ARG OPENCODE_VERSION=2.6.7",
      "528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217",
      "ARG BUN_VERSION=1.4.4",
      "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c",
      "opencode-linux-x64.tar.gz",
      "bun-linux-x64.zip",
      "--checksum=sha256:${OPENCODE_TARBALL_SHA256}",
      "--checksum=sha256:${BUN_ZIP_SHA256}",
      "mock_openai_gateway.py",
      "openai_alias_proxy.py",
      "redaction.py",
      "sandbox_paths.py",
      "request_log.py",
      "suite_runner.py",
      "bundle.py",
      "scorecard.py",
      "entrypoint.sh",
      "COPY scenarios /opt/opencode-sandbox/scenarios",
      "USER sandbox",
      "chmod 1777 /sandbox/run /sandbox/bin /sandbox/template",
      'ENTRYPOINT ["/opt/opencode-sandbox/entrypoint.sh"]',
    ]) {
      expect(dockerfile, `Dockerfile missing ${fragment}`).toContain(fragment);
    }
  });

  test("compose keeps mock offline, magpie host-networked, repo read-only and never declares the magpie key", () => {
    const compose = readFileSync(COMPOSE_YAML, "utf8");
    const nobuild = readFileSync(NOBUILD_YAML, "utf8");
    expect(compose).toContain("name: opencode-sandbox");
    expect(compose).toContain("network_mode: none");
    expect(compose).toContain("profiles: [\"magpie\"]");
    expect(compose).toContain("network_mode: host");
    expect(compose).toContain("platform: linux/amd64");
    expect(compose).toContain(":/repo:ro");
    expect(compose).toContain("OPENCODE_SANDBOX_REPO_DIR");
    expect(compose).toContain("OPENCODE_TARBALL_SHA256");
    expect(compose).toContain("BUN_ZIP_SHA256");
    expect(compose).not.toContain("OPENCODE_SANDBOX_MAGPIE_KEY");
    expect(compose).not.toMatch(/\bapiKey\s*:/);
    expect(nobuild).toContain("build: !reset null");
    expect(nobuild.match(/build: !reset null/g)).toHaveLength(2);
  });

  test("entrypoint isolates the magpie key via fd 3 re-exec and stdin, stages by name and generates the providers schema", () => {
    const script = readFileSync(ENTRYPOINT_SH, "utf8");
    expect(statSync(ENTRYPOINT_SH).mode & 0o111).not.toBe(0);
    for (const fragment of [
      "set -euo pipefail",
      "unset OPENCODE_SANDBOX_MAGPIE_KEY",
      "exec 3< <(printf '%s\\n' \"$_opencode_sandbox_magpie_key\")",
      "export OPENCODE_SANDBOX_INTERNAL_KEY_FD=3",
      "exec bash \"$0\" \"$@\"",
      "IFS= read -r MAGPIE_KEY <&3 || true",
      "exec 3<&-",
      "--upstream-key-stdin",
      "unset upstream_key",
      'for agent in coordinator worker narrator monitor verifier; do',
      'for agent in coordinator worker narrator monitor verifier; do',
      '"package": "@opencode/ai/providers/openai-compatible"',
      '"baseURL": f"http://127.0.0.1:{port}/v1"',
      '"subagent_depth": 2',
      "opencode \"${extra_args[@]}\" \"$@\"",
      "suite_runner.py",
      "--template-dir /sandbox/template/workspace",
    ]) {
      expect(script, `entrypoint missing ${fragment}`).toContain(fragment);
    }
    expect(script).not.toContain("cp /repo/agents/*.md");
    expect(script).not.toContain("--upstream-key \"$");
    expect(script).toContain('--map "${MODEL}=${UPSTREAM_MODEL}"');
  });

  test("redaction.py and sandbox_paths.py are byte-identical copies of the agy-sandbox modules", () => {
    for (const file of ["redaction.py", "sandbox_paths.py"]) {
      const ours = readFileSync(join(SANDBOX_DIR, file));
      const agy = readFileSync(join(AGY_SANDBOX_DIR, file));
      expect(ours.equals(agy), `${file} drifted from contrib/agy-sandbox`).toBe(true);
    }
  });

  test("Tier 1 and Tier 2 scenarios cover all 26 tools and satisfy the scenario/assertion schema", () => {
    const files = readdirSync(SCENARIOS_DIR).filter((name) => name.endsWith(".json")).sort();
    const t1Files = files.filter((name) => name.startsWith("t1-"));
    const t2Files = files.filter((name) => name.startsWith("t2-"));
    expect(t1Files.length).toBeGreaterThanOrEqual(8);
    expect(t2Files.length).toBeGreaterThanOrEqual(4);
    const called = new Set<string>();
    for (const file of t1Files) {
      const scenario = JSON.parse(readFileSync(join(SCENARIOS_DIR, file), "utf8")) as Record<string, unknown>;
      expect(scenario["tier"], file).toBe(1);
      expect(typeof scenario["id"], file).toBe("string");
      expect(`${scenario["id"]}.json`, file).toBe(file);
      expect(typeof scenario["capability"], file).toBe("string");
      const assertions = scenario["assertions"] as Record<string, unknown>;
      for (const key of REQUIRED_ASSERTION_KEYS) {
        expect(assertions, `${file} missing assertion ${key}`).toHaveProperty(key);
      }
      expect(assertions["exit_code"], file).toBe(0);
      for (const entry of (scenario["responses"] as Array<Record<string, unknown>> | undefined) ?? []) {
        for (const call of (entry["tool_calls"] as Array<{ name: string }> | undefined) ?? []) {
          called.add(call.name);
        }
      }
      for (const route of (scenario["routes"] as Array<{ responses?: Array<Record<string, unknown>> }> | undefined) ?? []) {
        for (const entry of route.responses ?? []) {
          for (const call of (entry["tool_calls"] as Array<{ name: string }> | undefined) ?? []) {
            called.add(call.name);
          }
        }
      }
      const expectedPath = join(SANDBOX_DIR, "scenarios", file);
      expect(existsSync(expectedPath)).toBe(true);
    }
    expect([...called].sort()).toEqual([...EXPECTED_TOOLS].sort());
    const valid = spawnSync(
      "python3",
      [
        "-c",
        [
          "import json, os, sys",
          "sys.path.insert(0, os.environ['SANDBOX_DIR'])",
          "import mock_openai_gateway as m",
          "from pathlib import Path",
          "root = Path(os.environ['SCENARIO_DIR'])",
          "for path in sorted(root.glob('t1-*.json')):",
          "    data = json.loads(path.read_text())",
          "    if 'routes' in data or 'responses' in data:",
          "        m.validate_scenario({k: data[k] for k in ('id', 'models', 'responses', 'routes', 'fallback') if k in data}, str(path))",
          "print('ok')",
        ].join("\n"),
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, SANDBOX_DIR, SCENARIO_DIR: SCENARIOS_DIR },
      },
    );
    expect(valid.status, valid.stderr).toBe(0);
    const runtime = JSON.parse(readFileSync(join(SCENARIOS_DIR, "t2-runtime-e2e.json"), "utf8")) as Record<string, unknown>;
    expect(runtime["runner"]).toBe("runtime-test");
    expect(runtime["tier"]).toBe(2);
  });
});

describe("run.sh validation, forwarding and interactive dump", () => {
  function makeFakeDocker(root: string): { env: Record<string, string>; logPath: string } {
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const logPath = join(root, "docker-args.txt");
    const fake = join(binDir, "docker");
    writeFileSync(
      fake,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >> "$FAKE_DOCKER_LOG"\nexit 0\n`,
      { mode: 0o755 },
    );
    return {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        FAKE_DOCKER_LOG: logPath,
      },
      logPath,
    };
  }

  function invokeRun(args: string[], env: Record<string, string | undefined>) {
    return spawnSync("bash", [RUN_SH, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: env as NodeJS.ProcessEnv,
    });
  }

  test("rejects invalid backend, tier, team-id and timeout with exit 64", () => {
    const root = makeTemp("run-validation");
    const fake = makeFakeDocker(root);
    for (const [args, expected] of [
      [["--backend", "bogus"], "--backend must be"],
      [["--tier", "3"], "--tier must be"],
      [["--tier", "0,x"], "--tier must be"],
      [["--team-id", "../escape"], "--team-id must match"],
      [["--timeout", "0"], "--timeout must be"],
      [["--unknown"], "unknown option"],
    ] as const) {
      const res = invokeRun([...args], fake.env);
      expect(res.status, `${args.join(" ")} stderr=${res.stderr}`).toBe(64);
      expect(res.stderr).toContain(expected);
    }
    expect(existsSync(fake.logPath)).toBe(false);
  });

  test("mock --no-build runs offline service with no key forwarding and no implicit build", () => {
    const root = makeTemp("run-mock");
    const fake = makeFakeDocker(root);
    const runDir = join(root, "run");
    const traces = join(root, "traces");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const res = invokeRun(
      [
        "--backend",
        "mock",
        "--tier",
        "0,1",
        "--no-build",
        "--team-id",
        "mock-team",
        "--run-dir",
        runDir,
        "--workspace",
        workspace,
        "--audit-traces",
        traces,
      ],
      fake.env,
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const args = readFileSync(fake.logPath, "utf8").split("\n").filter((line) => line.length > 0);
    expect(args[0]).toBe("compose");
    expect(args.some((arg) => arg.endsWith("compose.nobuild.yaml"))).toBe(true);
    expect(args).toContain("--pull");
    expect(args).toContain("never");
    expect(args).toContain("sandbox");
    expect(args).not.toContain("sandbox-magpie");
    expect(args).not.toContain("--interactive");
    expect(args).not.toContain("OPENCODE_SANDBOX_MAGPIE_KEY");
    expect(args).not.toContain("build");
    expect(res.stdout).toContain("opencode-sandbox: backend=mock tiers=0,1 model=mock-swarm team=mock-team");
    expect(res.stdout).toContain(`opencode-sandbox: run_dir=${runDir}`);
    expect(res.stdout).toContain(`opencode-sandbox: audit_traces=${traces}`);
  });

  test("magpie forwards the key name only at runtime, never its value, and uses the host profile", () => {
    const root = makeTemp("run-magpie");
    const fake = makeFakeDocker(root);
    const res = invokeRun(
      [
        "--backend",
        "magpie",
        "--tier",
        "2",
        "--no-build",
        "--team-id",
        "magpie-team",
        "--run-dir",
        join(root, "run"),
        "--workspace",
        join(root, "workspace"),
        "--audit-traces",
        join(root, "traces"),
      ],
      { ...fake.env, OPENCODE_SANDBOX_MAGPIE_KEY: "SUPER_SECRET_KEY_VALUE" },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const args = readFileSync(fake.logPath, "utf8").split("\n");
    expect(args).toContain("--profile");
    expect(args).toContain("magpie");
    expect(args).toContain("sandbox-magpie");
    const keyIndex = args.indexOf("OPENCODE_SANDBOX_MAGPIE_KEY");
    expect(keyIndex).toBeGreaterThan(-1);
    expect(args[keyIndex - 1]).toBe("-e");
    expect(args.join("\n")).not.toContain("SUPER_SECRET_KEY_VALUE");
    expect(res.stdout).toContain("upstream_model=group/opencode-teamwork");
    expect(res.stdout).toContain("model=mock-swarm");
  });

  test("magpie omits the key env flag when the host variable is unset and builds without --no-build", () => {
    const root = makeTemp("run-magpie-nokey");
    const fake = makeFakeDocker(root);
    const env = { ...fake.env };
    delete env["OPENCODE_SANDBOX_MAGPIE_KEY"];
    const res = invokeRun(
      [
        "--backend",
        "magpie",
        "--no-build",
        "--team-id",
        "nokey-team",
        "--run-dir",
        join(root, "run"),
        "--workspace",
        join(root, "workspace"),
        "--audit-traces",
        join(root, "traces"),
      ],
      env,
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const args = readFileSync(fake.logPath, "utf8").split("\n");
    expect(args).not.toContain("OPENCODE_SANDBOX_MAGPIE_KEY");
    expect(args).toContain("sandbox-magpie");

    const root2 = makeTemp("run-build");
    const fake2 = makeFakeDocker(root2);
    const res2 = invokeRun(
      [
        "--backend",
        "mock",
        "--tier",
        "0",
        "--team-id",
        "build-team",
        "--run-dir",
        join(root2, "run"),
        "--workspace",
        join(root2, "workspace"),
        "--audit-traces",
        join(root2, "traces"),
      ],
      fake2.env,
    );
    expect(res2.status, `${res2.stdout}\n${res2.stderr}`).toBe(0);
    const args2 = readFileSync(fake2.logPath, "utf8").split("\n");
    expect(args2.slice(0, 5)).toEqual(["compose", "-f", COMPOSE_YAML, "build", "sandbox"]);
    expect(args2).not.toContain("compose.nobuild.yaml");
    expect(args2).not.toContain("never");
  });

  test("interactive mode runs the TUI with --interactive and dumps the run directory", () => {
    const root = makeTemp("run-interactive");
    const fake = makeFakeDocker(root);
    const runDir = join(root, "run");
    const workspace = join(root, "workspace");
    const traces = join(root, "traces");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "marker.txt"), "workspace-marker\n");
    const res = invokeRun(
      [
        "--interactive",
        "--backend",
        "mock",
        "--no-build",
        "--team-id",
        "interactive-team",
        "--run-dir",
        runDir,
        "--workspace",
        workspace,
        "--audit-traces",
        traces,
      ],
      fake.env,
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    const args = readFileSync(fake.logPath, "utf8").split("\n");
    expect(args).toContain("--interactive");
    expect(args).toContain("sandbox");
    const teamDir = join(traces, "interactive-team");
    const archives = readdirSync(teamDir).filter((name) => name.endsWith("-interactive-dump.tar.gz"));
    expect(archives).toHaveLength(1);
    const archive = join(teamDir, archives[0]!);
    expect(existsSync(`${archive}.sha256`)).toBe(true);
    const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain("workspace/marker.txt");
    expect(list.stdout).toContain("interactive-dump.meta.json");
    const verify = spawnSync("sha256sum", ["-c", `${archives[0]}.sha256`], {
      cwd: teamDir,
      encoding: "utf8",
    });
    expect(verify.status, verify.stderr).toBe(0);
  });

  test("run.sh --help exits 0 and documents the core options", () => {
    const root = makeTemp("run-help");
    const fake = makeFakeDocker(root);
    const res = invokeRun(["--help"], fake.env);
    expect(res.status).toBe(0);
    for (const option of [
      "--backend mock|magpie",
      "--tier LIST",
      "--team-id ID",
      "--timeout SECONDS",
      "--model ID",
      "--workspace DIR",
      "--audit-traces DIR",
      "--run-dir DIR",
      "--interactive",
      "--no-build",
    ]) {
      expect(res.stdout).toContain(option);
    }
  });
});

describe("dump.sh hardening", () => {
  test("packages home/workspace with checksum, excludes caches by default and rejects bad team ids", () => {
    const root = makeTemp("dump");
    const runDir = join(root, "run");
    const traces = join(root, "traces");
    mkdirSync(join(runDir, "home", ".cache", "big"), { recursive: true });
    mkdirSync(join(runDir, "home", "state"), { recursive: true });
    mkdirSync(join(runDir, "workspace", "nested"), { recursive: true });
    writeFileSync(join(runDir, "home", ".cache", "big", "blob.bin"), "cache");
    writeFileSync(join(runDir, "home", "state", "keep.txt"), "keep");
    writeFileSync(join(runDir, "workspace", "nested", "work.txt"), "work");
    const out = join(traces, "probe", "dump.tar.gz");
    const res = spawnSync(
      "bash",
      [DUMP_SH, "--run-dir", runDir, "--team-id", "probe", "--audit-traces", traces, "--output", out],
      { encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(existsSync(`${out}.sha256`)).toBe(true);
    const list = spawnSync("tar", ["-tzf", out], { encoding: "utf8" });
    expect(list.status).toBe(0);
    expect(list.stdout).toContain("home/state/keep.txt");
    expect(list.stdout).toContain("workspace/nested/work.txt");
    expect(list.stdout).not.toContain("home/.cache");
    const verify = spawnSync("sha256sum", ["-c", "dump.tar.gz.sha256"], {
      cwd: join(traces, "probe"),
      encoding: "utf8",
    });
    expect(verify.status, verify.stderr).toBe(0);

    const bad = spawnSync(
      "bash",
      [DUMP_SH, "--run-dir", runDir, "--team-id", "../escape", "--audit-traces", traces],
      { encoding: "utf8" },
    );
    expect(bad.status).toBe(64);
    expect(bad.stderr).toContain("bad team-id");
  });
});


describe("review regression pins (Sonar/CodeQL/CodeRabbit)", () => {
  test("bundle validators use full-string matching and reject trailing newlines", () => {
    const py = `
import os, sys, tempfile
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import bundle

with tempfile.TemporaryDirectory() as td:
    results = {}
    for name, fn, value in [
        ("team_newline", bundle.validate_team_id, "team\\n"),
        ("component_newline", bundle.validate_component, "probe\\n"),
        ("run_newline", bundle.validate_run_id, "run-1\\n"),
    ]:
        try:
            fn(value)
            results[name] = "accepted"
        except ValueError:
            results[name] = "rejected"
    try:
        bundle.create_run_directory(td, "team\\n")
        results["create_team_newline"] = "accepted"
    except ValueError:
        results["create_team_newline"] = "rejected"
    accepted_team = bundle.validate_team_id("team-a")
    accepted_component = bundle.validate_component("t1-probe", "scenario id")
    print(json.dumps({"results": results, "accepted_team": accepted_team, "accepted_component": accepted_component}))
`;
    const fixed = py.replace("import os, sys, tempfile", "import json, os, sys, tempfile");
    const res = runPython(fixed);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      results: Record<string, string>;
      accepted_team: string;
      accepted_component: string;
    };
    expect(data.results).toEqual({
      team_newline: "rejected",
      component_newline: "rejected",
      run_newline: "rejected",
      create_team_newline: "rejected",
    });
    expect(data.accepted_team).toBe("team-a");
    expect(data.accepted_component).toBe("t1-probe");
  });

  test("scorecard normalizes CRLF/CR before rendering and writes without Path.write_text(newline=)", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import scorecard

report = scorecard.build_report(
    {"backend": "mock", "opencode_version": "v2.6.7"},
    [{"id": "t1-a", "tier": 1, "capability": "first\\r\\nsecond\\rthird", "status": "PASS", "duration_ms": 1, "turns": 0, "prompt_tokens": 0, "completion_tokens": 0, "tools_called": [], "assertion_failures": [], "bundle_relpath": "scenarios/t1-a"}],
)
md = scorecard.render_markdown(report)
print(json.dumps({"cell": scorecard.markdown_cell("first\\r\\nsecond\\rthird"), "has_cr": "\\r" in md, "joined": "first second third" in md}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { cell: string; has_cr: boolean; joined: boolean };
    expect(data.cell).toBe("first second third");
    expect(data.has_cr).toBe(false);
    expect(data.joined).toBe(true);
    for (const file of ["bundle.py", "scorecard.py"]) {
      const source = readFileSync(join(SANDBOX_DIR, file), "utf8");
      expect(source, `${file} must stay Python 3.9 compatible`).not.toMatch(/write_text\([^)]*newline/);
    }
  });

  test("mock gateway decodes JSON-string arguments before placeholder substitution, preserving quotes and numeric types", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m

body = {
    "messages": [
        {"role": "assistant", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "prior", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": json.dumps({"text": 'say "hi"', "count": 7})},
    ]
}
entry = {"tool_calls": [{"name": "teamwork_ping", "arguments": json.dumps({"message": "{{text}}", "count": "{{count}}"})}]}
resolved = m.resolve_tool_calls(entry, body)
tool_calls = m.openai_tool_calls({"tool_calls": resolved}, "route", 0)
args = json.loads(tool_calls[0]["function"]["arguments"])
print(json.dumps({"args": args, "count_type": type(args["count"]).__name__}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { args: { message: string; count: number }; count_type: string };
    expect(data.args).toEqual({ message: 'say "hi"', count: 7 });
    expect(data.count_type).toBe("int");
  });

  test("mock gateway logs seq/log_seq and suite_runner slices proxy logs by stable sequence boundary", () => {
    const py = `
import http.client, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import mock_openai_gateway as m
import suite_runner as sr

with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "mock.jsonl")
    st = m.ScenarioState({"id": "seq", "models": ["mock-swarm"], "responses": [{"text": "ok"}], "fallback": {"text": "fb"}})
    srv = m.MockServer(("127.0.0.1", 0), m.MockHandler, st, log)
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        for _ in range(2):
            c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
            raw = json.dumps({"model": "mock-swarm", "messages": []}).encode()
            c.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json"})
            r = c.getresponse(); r.read(); c.close()
        h = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=5)
        h.request("GET", "/healthz")
        health = json.loads(h.getresponse().read().decode()); h.close()
    finally:
        srv.shutdown(); srv.server_close()
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    # Simulate a prior pending proxy record rewritten longer before a later boundary.
    proxy_log = os.path.join(td, "proxy.jsonl")
    with open(proxy_log, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"seq": 1, "kind": "inference", "note": "short"}) + "\\n")
        fh.write(json.dumps({"seq": 2, "kind": "inference", "note": "B-1"}) + "\\n")
    boundary = 1
    with open(proxy_log, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"seq": 1, "kind": "inference", "note": "rewritten longer prior record " + "x" * 200}) + "\\n")
        fh.write(json.dumps({"seq": 2, "kind": "inference", "note": "B-1"}) + "\\n")
        fh.write(json.dumps({"seq": 3, "kind": "inference", "note": "B-2"}) + "\\n")
    sliced = sr.log_slice_since(__import__("pathlib").Path(proxy_log), boundary).decode()
    sliced_entries = [json.loads(line) for line in sliced.splitlines() if line.strip()]
    print(json.dumps({
        "seqs": [e.get("seq") for e in entries],
        "health_log_seq": health.get("log_seq"),
        "sliced_seqs": [e.get("seq") for e in sliced_entries],
        "sliced_notes": [e.get("note") for e in sliced_entries],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      seqs: number[];
      health_log_seq: number;
      sliced_seqs: number[];
      sliced_notes: string[];
    };
    expect(data.seqs).toEqual([1, 2]);
    expect(data.health_log_seq).toBe(2);
    expect(data.sliced_seqs).toEqual([2, 3]);
    expect(data.sliced_notes).toEqual(["B-1", "B-2"]);
  });

  test("run_command kills the whole process group on timeout", () => {
    const py = `
import json, os, sys, tempfile, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

with tempfile.TemporaryDirectory() as td:
    marker = os.path.join(td, "late.txt")
    child = os.path.join(td, "child.py")
    with open(child, "w", encoding="utf-8") as handle:
        handle.write("import pathlib, sys, time\\ntime.sleep(0.4)\\npathlib.Path(sys.argv[1]).write_text('late')\\n")
    code = "import subprocess, sys, time\\nsubprocess.Popen([sys.executable, sys.argv[1], sys.argv[2]])\\nprint('once', flush=True)\\ntime.sleep(5)\\n"
    result = sr.run_command([sys.executable, "-c", code, child, marker], cwd=td, env=dict(os.environ), timeout=0.2)
    time.sleep(0.8)
    print(json.dumps({"timed_out": result["timed_out"], "late_exists": os.path.exists(marker), "stdout": result["stdout"]}))
`;
    const res = runPython(py, {}, 20_000);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { timed_out: boolean; late_exists: boolean; stdout: string };
    expect(data.timed_out).toBe(true);
    expect(data.late_exists).toBe(false);
    expect(data.stdout).toBe("once\n");
  }, 20_000);

  test("CLI scenario records a FAIL result when runId is missing instead of raising", () => {
    const py = `
import json, os, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

with tempfile.TemporaryDirectory() as td:
    run_dir = Path(td, "run"); workspace = Path(td, "workspace"); xdg = Path(td, "xdg")
    run_dir.mkdir(); workspace.mkdir(); xdg.mkdir()
    options = SimpleNamespace(backend="mock", model="mock-swarm", upstream_model=None, timeout=10)
    scenario = {
        "id": "t1-cli-fail", "tier": 1, "capability": "cli",
        "commands": [[sys.executable, "-c", "import sys; sys.exit(1)"], ["opencode-teamwork", "board", "{runId}"]],
        "assertions": {"exit_code": 0},
    }
    # Replace the executable with one allowed on host/container while still failing.
    scenario["commands"][0] = ["git", "rev-parse", "--verify", "HEAD"]
    # Run from an empty non-git workspace so the first command fails without a runId.
    record = sr.run_cli_scenario(options, scenario, run_dir, workspace, dict(os.environ), xdg)
    result_path = run_dir / "scenarios" / "t1-cli-fail" / "result.json"
    print(json.dumps({
        "status": record["status"],
        "result_exists": result_path.is_file(),
        "failures": record["assertion_failures"],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { status: string; result_exists: boolean; failures: string[] };
    expect(data.status).toBe("FAIL");
    expect(data.result_exists).toBe(true);
    expect(data.failures.join("\\n")).toContain("runId unavailable");
  });

  test("scenario filters reject unknown/out-of-tier ids, runtime bridge exits classify as FAIL, and new assertions are enforced per tool", () => {
    const py = `
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

catalog = [
    {"id": "t1-a", "tier": 1, "capability": "x"},
    {"id": "t2-a", "tier": 2, "capability": "y"},
]
errors = []
for filters, tiers in [(["nope"], [1]), (["t2-a"], [1])]:
    try:
        sr.validate_scenario_filters(catalog, filters, tiers)
        errors.append("accepted")
    except ValueError as error:
        errors.append(str(error))
selected = sr.select_scenarios(catalog, [2], ["t2-a"])
skipped_reason = sr.skip_reason_for(catalog[1], "mock")
bridge_fail = sr.runtime_bridge_status({"timed_out": False, "launch_error": None, "exit_code": 1})
bridge_pass = sr.runtime_bridge_status({"timed_out": False, "launch_error": None, "exit_code": 0})

with tempfile.TemporaryDirectory() as td:
    workspace = Path(td, "ws"); workspace.mkdir()
    xdg = Path(td, "xdg"); xdg.mkdir()
    tool_path = workspace / "workspace-dir"; tool_path.mkdir()
    parsed = {
        "tools_called": ["teamwork_good", "teamwork_bad"],
        "tool_events": [
            {"tool": "teamwork_good", "status": "completed", "output": "pong:good", "error": ""},
            {"tool": "teamwork_bad", "status": "completed", "output": "ERROR: boom", "error": ""},
            {"tool": "teamwork_path", "status": "completed", "output": json.dumps({"members": [{"workspace": str(tool_path)}]}), "error": ""},
        ],
        "tool_outputs": "pong:good\\nERROR: boom",
    }
    scenario = {"id": "p", "tier": 1, "capability": "p", "assertions": {
        "exit_code": 0,
        "expect_successful_tools": ["teamwork_good", "teamwork_bad"],
        "expect_tool_outputs": {"teamwork_good": ["pong:good"], "teamwork_bad": ["pong:good"]},
        "expect_tool_paths_absent": {"teamwork_path": "members.0.workspace"},
        "expect_last_command_stdout_contains": ["last-only"],
    }}
    run_result = {"exit_code": 0, "timed_out": False, "launch_error": None, "stdout": "combined last-only", "last_command_stdout": "other", "stderr": ""}
    failures, hard = sr.evaluate_assertions(scenario=scenario, run_result=run_result, parsed=parsed, workspace=workspace, xdg_root=xdg)
    tool_path.rmdir()
    run_result["last_command_stdout"] = "last-only"
    failures_after, _ = sr.evaluate_assertions(scenario=scenario, run_result=run_result, parsed=parsed, workspace=workspace, xdg_root=xdg)
    print(json.dumps({
        "errors": errors,
        "selected": [s["id"] for s in selected],
        "skipped_reason": skipped_reason,
        "bridge_fail": bridge_fail[0],
        "bridge_pass": bridge_pass[0],
        "failures": failures,
        "remaining_after_fix": [f for f in failures_after if "path" not in f and "last command" not in f and "toolworkflow" not in f],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      errors: string[];
      selected: string[];
      skipped_reason: string | null;
      bridge_fail: string;
      bridge_pass: string;
      failures: string[];
      remaining_after_fix: string[];
    };
    expect(data.errors.join("\\n")).toContain("unknown id");
    expect(data.errors.join("\\n")).toContain("not selected by --tier");
    expect(data.selected).toEqual(["t2-a"]);
    expect(data.skipped_reason).toContain("--backend magpie");
    expect(data.bridge_fail).toBe("FAIL");
    expect(data.bridge_pass).toBe("PASS");
    expect(data.failures.join("\\n")).toContain("tool did not succeed: teamwork_bad");
    expect(data.failures.join("\\n")).toContain("tool teamwork_bad output does not contain 'pong:good'");
    expect(data.failures.join("\\n")).toContain("expected path removed by teamwork_path");
    expect(data.failures.join("\\n")).toContain("last command stdout does not contain 'last-only'");
    expect(data.remaining_after_fix.join("\\n")).toContain("tool did not succeed: teamwork_bad");
    expect(data.remaining_after_fix.join("\\n")).toContain("tool teamwork_bad output does not contain 'pong:good'");
  });

  test("proxy redacts query credentials from sanitized upstream error text and responses", () => {
    const py = `
import http.client, json, os, socket, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import openai_alias_proxy as proxy

probe = socket.socket(); probe.bind(("127.0.0.1", 0)); port = probe.getsockname()[1]; probe.close()
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    state = proxy.ProxyState(f"http://127.0.0.1:{port}", {"mock-swarm": "group/x"}, "k", log)
    server = proxy.ProxyServer(("127.0.0.1", 0), proxy.ProxyHandler, state)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
    try:
        raw = json.dumps({"model": "mock-swarm", "messages": []}).encode()
        request = (
            b"POST /v1/chat/completions?token=ERR_QUERY_SECRET\\x7f HTTP/1.1\\r\\n"
            + f"Host: 127.0.0.1:{server.server_address[1]}\\r\\n".encode()
            + b"Content-Type: application/json\\r\\nContent-Length: "
            + str(len(raw)).encode()
            + b"\\r\\nConnection: close\\r\\n\\r\\n"
            + raw
        )
        sock = socket.create_connection(("127.0.0.1", server.server_address[1]), timeout=5)
        sock.sendall(request)
        chunks = []
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            chunks.append(chunk)
        sock.close()
        response = b"".join(chunks).decode("utf-8", "replace")
        status_line, _, body = response.partition("\\r\\n\\r\\n")
        try:
            status = int(status_line.split()[1])
        except (IndexError, ValueError):
            status = None
    finally:
        server.shutdown(); server.server_close()
    raw_log = open(log, encoding="utf-8").read()
    entries = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
    completed = [entry for entry in entries if entry.get("phase") == "completed"]
    print(json.dumps({"status": status, "body": body, "log_has_secret": "ERR_QUERY_SECRET" in raw_log, "body_has_secret": "ERR_QUERY_SECRET" in body, "entry": completed[0] if completed else None}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      body: string;
      log_has_secret: boolean;
      body_has_secret: boolean;
      entry: Record<string, unknown> | null;
    };
    expect(data.log_has_secret).toBe(false);
    expect(data.body_has_secret).toBe(false);
    if (data.status === 502) {
      expect(data.entry?.["error"]).toBeTruthy();
    }
  });

  test("ordered_tools matches repeated tool occurrences in order", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

parsed = {
    "tools_called": ["a", "b", "a"],
    "tool_events": [{"tool": "a"}, {"tool": "b"}, {"tool": "a"}],
}
ok = []
sr.check_ordered_tools({"ordered_tools": ["a", "b", "a"]}, parsed, ok)
repeated = []
sr.check_ordered_tools({"ordered_tools": ["a", "a"]}, parsed, repeated)
bad = []
sr.check_ordered_tools({"ordered_tools": ["a", "a", "b"]}, parsed, bad)
print(json.dumps({"ok": ok, "repeated": repeated, "bad": bad}))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { ok: string[]; repeated: string[]; bad: string[] };
    expect(data.ok).toEqual([]);
    expect(data.repeated).toEqual([]);
    expect(data.bad.join("\n")).toContain("ordered tool missing: b");
  });

  test("scenario filters validate before running and apply to built-in Tier 0 checks", () => {
    const py = `
import contextlib, io, json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import suite_runner as sr

with tempfile.TemporaryDirectory() as td:
    root = Path(td)
    ws = root / "ws"; tmpl = root / "tmpl"; repo = root / "repo"; scenarios = root / "scenarios"; traces = root / "traces"
    for path in (ws, tmpl, repo, scenarios):
        path.mkdir()
    calls = []
    def fake_tier0(**kwargs):
        calls.append(kwargs["scenario_id"])
        return {
            "id": kwargs["scenario_id"], "tier": 0, "capability": kwargs["capability"],
            "status": "PASS", "duration_ms": 1, "turns": 0, "prompt_tokens": 0,
            "completion_tokens": 0, "tools_called": [], "assertion_failures": [],
            "bundle_relpath": f"scenarios/{kwargs['scenario_id']}",
        }
    sr.run_tier0_builtin = fake_tier0
    sr.compute_provenance = lambda options, workspace: {
        "opencode_version": "v2.6.7", "opencode_sha256": "a" * 64,
        "bun_version": "1.4.4", "plugin_sha256": "b" * 64, "backend": "mock",
        "model": "mock-swarm", "upstream_model": None, "git_sha": "c" * 40,
        "timestamp_utc": "2026-12-29T00:00:00Z",
    }
    base = [
        "--workspace", str(ws), "--template-dir", str(tmpl), "--repo", str(repo),
        "--scenarios-dir", str(scenarios), "--audit-traces", str(traces),
        "--team-id", "probe", "--backend", "mock", "--model", "mock-swarm",
        "--port", "8787", "--timeout", "5",
    ]
    with contextlib.redirect_stdout(io.StringIO()):
        rc_unknown = sr.main(["--tier", "0", "--scenario", "nope", "--run-id", "run-bad"] + base)
    calls_after_unknown = list(calls)
    with contextlib.redirect_stdout(io.StringIO()):
        rc_valid = sr.main(["--tier", "0", "--scenario", "t0-plugin-load", "--run-id", "run-good"] + base)
    report = json.loads((traces / "probe" / "run-good" / "report.json").read_text(encoding="utf-8"))
    print(json.dumps({
        "rc_unknown": rc_unknown,
        "calls_after_unknown": calls_after_unknown,
        "rc_valid": rc_valid,
        "calls_after_valid": calls,
        "report_ids": [scenario["id"] for scenario in report["scenarios"]],
    }))
`;
    const res = runPython(py);
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      rc_unknown: number;
      calls_after_unknown: string[];
      rc_valid: number;
      calls_after_valid: string[];
      report_ids: string[];
    };
    expect(data.rc_unknown).toBe(2);
    expect(data.calls_after_unknown).toEqual([]);
    expect(data.rc_valid).toBe(0);
    expect(data.calls_after_valid).toEqual(["t0-plugin-load"]);
    expect(data.report_ids).toEqual(["t0-plugin-load"]);
  });

  test("static contract pins writable runtime dirs, amd64 platform, Sonar vendored exclusions and scenario-specific assertions", () => {
    const dockerfile = readFileSync(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("chmod 1777 /sandbox/run /sandbox/bin /sandbox/template");
    const compose = readFileSync(COMPOSE_YAML, "utf8");
    expect(compose).toContain("platform: linux/amd64");
    const sonar = readFileSync(join(REPO_ROOT, ".sonarcloud.properties"), "utf8");
    expect(sonar).toContain("contrib/opencode-sandbox/redaction.py");
    expect(sonar).toContain("contrib/opencode-sandbox/sandbox_paths.py");
    const cliScenario = JSON.parse(readFileSync(join(SCENARIOS_DIR, "t1-cli-lifecycle.json"), "utf8")) as {
      assertions: Record<string, unknown>;
    };
    expect(cliScenario.assertions["expect_last_command_stdout_contains"]).toEqual(["@all cli hello"]);
    expect(cliScenario.assertions["expect_stdout_contains"]).toBeUndefined();
    const t2Denial = JSON.parse(readFileSync(join(SCENARIOS_DIR, "t2-denial-narrator.json"), "utf8")) as {
      assertions: Record<string, unknown>;
    };
    expect(t2Denial.assertions["expect_tool_output_contains"]).toEqual(["board_post denied"]);
    expect(t2Denial.assertions["expect_xdg_absent_files"]).toEqual(["board.jsonl"]);
    const t2Core = JSON.parse(readFileSync(join(SCENARIOS_DIR, "t2-core-tools.json"), "utf8")) as {
      assertions: Record<string, unknown>;
    };
    expect(t2Core.assertions["expect_board_contains"]).toEqual(["@all live hello"]);
    const t1Workspaces = JSON.parse(readFileSync(join(SCENARIOS_DIR, "t1-workspaces.json"), "utf8")) as {
      assertions: Record<string, unknown>;
    };
    expect(t1Workspaces.assertions["expect_tool_paths_absent"]).toEqual({
      teamwork_swarm_add: "members.0.workspace",
    });
    const readme = readFileSync(join(SANDBOX_DIR, "README.md"), "utf8");
    expect(readme).toContain("Host Python 3.9+");
  });
});

describe("#1419/#1403 sandbox tool-count anchor matches plugin registration", () => {
  test("EXPECTED_TOOLS equals registered teamwork namespace ids and sandbox harness expects 26", async () => {
    const pluginModule = await import("../../src/plugin/index.ts");
    const tools: Array<{ name: string; options?: { namespace?: unknown } }> = [];
    const ctx = {
      location: { directory: REPO_ROOT },
      tool: {
        transform: (fn: (editor: { namespace: () => void; add: (tool: unknown) => void }) => void) =>
          fn({ namespace: () => undefined, add: (tool) => tools.push(tool as never) }),
        hook: () => ({ dispose: () => undefined }),
      },
      permission: { hook: () => ({ dispose: () => undefined }) },
    };
    const cleanup = pluginModule.default.setup(ctx as never);
    try {
      const registered = tools
        .filter((tool) => (tool.options as { namespace?: unknown } | undefined)?.namespace === "teamwork")
        .map((tool) => `teamwork_${tool.name}`)
        .sort();
      expect([...EXPECTED_TOOLS].sort()).toEqual(registered);
      expect(EXPECTED_TOOLS).toHaveLength(26);
    } finally {
      cleanup();
    }
    const runner = readFileSync(join(SANDBOX_DIR, "suite_runner.py"), "utf8");
    expect(runner).toContain("[teamwork] registered 26 tools");
    expect(runner).not.toContain("[teamwork] registered 19 tools");
    const readme = readFileSync(join(SANDBOX_DIR, "README.md"), "utf8");
    expect(readme).toContain("registered 26");
    expect(readme).not.toContain("all 19 `teamwork_*` tools");
  });
});
