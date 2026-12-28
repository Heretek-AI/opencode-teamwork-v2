import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LOCKED_MODEL,
  RESULT_LINE,
  RESULT_STUB,
  TEAM_ID,
  expectManifestStrict,
  runHarness,
  withTraceFixture,
  type TraceFixture,
} from "./_helpers/trace-fixture.ts";

const OTHER_MODEL = "gemini-helium-low";
const STUB_AGY_OUT = "printf 'FAKEAGY_ARGS: %s\\n' \"$*\"";
const HIDDEN_VALUE_FLAGS: Array<{ flag: string; value: string }> = [
  { flag: "--app_data_dir", value: "/tmp/opencode/appdata" },
];
const HIDDEN_BOOL_FLAGS = ["--disable-memory"];

function requireCommand(fixture: TraceFixture, outcome: ReturnType<typeof runHarness>) {
  if (outcome.command === null) {
    throw new Error(`missing command.json (status=${String(outcome.status)} stderr=${outcome.stderr})`);
  }
  return outcome.command;
}

describe("trace harness Helium and gateway-model lock", () => {
  test("default Helium lock accepts exact model, rejects other models, and gates helium tier suffixes behind --allow-helium-tier", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      const locked = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=hi"],
      });
      expect(locked.status).toBe(0);
      expect(locked.spawned).toBe(true);
      const lockedCommand = requireCommand(fixture, locked);
      expect(lockedCommand.model_lock.decision).toBe("accept");
      expect(lockedCommand.model_lock.mode).toBe("locked");
      expect(lockedCommand.model_lock.reason).toBe(`exact ${LOCKED_MODEL}`);
      expect(lockedCommand.model_lock.locked_model).toBe(LOCKED_MODEL);
      expect(locked.stdoutLog).toContain("FAKEAGY_ARGS:");

      const rejected = runHarness(fixture, {
        agyArgs: ["--model", OTHER_MODEL, "--print=hi"],
      });
      expect(rejected.status).toBe(2);
      expect(rejected.spawned).toBe(false);
      expect(requireCommand(fixture, rejected).model_lock.decision).toBe("reject");
      expect(rejected.stdoutLog).not.toContain("FAKEAGY_ARGS:");

      const tierRejected = runHarness(fixture, {
        agyArgs: ["--model", "gemini-helium-high", "--print=hi"],
      });
      expect(tierRejected.status).toBe(2);
      expect(tierRejected.spawned).toBe(false);

      const tierAllowed = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--allow-helium-tier"],
        agyArgs: ["--model", "gemini-helium-high", "--print=hi"],
      });
      expect(tierAllowed.status).toBe(0);
      expect(tierAllowed.spawned).toBe(true);
      const tierCommand = requireCommand(fixture, tierAllowed);
      expect(tierCommand.model_lock.decision).toBe("accept");
      expect(tierCommand.model_lock.mode).toBe("helium-tier-allowed");
      expect(tierCommand.model_lock.reason).toBe(
        "--allow-helium-tier: gemini-helium-high",
      );
      expectManifestStrict(tierAllowed.bundle);
    });
  }, 30_000);

  test("gateway-model accepts exact/attached model with AGY_LLM_GATEWAY_URL and records gateway provenance", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      const env = {
        AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787",
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
      };
      const outcome = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: [
          "--model",
          "mock-teamwork",
          "--output-format",
          "stream-json",
          "--print=/teamwork [skip-interview] hi",
        ],
        env,
      });
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      const command = requireCommand(fixture, outcome);
      expect(command.model_lock).toEqual({
        decision: "accept",
        locked_model: LOCKED_MODEL,
        mode: "gateway-model",
        reason: "--gateway-model: mock-teamwork",
      });
      expect(command.gateway).toEqual({
        model: "mock-teamwork",
        url_set: true,
        wire_protocol: "genai",
      });
      expect(outcome.stdoutLog).toContain("FAKEAGY_ARGS:");

      const attached = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model=mock-teamwork"],
        agyArgs: ["--model=mock-teamwork", "--print=hi"],
        env,
      });
      expect(attached.status).toBe(0);
      expect(attached.spawned).toBe(true);
      expect(requireCommand(fixture, attached).model_lock.decision).toBe("accept");
      expect(requireCommand(fixture, attached).model_lock.mode).toBe("gateway-model");
      expectManifestStrict(attached.bundle);
    });
  }, 30_000);

  test("gateway-model rejects missing/empty URL, mismatched model, Helium fallback, env override, and empty/whitespace model", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      const env = { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:8787" };
      const noUrl = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--print=hi"],
      });
      expect(noUrl.status).toBe(2);
      expect(noUrl.spawned).toBe(false);
      expect(requireCommand(fixture, noUrl).model_lock.reason).toContain(
        "AGY_LLM_GATEWAY_URL",
      );
      expect(requireCommand(fixture, noUrl).gateway.url_set).toBe(false);

      const mismatch = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "another-model", "--print=hi"],
        env,
      });
      expect(mismatch.status).toBe(2);
      expect(mismatch.spawned).toBe(false);
      expect(requireCommand(fixture, mismatch).model_lock.reason).toBe(
        "model 'another-model' != --gateway-model 'mock-teamwork'",
      );

      const heliumFallback = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", LOCKED_MODEL, "--print=hi"],
        env,
      });
      expect(heliumFallback.status).toBe(2);
      expect(heliumFallback.spawned).toBe(false);

      const envOverride = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--print=hi"],
        env: { ...env, AGY_MODEL: "another-model" },
      });
      expect(envOverride.status).toBe(2);
      expect(envOverride.spawned).toBe(false);
      expect(requireCommand(fixture, envOverride).model_lock.reason).toContain("AGY_MODEL");
    });
  }, 30_000);

  test("effort preflight rejects discordant --effort with tier-suffixed models before spawn while matching efforts stay accepted", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      const rejectedCases: Array<{
        args: string[];
        harnessArgs?: string[];
        expectedEffort: string;
      }> = [
        { args: ["--model", LOCKED_MODEL, "--effort", "low", "--print=hi"], expectedEffort: "low" },
        {
          args: ["--model", "gemini-4-neon-high", "--effort", "low", "--print=hi"],
          harnessArgs: ["--timeout", "20", "--gateway-model", "gemini-4-neon-high"],
          expectedEffort: "low",
        },
      ];
      for (const testCase of rejectedCases) {
        const result = runHarness(fixture, {
          harnessArgs: testCase.harnessArgs ?? ["--timeout", "20"],
          agyArgs: testCase.args,
          env: { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:1" },
        });
        const label = testCase.args.join(" ");
        expect(result.status, label).toBe(2);
        expect(result.spawned, label).toBe(false);
        const command = requireCommand(fixture, result);
        expect(command.model_lock.decision, label).toBe("reject");
        expect(command.model_lock.mode, label).toBe("locked");
        expect(command.model_lock.reason, label).toContain(`--effort=${testCase.expectedEffort}`);
        expect(command.model_lock.reason, label).toMatch(/conflicts/i);
        expect(result.stderr, label).toContain("TRACE-AGY REJECTED (model lock):");
      }

      const matchingLocked = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--effort", "medium", "--print=hi"],
      });
      expect(matchingLocked.status).toBe(0);
      expect(requireCommand(fixture, matchingLocked).model_lock.mode).toBe("locked");

      expectManifestStrict(matchingLocked.bundle);
    });
  }, 30_000);

  test("effort preflight rejects duplicate --effort (last-wins matching tier) and empty --effort on a non-tier model before spawn", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      // Last-wins --effort=medium matches the gemini-helium-medium tier, so
      // only the duplicate branch (#838) can reject this before spawn.
      const duplicate = runHarness(fixture, {
        harnessArgs: ["--timeout", "20"],
        agyArgs: [
          "--model",
          LOCKED_MODEL,
          "--effort",
          "low",
          "--effort",
          "medium",
          "--print=hi",
        ],
      });
      expect(duplicate.status).toBe(2);
      expect(duplicate.spawned).toBe(false);
      const duplicateCommand = requireCommand(fixture, duplicate);
      expect(duplicateCommand.model_lock.decision).toBe("reject");
      expect(duplicateCommand.model_lock.mode).toBe("locked");
      expect(duplicateCommand.model_lock.reason).toContain("duplicate --effort");
      expect(duplicate.stderr).toContain("TRACE-AGY REJECTED (model lock):");
      expect(duplicate.stdoutLog).not.toContain("FAKEAGY_ARGS:");

      // mock-teamwork has no tier suffix, so the discordant branch cannot
      // reject an empty --effort=; only the empty branch (#838) can.
      const empty = runHarness(fixture, {
        harnessArgs: ["--timeout", "20", "--gateway-model", "mock-teamwork"],
        agyArgs: ["--model", "mock-teamwork", "--effort=", "--print=hi"],
        env: { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:1" },
      });
      expect(empty.status).toBe(2);
      expect(empty.spawned).toBe(false);
      const emptyCommand = requireCommand(fixture, empty);
      expect(emptyCommand.model_lock.decision).toBe("reject");
      expect(emptyCommand.model_lock.mode).toBe("locked");
      expect(emptyCommand.model_lock.reason).toContain("--effort given without a value");
      expect(empty.stderr).toContain("TRACE-AGY REJECTED (model lock):");
      expect(empty.stdoutLog).not.toContain("FAKEAGY_ARGS:");
    });
  }, 30_000);
});

