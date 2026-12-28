import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function runLintFixture(packageJson: Record<string, unknown>): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-lint-build-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(REPO_ROOT, "scripts", "lint.mjs"), join(root, "scripts", "lint.mjs"));
    writeFileSync(join(root, "package.json"), JSON.stringify(packageJson, null, 2));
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

describe("Wave P3 lint-build remediation (#932, #933, #934)", () => {
  test("#932 LOCAL-PATHS leg scans package.json even when omitted from files", () => {
    const localPath = "/ho" + "me/alice/.local/share/secret";
    const run = runLintFixture({
      name: "fixture",
      files: [],
      repository: { url: `file://${localPath}` },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("package.json:");
    expect(run.stderr).toContain("machine-local path in shipped file");
  });

  test("#932 LOCAL-PATHS leg reports package.json once even when listed in files", () => {
    const localPath = "/ho" + "me/alice/.local/share/secret";
    const run = runLintFixture({
      name: "fixture",
      files: ["package.json"],
      repository: { url: `file://${localPath}` },
    });
    expect(run.status).toBe(1);
    const matches = run.stderr
      .split(/\r?\n/)
      .filter((line) => line.startsWith("package.json:") && line.includes("machine-local path"));
    expect(matches).toHaveLength(1);
  });

  test("#933 normalizeBuiltinSpecifierText treats function/class expression braces as expression values", () => {
    // Function expressions: trailing `/` is division, not regex literal.
    expect(
      normalizeBuiltinSpecifierText('const f = function() {} / require("fs") / 2;'),
    ).toBe('const f = function() {} / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const f = function named(a) { return a; } / require("path") / 2;'),
    ).toBe('const f = function named(a) { return a; } / require("node:path") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const f = async function() {} / require("os") / 2;'),
    ).toBe('const f = async function() {} / require("node:os") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const f = function*() {} / require("crypto") / 2;'),
    ).toBe('const f = function*() {} / require("node:crypto") / 2;');
    expect(
      normalizeBuiltinSpecifierText('return function() {} / require("fs") / 2;'),
    ).toBe('return function() {} / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const x = (function() {} / require("fs") / 2);'),
    ).toBe('const x = (function() {} / require("node:fs") / 2);');

    // Class expressions: trailing `/` is division, not regex literal.
    expect(
      normalizeBuiltinSpecifierText('const c = class {} / require("fs") / 2;'),
    ).toBe('const c = class {} / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const c = class Foo {} / require("path") / 2;'),
    ).toBe('const c = class Foo {} / require("node:path") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const c = class Foo extends Base {} / require("os") / 2;'),
    ).toBe('const c = class Foo extends Base {} / require("node:os") / 2;');
    expect(
      normalizeBuiltinSpecifierText('const c = class extends makeBase({}) {} / require("crypto") / 2;'),
    ).toBe('const c = class extends makeBase({}) {} / require("node:crypto") / 2;');

    // Nested class expression inside extends clause.
    expect(
      normalizeBuiltinSpecifierText('const c = class extends class {} {} / require("fs") / 2;'),
    ).toBe('const c = class extends class {} {} / require("node:fs") / 2;');

    // Statement-position declarations stay statement blocks: trailing `/` starts a regex.
    expect(
      normalizeBuiltinSpecifierText('function f() {} /require("fs")/.test(x);'),
    ).toBe('function f() {} /require("fs")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('async function f() {} /require("fs")/.test(x);'),
    ).toBe('async function f() {} /require("fs")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('class C {} /require("fs")/.test(x);'),
    ).toBe('class C {} /require("fs")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('export default function() {} /require("fs")/.test(x);'),
    ).toBe('export default function() {} /require("fs")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('if (ok) { function f() {} /require("fs")/.test(x); }'),
    ).toBe('if (ok) { function f() {} /require("fs")/.test(x); }');
  });

  test("#940 normalizeBuiltinSpecifierText keeps declarations after ASI, class keys, function-expression bodies, and switch labels", () => {
    const preserved = [
      'const a = 1\nfunction f() {}\n/require("fs")/.test(s)',
      'const a = 1\nclass C {}\n/require("fs")/.test(s)',
      'const a = 1\nasync function f() {}\n/require("fs")/.test(s)',
      'const x = { class: 1 }; function f() {} /require("fs")/.test(s);',
      'const f = function() { function g() {} /require("fs")/.test(s); };',
      'switch (x) { case 1: function f() {} /require("fs")/.test(s); }',
      'switch (x) { case 1: class C {} /require("fs")/.test(s); }',
      'switch (x) { default: function f() {} /require("fs")/.test(s); }',
      'switch (x) { default: class C {} /require("fs")/.test(s); }',
      'switch (x) { case flag ? 1 : 2: function f() {} /require("fs")/.test(s); }',
      'switch (x) { case { a: 1 }: function f() {} /require("fs")/.test(s); }',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
    // Existing expression/division behavior stays intact.
    expect(
      normalizeBuiltinSpecifierText('const f = async function() {} / require("os") / 2;'),
    ).toBe('const f = async function() {} / require("node:os") / 2;');
  });

  test("#934 CODEOWNERS covers .github/codeql/, .github/actionlint.yaml, and agents/", () => {
    const codeowners = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8");
    const lines = codeowners
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter((line) => line !== "");
    expect(lines).toContain("/.github/codeql/ @BillyOutlast");
    expect(lines).toContain("/.github/actionlint.yaml @BillyOutlast");
    expect(lines).toContain("/agents/ @BillyOutlast");
  });
});
