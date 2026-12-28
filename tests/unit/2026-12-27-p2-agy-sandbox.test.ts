import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Regression tests for Wave P2 cluster `agy-sandbox`:
 * - #931 / #925: contrib/agy-sandbox/alias_proxy.py
 *   - redact query-string secrets in JSONL log (path & upstream_path)
 *   - single JSONL entry per request (serialized with lock)
 *   - clean 502 on non-SSE IncompleteRead before headers sent
 *   - never send 502 after 200 SSE headers on mid-stream client disconnect
 * - #928 / #923: contrib/agy-sandbox/dump.sh
 *   - exclude home/.cache, home/.local, home/.npm by default
 *   - include them when --include-caches is passed
 *   - write archive atomically via temp file + mv and clean up meta/temp on failure
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const DUMP_SH = join(SANDBOX_DIR, "dump.sh");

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

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("alias_proxy.py (#931, #925)", () => {
  test("redacts query-string secrets in JSONL logs while forwarding intact to upstream", () => {
    const py = `
import http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

seen_upstream = []
with tempfile.TemporaryDirectory() as td:
    class Upstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            seen_upstream.append(self.path)
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()

    c = http.client.HTTPConnection("127.0.0.1", p.server_address[1], timeout=5)
    c.request(
        "POST",
        "/v1beta/models/gemini-4-neon:generateContent?alt=sse&key=SUPER_SECRET_KEY&api_key=SECOND_SECRET&token=THIRD_SECRET",
        body=b'{"x":1}',
        headers={"Content-Type": "application/json", "Authorization": "Bearer hdr-secret"},
    )
    r = c.getresponse()
    r.read()
    status = r.status
    c.close()

    p.shutdown()
    u.shutdown()
    p.server_close()
    u.server_close()

    entries = [json.loads(line) for line in open(log, encoding="utf-8")]
    print(json.dumps({"status": status, "entries": entries, "seen_upstream": seen_upstream}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      status: number;
      entries: Array<{
        seq: number;
        path: string;
        upstream_path: string;
        headers: Record<string, string>;
        upstream_status?: number;
        error?: string;
      }>;
      seen_upstream: string[];
    };

    expect(data.status).toBe(200);
    expect(data.entries).toHaveLength(1);
    const entry = data.entries[0]!;
    expect(entry.seq).toBe(1);
    expect(entry.headers.Authorization).toBe("[REDACTED]");

    // Secrets must NOT appear in logged path or upstream_path.
    for (const secret of ["SUPER_SECRET_KEY", "SECOND_SECRET", "THIRD_SECRET"]) {
      expect(entry.path).not.toContain(secret);
      expect(entry.upstream_path).not.toContain(secret);
    }
    // Non-sensitive query parameter must be preserved.
    expect(entry.path).toContain("alt=sse");
    expect(entry.upstream_path).toContain("alt=sse");
    expect(entry.path).toContain("key=[REDACTED]");
    expect(entry.upstream_path).toContain("key=[REDACTED]");

    // Upstream itself still receives the original query string.
    expect(data.seen_upstream[0]).toContain("key=SUPER_SECRET_KEY");
  });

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
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()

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
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    stderr_buf = io.StringIO()
    old_stderr = sys.stderr
    sys.stderr = stderr_buf
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()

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
        time.sleep(0.5)
    finally:
        p.shutdown()
        u.shutdown()
        p.server_close()
        u.server_close()
        sys.stderr = old_stderr

    entries = [json.loads(line) for line in open(log, encoding="utf-8")]
    print(json.dumps({"entries": entries, "server_log": stderr_buf.getvalue()}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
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

  test("serializes append_log with state.lock and keeps seq unique under concurrency", () => {
    const py = `
import concurrent.futures, http.client, http.server, json, os, sys, tempfile, threading
sys.path.insert(0, os.environ["SANDBOX_DIR"])
import alias_proxy

with tempfile.TemporaryDirectory() as td:
    class FastUpstream(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FastUpstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()

    port = p.server_address[1]
    def hit(i):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("POST", f"/v1beta/models/gemini-4-neon:gen?key=secret-{i}", body=b'{}', headers={"Content-Type": "application/json"})
        r = c.getresponse()
        r.read()
        c.close()
        return r.status

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        statuses = list(ex.map(hit, range(24)))

    p.shutdown()
    u.shutdown()
    p.server_close()
    u.server_close()

    entries = [json.loads(line) for line in open(log, encoding="utf-8")]
    seqs = [e["seq"] for e in entries]
    leaks = [e for e in entries if "secret-" in e.get("path", "") or "secret-" in e.get("upstream_path", "")]
    print(json.dumps({"statuses": statuses, "count": len(entries), "unique_seqs": len(set(seqs)), "leaks": len(leaks)}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      statuses: number[];
      count: number;
      unique_seqs: number;
      leaks: number;
    };
    expect(data.statuses.every((s) => s === 200)).toBe(true);
    expect(data.count).toBe(24);
    expect(data.unique_seqs).toBe(24);
    expect(data.leaks).toBe(0);
  });

  test("persists pending request entry once when shutdown occurs mid-stream", () => {
    const py = `
import http.client, http.server, json, os, socket, sys, tempfile, threading, time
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
                for _ in range(100):
                    self.wfile.write(b"data: x\\n\\n")
                    self.wfile.flush()
                    time.sleep(0.05)
            except OSError:
                pass

    u = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SSEUpstream)
    threading.Thread(target=u.serve_forever, daemon=True).start()
    log = os.path.join(td, "proxy.jsonl")
    ps = alias_proxy.ProxyState(f"http://127.0.0.1:{u.server_address[1]}", {"gemini-4-neon": "group/agy-teamwork"}, "k", log)
    p = alias_proxy.ProxyServer(("127.0.0.1", 0), alias_proxy.ProxyHandler, ps)
    threading.Thread(target=p.serve_forever, daemon=True).start()
    port = p.server_address[1]
    sock = socket.create_connection(("127.0.0.1", port), timeout=5)
    body = b"{}"
    req = (
        f"POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\\r\\n"
        f"Host: 127.0.0.1:{port}\\r\\n"
        "Content-Type: application/json\\r\\n"
        f"Content-Length: {len(body)}\\r\\n\\r\\n"
    ).encode() + body
    sock.sendall(req)
    sock.recv(1024)
    time.sleep(0.05)
    p.shutdown()
    p.server_close()
    u.shutdown()
    u.server_close()
    sock.close()
    time.sleep(0.2)
    entries = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({"entries": entries}))
`;
    const res = runPython(py);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout) as {
      entries: Array<{ seq: number; path: string }>;
    };
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]!.seq).toBe(1);
    expect(data.entries[0]!.path).toContain("alt=sse");
  });
});