describe("trace harness argument scanner and preflight", () => {
  test("value-taking flags before --model are accepted while duplicate model and separated --print stay rejected", () => {
    withTraceFixture(RESULT_STUB, (fixture) => {
      const accepted = runHarness(fixture, {
        agyArgs: [
          "--settings",
          "{}",
          "--model",
          LOCKED_MODEL,
          "--output-format",
          "stream-json",
          "--print=ping",
        ],
      });
      expect(accepted.status).toBe(0);
      expect(accepted.spawned).toBe(true);
      expect(accepted.command?.model_lock.decision).toBe("accept");
      expect(accepted.command?.output_format_requested).toBe("stream-json");
      expect(accepted.streamLog).toContain(RESULT_LINE);
      expect(accepted.streamLog).not.toContain("# stream-json not requested");

      const rejectedCases: string[][] = [
        ["--model", LOCKED_MODEL, "--settings", "{}", "--model", "claude-opus-5-5-high", "--print=ping"],
        ["--model", LOCKED_MODEL, "--settings", "{}", "--print", "ping"],
        ["--model", LOCKED_MODEL, "--print=ping", "--model", OTHER_MODEL],
      ];
      for (const agyArgs of rejectedCases) {
        const result = runHarness(fixture, { agyArgs });
        const label = agyArgs.join(" ");
        expect(result.status, label).toBe(2);
        expect(result.spawned, label).toBe(false);
        expect(requireCommand(fixture, result).model_lock.decision, label).toBe("reject");
        expect(result.stderr, label).toContain("TRACE-AGY REJECTED (model lock):");
      }

      const inputOnly = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--input-format", "stream-json", "--print=ping"],
      });
      expect(inputOnly.status).toBe(0);
      expect(requireCommand(fixture, inputOnly).output_format_requested).toBeNull();
      expect(inputOnly.streamLog).toMatch(/^# stream-json not requested/);
    });
  }, 30_000);

  test("hidden value/bool flags and single-dash Go flags cannot hide duplicate model or output-format", () => {
    withTraceFixture(RESULT_STUB, (fixture) => {
      for (const { flag, value } of HIDDEN_VALUE_FLAGS) {
        const duplicate = runHarness(fixture, {
          agyArgs: [
            "--model",
            LOCKED_MODEL,
            flag,
            value,
            "--model",
            OTHER_MODEL,
            "--print=ping",
          ],
        });
        expect(duplicate.status, flag).toBe(2);
        expect(duplicate.spawned, flag).toBe(false);
        expect(requireCommand(fixture, duplicate).model_lock.reason, flag).toContain(
          "duplicate --model",
        );

        const stream = runHarness(fixture, {
          agyArgs: [
            "--model",
            LOCKED_MODEL,
            flag,
            value,
            "--output-format",
            "stream-json",
            "--print=ping",
          ],
        });
        expect(stream.status, flag).toBe(0);
        expect(requireCommand(fixture, stream).output_format_requested, flag).toBe(
          "stream-json",
        );
        expect(stream.streamLog, flag).toContain(RESULT_LINE);
      }

      const hiddenBool = HIDDEN_BOOL_FLAGS[0] as string;
      const boolDuplicate = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, hiddenBool, "--model", OTHER_MODEL, "--print=ping"],
      });
      expect(boolDuplicate.status).toBe(2);
      expect(boolDuplicate.spawned).toBe(false);

      const singleDashCases: string[][] = [
        ["--model", LOCKED_MODEL, "-model=gemini-helium-low", "--print=hi"],
        ["-model=gemini-helium-low", "--print=hi"],
        [
          "--model",
          LOCKED_MODEL,
          "--cdp_port",
          "1234",
          "--model",
          OTHER_MODEL,
          "--print=hi",
        ],
      ];
      for (const agyArgs of singleDashCases) {
        const duplicate = runHarness(fixture, { agyArgs });
        expect(duplicate.status, agyArgs.join(" ")).toBe(2);
        expect(duplicate.spawned, agyArgs.join(" ")).toBe(false);
        expect(requireCommand(fixture, duplicate).model_lock.decision).toBe("reject");
      }

      const singleDashAccepted = runHarness(fixture, {
        agyArgs: [
          "-model",
          LOCKED_MODEL,
          "-output-format",
          "stream-json",
          "--print=hi",
        ],
      });
      expect(singleDashAccepted.status).toBe(0);
      expect(singleDashAccepted.spawned).toBe(true);
      expect(requireCommand(fixture, singleDashAccepted).output_format_requested).toBe(
        "stream-json",
      );
      expect(singleDashAccepted.streamLog).toContain(RESULT_LINE);
      expectManifestStrict(singleDashAccepted.bundle);
    });
  }, 60_000);

  test("meta-no-model subcommands spawn without a model; smuggled trailing flags or model rejects before spawn", () => {
    withTraceFixture(STUB_AGY_OUT, (fixture) => {
      for (const agyArgs of [["mcp", "list"]]) {
        const result = runHarness(fixture, { agyArgs });
        expect(result.status, agyArgs.join(" ")).toBe(0);
        expect(result.spawned, agyArgs.join(" ")).toBe(true);
        const command = requireCommand(fixture, result);
        expect(command.model_lock.decision, agyArgs.join(" ")).toBe("accept");
        expect(command.model_lock.mode, agyArgs.join(" ")).toBe("meta-no-model");
        expect(result.stdoutLog, agyArgs.join(" ")).toContain("FAKEAGY_ARGS:");
      }
      for (const agyArgs of [
        ["mcp", "--print=hi"],
        ["logout", "--model", LOCKED_MODEL],
        ["--version", "--model", LOCKED_MODEL],
      ]) {
        const result = runHarness(fixture, { agyArgs });
        expect(result.status, agyArgs.join(" ")).toBe(2);
        expect(result.spawned, agyArgs.join(" ")).toBe(false);
        expect(requireCommand(fixture, result).model_lock.decision).toBe("reject");
      }
    });
  }, 30_000);
});

