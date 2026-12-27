import { describe, expect, test } from "bun:test";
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
 * Gateway-mode sandbox + trace-agy gateway-model allowlist guards
 * (2026-12-26): agy 1.6.4 Enterprise Gateway mode (AGY_LLM_GATEWAY_URL) is
 * the only live path where `/teamwork` expands without a Google account
 * session; API-key `modelProvider: "gemini"` sends `/teamwork` literally.
 * These tests are deterministic and repo-only (no real agy, no host state,
 * no docker): fake-agy fixture for the harness, static guards for the
 * container files and docs.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HARNESS = join(REPO_ROOT, ".audit-traces", "bin", "trace-agy.sh");
const SANDBOX_DIR = join(REPO_ROOT, "contrib", "agy-sandbox");
const TEAM_ID = "p4-gateway-1226";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

function sectionBetween(text: string, startHeading: RegExp, endHeading: RegExp): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => startHeading.test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (endHeading.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

interface GatewayBlock {
  model: string | null;
  url_set: boolean;
  wire_protocol: string | null;
}

interface ModelLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

interface CommandJson {
  agy_argv: string[];
  exit_code: number | string;
  gateway: GatewayBlock;
  model_lock: ModelLock;
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface RunOptions {
  agyArgs: string[];
  harnessOptions?: string[];
  env?: Record<string, string | undefined>;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  command: CommandJson;
  stdoutLog: string;
}

const STUB_AGY = [
  "#!/usr/bin/env bash",
  'if [ "${1:-}" = "--version" ]; then',
  "  printf '1.9.9-fake\\n'",
  "  exit 0",
  "fi",
  'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
  '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
  "fi",
  'printf \'FAKEAGY_ARGS: %s\\n\' "$*"',
  "exit 0",
  "",
].join("\n");

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p4-gateway-1226-"));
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
  writeFileSync(stubPath, STUB_AGY);
  chmodSync(stubPath, 0o755);
  const markerPath = join(root, "agy-invoked.marker");
  return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
}

function bundlesUnder(repoRoot: string, teamId: string): string[] {
  const teamDir = join(repoRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

function runHarness(fixture: Fixture, options: RunOptions): RunOutcome {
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
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      "--timeout",
      "20",
      ...(options.harnessOptions ?? []),
      "--",
      ...options.agyArgs,
    ],
    { encoding: "utf8", env },
  );
  const after = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter((path) => !before.has(path));
  if (after.length !== 1) {
    throw new Error(
      `expected one bundle, got ${after.length} (status=${String(res.status)} stderr=${res.stderr})`,
    );
  }
  const bundle = after[0]!;
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(`bundle missing command.json (status=${String(res.status)})`);
  }
  const command = JSON.parse(readFileSync(commandPath, "utf8")) as CommandJson;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    stdoutLog: existsSync(join(bundle, "stdout.log"))
      ? readFileSync(join(bundle, "stdout.log"), "utf8")
      : "",
  };
}

