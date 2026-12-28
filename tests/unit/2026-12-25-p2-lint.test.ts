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

// #773 (P2): scripts/lint.mjs masked the bun:test skipped-test aliases
// only from the xit/xdescribe list; xtest was missed. Specimens below are
// assembled from parts and/or live inside template/string literals (masked
// by scripts/lint.mjs when scanning tests/), so this file must not trip
// the repo lint gate it tests.
const XT = "x" + "test";
const XI = "x" + "it";

describe("lint CLI focused/skipped gate xtest alias (#773)", () => {
  const repoRoot = join(import.meta.dir, "..", "..");

  function runLintFixture(files: Record<string, string>): {
    status: number | null;
    stdout: string;
    stderr: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "teamwork-lint-xtest-"));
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
        timeout: 15_000,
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

  test("exits 1 and reports a planted xtest skipped test", () => {
    const src = [
      `import { test, ${XT} } from "bun:test";`,
      'test("runs", () => {});',
      `${XT}("skipped", () => { throw new Error("must not run"); });`,
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/skip.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/skip.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("exits 1 for an xit contrast fixture", () => {
    const src = [
      `import { test, ${XI} } from "bun:test";`,
      'test("runs", () => {});',
      `${XI}("skipped", () => { throw new Error("must not run"); });`,
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/xit-contrast.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/xit-contrast.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("clean fixture exits 0", () => {
    const src = [
      'import { test } from "bun:test";',
      'test("clean", () => {});',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/clean.test.ts": src });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lint: ok");
    expect(run.stderr).toBe("");
  });

  test("exits 1 for a callable binding of xtest then called", () => {
    const src = [
      `import { test, ${XT} } from "bun:test";`,
      'test("runs", () => {});',
      `const s = ${XT};`,
      's("skipped", () => { throw new Error("must not run"); });',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/binding.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/binding.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("exits 1 for a renamed import alias of xtest", () => {
    const src = [
      `import { ${XT} as skipMe } from "bun:test";`,
      'skipMe("skipped", () => { throw new Error("must not run"); });',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/alias.test.ts": src });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/alias.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("exits 0 for an xtest-looking alias imported from a non-test module", () => {
    const src = [
      `import { ${XT} as helper } from "./local";`,
      'helper("not a test", () => {});',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/local-alias.test.ts": src });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lint: ok");
    expect(run.stderr).toBe("");
  });
});

describe("lint hasFocusedOrSkippedTest xtest alias (#773)", () => {
  test("flags direct, imported and bound xtest forms", () => {
    expect(hasFocusedOrSkippedTest(`${XT}("x", () => {});`)).toBe(true);
    expect(
      hasFocusedOrSkippedTest(`import { test, ${XT} } from "bun:test"; ${XT}("x", () => {});`),
    ).toBe(true);
    expect(hasFocusedOrSkippedTest(`const s = ${XT};`)).toBe(true);
    expect(hasFocusedOrSkippedTest(`const s = ${XT}; s("x", () => {});`)).toBe(true);
    // Contrast: xit detection is unchanged.
    expect(hasFocusedOrSkippedTest(`${XI}("x", () => {});`)).toBe(true);
  });

  test("flags renamed test-runner import aliases and their bindings", () => {
    expect(
      hasFocusedOrSkippedTest(
        `import { ${XT} as skipMe } from "bun:test"; skipMe("x", () => {});`,
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        `import { ${XT} as skipMe } from "bun:test"; const s = skipMe; s("x", () => {});`,
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        `import { ${XI} as skipIt } from "bun:test"; skipIt("x", () => {});`,
      ),
    ).toBe(true);
    // Controls: an unused test-runner import and a non-test-module alias
    // binding the same local name are ordinary code.
    expect(hasFocusedOrSkippedTest(`import { ${XT} } from "bun:test";`)).toBe(false);
    expect(
      hasFocusedOrSkippedTest(
        `import { ${XT} as skipMe } from "./local"; skipMe("x", () => {});`,
      ),
    ).toBe(false);
  });

  test("does not flag strings, comments, identifiers or lookalikes", () => {
    expect(hasFocusedOrSkippedTest(`const ${XT}ify = 1;`)).toBe(false);
    expect(hasFocusedOrSkippedTest(`// ${XT}(`)).toBe(false);
    expect(hasFocusedOrSkippedTest(`"${XT}("`)).toBe(false);
    expect(hasFocusedOrSkippedTest('exit("x");')).toBe(false);
  });
});
