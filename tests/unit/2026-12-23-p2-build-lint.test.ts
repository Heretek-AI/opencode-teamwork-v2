import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasFocusedOrSkippedTest } from "../../scripts/lint.mjs";

// #666 (P2): the focused/skipped-test guard only fired when a modifier
// word was followed by a call, so binding the modifier first evaded it.
// NOTE: violating shapes below live inside string literals (masked by
// scripts/lint.mjs when scanning tests/, exactly as in lint.test.ts), so
// these specimens must not trip the repo lint gate itself.
//
// Scope note (false positives): a repo search found no legitimate
// `.skip`/`.only` property/method use on non-test receivers in src/ or
// tests/ (`todo` hits are config fields, and `todo` is not in the
// existing modifier set). The fix therefore flags modifier *bindings*
// only on test/describe/it-ish receivers; direct-call behaviour for
// arbitrary receivers is preserved from the pre-existing guard.

describe("lint hasFocusedOrSkippedTest aliased bindings (#666)", () => {
  test("flags modifier assigned to a bare name then called", () => {
    expect(hasFocusedOrSkippedTest('const o = test.only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = it.skip; s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = test.skipIf; s(true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('let o; o = describe.only; o("x", () => {});')).toBe(true);
  });

  test("flags modifier destructured from a test receiver", () => {
    expect(hasFocusedOrSkippedTest('const { only } = test; only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { skip: s } = describe; s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { only: o } = it; o("x", () => {});')).toBe(true);
  });

  test("flags bracketed and computed-concat modifier forms", () => {
    expect(hasFocusedOrSkippedTest('test["sk" + "ip"]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest("test['on' + 'ly'](\"x\", () => {});")).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = test["only"]; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = test["on" + "ly"]; o("x", () => {});')).toBe(true);
  });

  test("flags static bracket namespace members (bt[\"test\"].only) (#669 CR)", () => {
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const focused = bt["test"].only; focused("focused", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; bt["test"].only("focused", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const { only } = bt["test"]; only("focused", () => {});'),
    ).toBe(true);
    // Dynamic keys stay unclassified (no false positive).
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const focused = bt[key].only; focused("focused", () => {});'),
    ).toBe(false);
  });

  test("flags chained modifier bindings and aliases of the test object", () => {
    expect(hasFocusedOrSkippedTest('const f = test.only.concurrent; f("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = test; const o = t.only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = test; const { skip } = t; skip("x", () => {});')).toBe(true);
  });

  test("controls: direct forms still flag, masked and non-test shapes pass", () => {
    expect(hasFocusedOrSkippedTest('test.only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["only"]("x", () => {});')).toBe(true);
    // Ordinary property access on non-test receivers is not a test modifier.
    expect(hasFocusedOrSkippedTest("const only = cfg.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const s = cfg.skip; const o = runner.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest('const { only } = cfg; const { skip } = runner;')).toBe(false);
    expect(hasFocusedOrSkippedTest('obj["sk" + "ip"];')).toBe(false);
    // Specimens inside strings/comments stay masked.
    expect(hasFocusedOrSkippedTest('const s = "const o = test.only;";')).toBe(false);
    expect(hasFocusedOrSkippedTest('// const { only } = test;\ntest("x", () => {});')).toBe(false);
  });
});

describe("lint CLI aliased focused/skipped gate (#666)", () => {
  const repoRoot = join(import.meta.dir, "..", "..");

  function runLintFixture(files: Record<string, string>): {
    status: number | null;
    stdout: string;
    stderr: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "teamwork-lint-cli-"));
    try {
      mkdirSync(join(root, "scripts"), { recursive: true });
      copyFileSync(join(repoRoot, "scripts", "lint.mjs"), join(root, "scripts", "lint.mjs"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ files: [] }));
      for (const [rel, content] of Object.entries(files)) {
        const path = join(root, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      const result = spawnSync(process.execPath, [join(root, "scripts", "lint.mjs")], {
        cwd: root,
        encoding: "utf8",
      });
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const header = 'import { test, describe, it } from "bun:test";\n';

  test("exits 1 for a modifier bound to a bare name", () => {
    const src = header + 'const o = test.only;\no("planted", () => {});\n';
    const run = runLintFixture({ "tests/p2-alias.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/p2-alias.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("exits 1 for a destructured modifier", () => {
    const src = header + 'const { only } = test;\nonly("planted", () => {});\n';
    const run = runLintFixture({ "tests/p2-destructured.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/p2-destructured.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("exits 1 for a computed-concat modifier call", () => {
    const src = header + 'test["sk" + "ip"]("planted", () => {});\n';
    const run = runLintFixture({ "tests/p2-computed.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/p2-computed.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("clean fixture with masked specimens and non-test properties exits 0", () => {
    const src =
      header +
      'const s = "const o = test.only; o(\\"x\\", () => {});";\n' +
      "const cfg = { only: 1, skip: 2 };\n" +
      "const a = cfg.only;\n" +
      "const b = cfg.skip;\n" +
      'test("clean", () => {});\n';
    const run = runLintFixture({ "tests/p2-clean.test.ts": src });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lint: ok");
    expect(run.stderr).toBe("");
  });
});