describe("dump.sh (#928, #923)", () => {
  test("preserves executable bit", () => {
    const mode = statSync(DUMP_SH).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  test("excludes home/.cache, home/.local, home/.npm by default and includes them with --include-caches", () => {
    const scratch = makeTempDir("agy-dump-caches-");
    try {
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
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("rejects directory output and checksum destinations as exact file paths", () => {
    const scratch = makeTempDir("agy-dump-dir-");
    try {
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
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("preserves an existing output archive mode on publication", () => {
    const scratch = makeTempDir("agy-dump-mode-");
    try {
      const runDir = join(scratch, "run");
      const tracesDir = join(scratch, "traces");
      mkdirSync(join(runDir, "home"), { recursive: true });
      writeFileSync(join(runDir, "home", "a.txt"), "hi");
      const out = join(tracesDir, "probe", "out.tar.gz");
      mkdirSync(join(tracesDir, "probe"), { recursive: true });
      writeFileSync(out, "old");
      chmodSync(out, 0o600);
      const res = spawnSync(
        "bash",
        [DUMP_SH, "--run-dir", runDir, "--team-id", "probe", "--audit-traces", tracesDir, "--output", out],
        { encoding: "utf8" },
      );
      expect(res.status).toBe(0);
      expect(statSync(out).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("leaves no truncated archive, sha256, temp file, or orphaned meta.json on tar failure", () => {
    const scratch = makeTempDir("agy-dump-fail-");
    try {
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
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