describe("trace harness timeout validation and kill-after", () => {
  test("invalid --timeout values reject with usage exit 64 before bundle/spawn", () => {
    withTraceFixture(RESULT_STUB, (fixture) => {
      for (const value of [
        "--timeout=--version",
        "--timeout=0",
        "--timeout=abc",
      ]) {
        const harnessArgs =
          value.includes(" ") ? value.split(" ") : [value.includes("=") ? value : `--timeout=${value}`];
        const result = runHarness(fixture, {
          harnessArgs,
          agyArgs: ["--model", LOCKED_MODEL, "--print=timeout-test"],
        });
        expect(result.status, value).toBe(64);
        expect(result.spawned, value).toBe(false);
        expect(result.bundle, value).toBe("");
        expect(result.stderr, value).toContain("--timeout");
      }
    });
  }, 30_000);

  test("TERM-ignoring agy is killed shortly after --timeout via --kill-after escalation", () => {
    // Longer than spawnSync's 15s timeout so a missing SIGKILL escalation
    // fails visibly; the elapsed bound stays tolerant of contended CI CPUs.
    const stubBody = ['trap "" TERM', "sleep 30", "exit 0"].join("\n");
    withTraceFixture(stubBody, (fixture) => {
      const started = Date.now();
      const outcome = runHarness(fixture, {
        harnessArgs: ["--timeout", "1"],
        agyArgs: ["--model", LOCKED_MODEL, "--print=timeout-hard-kill"],
        env: { TRACE_KILL_AFTER_SECS: "0.1" },
        timeoutMs: 15_000,
      });
      const elapsed = Date.now() - started;
      expect([124, 137]).toContain(outcome.status ?? -1);
      expect(outcome.spawned).toBe(true);
      expect(String(requireCommand(fixture, outcome).exit_code)).toBe(String(outcome.status));
      expect(elapsed).toBeLessThan(10_000);
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});