function withFixture(body: (fixture: Fixture) => void): void {
  const fixture = createFixture();
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

describe("trace-agy gateway-model allowance", () => {
  test("accepts an exact --gateway-model match only when AGY_LLM_GATEWAY_URL is set", () => {
    withFixture((fixture) => {
      const env = {
        AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787",
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
      };
      const res = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: [
          "--model",
          "mock-teamwork",
          "--output-format",
          "stream-json",
          "--print=/teamwork [skip-interview] hi",
        ],
        env,
      });
      expect(res.status).toBe(0);
      expect(res.spawned).toBe(true);
      expect(res.command.model_lock.decision).toBe("accept");
      expect(res.command.model_lock.mode).toBe("gateway-model");
      expect(res.command.model_lock.reason).toBe("--gateway-model: mock-teamwork");
      expect(res.command.model_lock.locked_model).toBe("gemini-helium-medium");
      expect(res.command.gateway).toEqual({
        model: "mock-teamwork",
        url_set: true,
        wire_protocol: "genai",
      });
      expect(res.stdoutLog).toContain("FAKEAGY_ARGS:");

      const attached = runHarness(fixture, {
        harnessOptions: ["--gateway-model=mock-teamwork"],
        agyArgs: ["--model=mock-teamwork", "--print=hi"],
        env,
      });
      expect(attached.status).toBe(0);
      expect(attached.command.model_lock.decision).toBe("accept");
      expect(attached.command.model_lock.mode).toBe("gateway-model");
    });
  }, 60_000);

  test("rejects gateway-model without gateway URL, mismatched model, or non-gateway fallback", () => {
    withFixture((fixture) => {
      const noUrl = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--print=hi"],
      });
      expect(noUrl.status).toBe(2);
      expect(noUrl.spawned).toBe(false);
      expect(noUrl.command.model_lock.decision).toBe("reject");
      expect(noUrl.command.model_lock.mode).toBe("locked");
      expect(noUrl.command.model_lock.reason).toContain("AGY_LLM_GATEWAY_URL");
      expect(noUrl.command.gateway.url_set).toBe(false);
      expect(noUrl.stdoutLog).not.toContain("FAKEAGY_ARGS");

      const env = { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787" };
      const mismatch = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "another-model", "--print=hi"],
        env,
      });
      expect(mismatch.status).toBe(2);
      expect(mismatch.spawned).toBe(false);
      expect(mismatch.command.model_lock.reason).toBe(
        "model 'another-model' != --gateway-model 'mock-teamwork'",
      );

      const heliumFallback = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "gemini-helium-medium", "--print=hi"],
        env,
      });
      expect(heliumFallback.status).toBe(2);
      expect(heliumFallback.spawned).toBe(false);
      expect(heliumFallback.command.model_lock.decision).toBe("reject");

      const envOverride = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--print=hi"],
        env: { ...env, AGY_MODEL: "another-model" },
      });
      expect(envOverride.status).toBe(2);
      expect(envOverride.spawned).toBe(false);
      expect(envOverride.command.model_lock.reason).toContain("AGY_MODEL");
    });
  }, 60_000);

  test("rejects gateway-model when AGY_LLM_GATEWAY_URL is explicitly empty", () => {
    withFixture((fixture) => {
      const emptyUrl = runHarness(fixture, {
        harnessOptions: ["--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--print=hi"],
        env: { AGY_LLM_GATEWAY_URL: "" },
      });
      expect(emptyUrl.status).toBe(2);
      expect(emptyUrl.spawned).toBe(false);
      expect(emptyUrl.command.model_lock.decision).toBe("reject");
      expect(emptyUrl.command.model_lock.mode).toBe("locked");
      expect(emptyUrl.command.model_lock.reason).toContain("AGY_LLM_GATEWAY_URL");
      expect(emptyUrl.command.gateway.url_set).toBe(false);
      expect(emptyUrl.stdoutLog).not.toContain("FAKEAGY_ARGS");
    });
  }, 30_000);

  test("rejects empty or whitespace gateway model before creating a bundle or spawning", () => {
    const cases: Array<{ harnessOptions: string[]; label: string }> = [
      { harnessOptions: ["--gateway-model="], label: "empty" },
      { harnessOptions: ["--gateway-model", "bad model"], label: "whitespace" },
    ];
    withFixture((fixture) => {
      for (const testCase of cases) {
        const res = spawnSync(
          "bash",
          [
            fixture.harness,
            TEAM_ID,
            "--workspace",
            fixture.workspace,
            ...testCase.harnessOptions,
            "--",
            "--model",
            "mock-teamwork",
            "--print=hi",
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
              HOME: fixture.home,
              STUB_INVOKED_MARKER: fixture.markerPath,
              AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787",
            },
          },
        );
        expect(res.status, testCase.label).toBe(64);
        expect(existsSync(fixture.markerPath), testCase.label).toBe(false);
        expect(res.stderr, testCase.label).toContain("--gateway-model");
      }
    });
  }, 30_000);
});

describe("gateway sandbox container files and docs", () => {
  test("container files exist with pinned binary, offline mock default, and magpie alias profile", () => {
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
    const compose = readFileSync(join(SANDBOX_DIR, "compose.yaml"), "utf8");
    expect(compose).toContain("network_mode: none");
    expect(compose).toContain("profiles: [\"magpie\"]");
    expect(compose).toContain("network_mode: host");
    expect(compose).toContain("group/agy-teamwork");
    const entrypoint = readFileSync(join(SANDBOX_DIR, "entrypoint.sh"), "utf8");
    expect(entrypoint).toContain("--gateway-model");
    expect(entrypoint).toContain("AGY_SANDBOX_INTERACTIVE");
    expect(entrypoint).toContain("/audit/.audit-traces/bin/trace-agy.sh");
    const runner = readFileSync(join(SANDBOX_DIR, "run.sh"), "utf8");
    expect(runner).toContain("--interactive");
    expect(runner).toContain("dump.sh");
    const scenario = JSON.parse(
      readFileSync(join(SANDBOX_DIR, "scenarios", "teamwork-smoke.json"), "utf8"),
    ) as { models: string[]; responses: Array<{ parts?: Array<{ functionCall?: { name?: string; args?: { TypeName?: string } } }> }> };
    expect(scenario.models).toContain("gemini-4-neon");
    expect(scenario.responses[0]?.parts?.[0]?.functionCall?.name).toBe("invoke_subagent");
    expect(scenario.responses[0]?.parts?.[0]?.functionCall?.args?.TypeName).toBe("teamwork");
  });

  test("harness and docs record the gateway-mode /teamwork contract", () => {
    const trace = readFileSync(HARNESS, "utf8");
    expect(trace).toContain("--gateway-model MODEL");
    expect(trace).toContain("lock_mode=gateway-model");
    expect(trace).toContain("AGY_LLM_GATEWAY_URL");
    const gt = readRepo("docs/GROUND_TRUTH.md");
    const gtSection = sectionBetween(gt, /^## 2\./, /^## 3\./);
    expect(gtSection).toContain("AGY_LLM_GATEWAY_URL");
    expect(gtSection).toContain("authMethod=gateway");
    expect(gtSection).toContain("expanded_commands");
    expect(gtSection).toContain("/teamwork");
    const notes = readRepo("docs/NOTES.md");
    expect(notes).toContain("Gateway sandbox");
    expect(notes).toContain("group/agy-teamwork");
    const readme = readFileSync(join(SANDBOX_DIR, "README.md"), "utf8");
    expect(readme).toContain("AGY_LLM_GATEWAY_URL");
    expect(readme).toContain("magpie group add agy-teamwork");
    expect(readme).toContain("--gateway-model");
  });
});
