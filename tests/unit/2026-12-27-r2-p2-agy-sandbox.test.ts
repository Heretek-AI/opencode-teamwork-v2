import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27-r2, cluster `p2-agy-sandbox`:
 * - #1092: contrib/agy-sandbox/alias_proxy.py must forward SSE bytes promptly
 *   (read1, not a 4 KiB blocking read) for close-delimited and chunked upstreams.
 * - #983: contrib/agy-sandbox/mock_gateway.py and alias_proxy.py stderr access
 *   logs must redact query-string secrets (`key=...`, etc) via redact_path_query.
 * - #984: the magpie upstream key must not be declared by compose.yaml, passed
 *   on proxy argv, or visible in agy/proxy env/argv/proc surfaces; the proxy
 *   reads it from stdin and the entrypoint moves it via pipe fd and re-exec.
 *   (The trace-agy.sh `_KEY` pattern gap is owned by the p2-trace-redact squad.)
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r2-agy-sandbox-${label}-`));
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

describe("alias_proxy.py SSE streaming (#1092)", () => {
  test("delivers first SSE bytes promptly for close-delimited and chunked upstreams", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

alias_proxy.ProxyHandler.log_message = lambda self, *a: None

def run_case(chunked):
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
            time.sleep(1.2)
            emit(b"data: second-event\\r\\n\\r\\n")
            if chunked:
                self.wfile.write(b"0\\r\\n\\r\\n")
                self.wfile.flush()
            self.close_connection = True

    with tempfile.TemporaryDirectory() as td:
        u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
        threading.Thread(target=u.serve_forever, daemon=True).start()
        ps = alias_proxy.ProxyState(
            f"http://127.0.0.1:{u.server_address[1]}",
            {"gemini-4-neon": "group/agy-teamwork"},
            "k",
            os.path.join(td, "proxy.jsonl"),
        )
        p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
        threading.Thread(target=p.serve_forever, daemon=True).start()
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
            rest = r.read()
            status = r.status
            c.close()
        finally:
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
});

describe("backend stderr access-log redaction (#983)", () => {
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
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log_path = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(
        f"http://127.0.0.1:{u.server_address[1]}",
        {"gemini-4-neon": "group/agy-teamwork"},
        "k",
        log_path,
    )
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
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
});

describe("magpie upstream key isolation (#984)", () => {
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
threading.Thread(target=u.serve_forever, daemon=True).start()
try:
    with tempfile.TemporaryDirectory() as td:
        env = {k: v for k, v in os.environ.items() if k != "AGY_SANDBOX_MAGPIE_KEY"}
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
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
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
  });

  test("compose does not declare the magpie key and run.sh forwards it with -e at runtime", () => {
    const compose = readFileSync(join(SANDBOX_DIR, "compose.yaml"), "utf8");
    expect(compose).not.toContain("AGY_SANDBOX_MAGPIE_KEY");
    expect(compose).not.toContain("magpie-agy");
    const runner = readFileSync(join(SANDBOX_DIR, "run.sh"), "utf8");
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
});
