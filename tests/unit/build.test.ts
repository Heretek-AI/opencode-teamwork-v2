import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";
import { maskNonCode } from "../../scripts/lint.mjs";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function makeFakeNodeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "teamwork-build-fakenode-"));
  const fakeNode = join(dir, "node");
  writeFileSync(
    fakeNode,
    '#!/bin/sh\necho "FAKE_NODE_CALLED: $*" >&2\nexit 127\n',
  );
  chmodSync(fakeNode, 0o755);
  return dir;
}

function pathWithFakeNode(fakeDir: string): string {
  const delimiter = process.platform === "win32" ? ";" : ":";
  return `${fakeDir}${delimiter}${process.env.PATH ?? ""}`;
}

function copyBuildFixture(root: string): void {
  cpSync(join(REPO_ROOT, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(REPO_ROOT, "src"), join(root, "src"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "tsconfig.build.json"), join(root, "tsconfig.build.json"));
  copyFileSync(join(REPO_ROOT, "package.json"), join(root, "package.json"));
}

describe("build normalizeBuiltinSpecifierText", () => {
  test("normalizes only actual module specifier literals and preserves strings/templates/regexes", () => {
    expect(normalizeBuiltinSpecifierText('import { x } from "fs";')).toBe(
      'import { x } from "node:fs";',
    );
    expect(normalizeBuiltinSpecifierText("export { readFile } from 'fs/promises';")).toBe(
      "export { readFile } from 'node:fs/promises';",
    );
    expect(normalizeBuiltinSpecifierText('export * from "os";')).toBe('export * from "node:os";');
    expect(normalizeBuiltinSpecifierText('const p = import("path");')).toBe(
      'const p = import("node:path");',
    );
    expect(normalizeBuiltinSpecifierText('const f = require("crypto");')).toBe(
      'const f = require("node:crypto");',
    );
    const data =
      '// require("fs")\n' +
      'const s = \'require("fs") from "os" import("path")\';\n' +
      'const t = `require("fs") from "os" import("path")`;\n' +
      'const d = (a) / require("fs") / 2;\n' +
      'const w = wrap(a) / require("os") / 2;\n' +
      'const u = `a${require("os")} from "fs"`;\n';
    const expected =
      '// require("fs")\n' +
      'const s = \'require("fs") from "os" import("path")\';\n' +
      'const t = `require("fs") from "os" import("path")`;\n' +
      'const d = (a) / require("node:fs") / 2;\n' +
      'const w = wrap(a) / require("node:os") / 2;\n' +
      'const u = `a${require("node:os")} from "fs"`;\n';
    expect(normalizeBuiltinSpecifierText(data)).toBe(expected);
    expect(
      normalizeBuiltinSpecifierText(
        'const r = /from "fs"|require\\("os"\\)/; const f = require("path");',
      ),
    ).toBe('const r = /from "fs"|require\\("os"\\)/; const f = require("node:path");');
  });

  test("does not rewrite regex literals after control-flow conditions or class heritage", () => {
    const preserved = [
      'if (x) /require("fs")/.test(y);',
      'while (x) /import("path")/.test(y);',
      'for (;;) /from "os"/.test(y);',
      'if ((x)) /require("fs")/.test(y);',
      'with (x) /require("fs")/.test(y);',
      'for await (const x of y) /require("fs")/.test(y);',
      'export default /require("fs")/.test(y);',
      'const x = obj.default / 2;',
      'class C extends /require("fs")/ {}',
      'const C = class extends /import("path")/ {};',
      'class C extends /from "os"|require\\("crypto"\\)/ {}',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
    expect(
      normalizeBuiltinSpecifierText('const q = obj.extends / require("fs") / 2;'),
    ).toBe('const q = obj.extends / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText(
        'const c = class extends /require("path")/ {} / require("fs") / 2;',
      ),
    ).toBe('const c = class extends /require("path")/ {} / require("node:fs") / 2;');
  });

  test("treats function/class expression braces as expression values and keeps declaration regexes", () => {
    const cases: Array<[string, string]> = [
      ['const f = function() {} / require("fs") / 2;', 'const f = function() {} / require("node:fs") / 2;'],
      [
        'const f = function named(a) { return a; } / require("path") / 2;',
        'const f = function named(a) { return a; } / require("node:path") / 2;',
      ],
      ['const f = async function() {} / require("os") / 2;', 'const f = async function() {} / require("node:os") / 2;'],
      ['const f = function*() {} / require("crypto") / 2;', 'const f = function*() {} / require("node:crypto") / 2;'],
      ['return function() {} / require("fs") / 2;', 'return function() {} / require("node:fs") / 2;'],
      ['const x = (function() {} / require("fs") / 2);', 'const x = (function() {} / require("node:fs") / 2);'],
      ['const c = class {} / require("fs") / 2;', 'const c = class {} / require("node:fs") / 2;'],
      ['const c = class Foo {} / require("path") / 2;', 'const c = class Foo {} / require("node:path") / 2;'],
      [
        'const c = class Foo extends Base {} / require("os") / 2;',
        'const c = class Foo extends Base {} / require("node:os") / 2;',
      ],
      [
        'const c = class extends makeBase({}) {} / require("crypto") / 2;',
        'const c = class extends makeBase({}) {} / require("node:crypto") / 2;',
      ],
      [
        'const c = class extends class {} {} / require("fs") / 2;',
        'const c = class extends class {} {} / require("node:fs") / 2;',
      ],
      [
        'const c = class extends function() {} {} / require("fs") / 2;',
        'const c = class extends function() {} {} / require("node:fs") / 2;',
      ],
      [
        'const c = class extends class { m() {} } {} / require("fs") / 2;',
        'const c = class extends class { m() {} } {} / require("node:fs") / 2;',
      ],
      [
        'const c = class extends function named(a) { return a; } {} / require("path") / 2;',
        'const c = class extends function named(a) { return a; } {} / require("node:path") / 2;',
      ],
      [
        'const c = class extends class Base { m() { if (x) {} } } {} / require("os") / 2;',
        'const c = class extends class Base { m() { if (x) {} } } {} / require("node:os") / 2;',
      ],
      [
        'const c = class extends function() { function inner() {} } {} / require("crypto") / 2;',
        'const c = class extends function() { function inner() {} } {} / require("node:crypto") / 2;',
      ],
      [
        'const C = class { class = 1; x = class {} / require("fs") / 2; };',
        'const C = class { class = 1; x = class {} / require("node:fs") / 2; };',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
    const preserved = [
      'function f() {} /require("fs")/.test(x);',
      'async function f() {} /require("fs")/.test(x);',
      'class C {} /require("fs")/.test(x);',
      'export default function() {} /require("fs")/.test(x);',
      'if (ok) { function f() {} /require("fs")/.test(x); }',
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
      'class C extends class { m() {} } {} /require("fs")/.test(x);',
      'foo: { break foo; }\n/require("fs")/.test("x");',
      'switch (1) { case 1: { } /import("path")/.test("x"); }',
      'switch (x) { case flag ? 1 : 2: { } /require("fs")/.test(x); }',
      'switch (x) { default: { } /require("fs")/.test(x); }',
      'if (ok) { foo: { break foo; } /require("fs")/.test(x); }',
      'function outer() {\n  return\n  function f() {}\n  /require("fs")/.test("x")\n}',
      'function f() {\n  return\n  {}\n  /require("fs")/.test("x")\n}',
      'function f() {\r\n  return\r\n  {}\r\n  /require("fs")/.test("x")\r\n}',
      'function f() {\n  return\u2028{}\n  /require("fs")/.test("x")\n}',
      'function f() {\n  return\u2028/require("fs")/.test("x")\n}',
      'if\u2028(x) /require("fs")/.test(y);',
      'while\u2029(x) /import("path")/.test(y);',
      'const C = class { class = 1; }; if (true) {} /require("fs")/.test("x");',
      'const C = class { class = 1; };\nif (true) {}\n/require("fs")/.test("x");',
      'const C = class { class() {} }; if (true) {} /require("fs")/.test("x");',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
    expect(
      normalizeBuiltinSpecifierText('const f = async function() {} / require("os") / 2;'),
    ).toBe('const f = async function() {} / require("node:os") / 2;');
  });

  test("handles labels, colons, CRLF and U+2028/2029 comments without corrupting code", () => {
    const cases: Array<[string, string]> = [
      [
        'const x = cond ? { a: 1 } : { b: require("fs") };',
        'const x = cond ? { a: 1 } : { b: require("node:fs") };',
      ],
      [
        'const o = { a: {} }; const q = o.a / require("fs") / 2;',
        'const o = { a: {} }; const q = o.a / require("node:fs") / 2;',
      ],
      ['foo: { }\nconst f = require("os");', 'foo: { }\nconst f = require("node:os");'],
      [
        'const s = "a\\\r\nrequire(\\"fs\\")"; const f = require("os");',
        'const s = "a\\\r\nrequire(\\"fs\\")"; const f = require("node:os");',
      ],
      [
        '// require("fs")\u2028const f = require("os");',
        '// require("fs")\u2028const f = require("node:os");',
      ],
      [
        '// require("fs")\u2029const f = require("path");',
        '// require("fs")\u2029const f = require("node:path");',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
  });

  test("finds parenthesized require/import forms and skips non-specifier contexts", () => {
    const cases: Array<[string, string]> = [
      ['(require)("fs");', '(require)("node:fs");'],
      ['((require))("fs");', '((require))("node:fs");'],
      ['(require /* comment */)("fs");', '(require /* comment */)("node:fs");'],
      ['(require)?.("fs");', '(require)?.("node:fs");'],
      ['require(("fs"));', 'require(("node:fs"));'],
      ['require((("fs")));', 'require((("node:fs")));'],
      ['import(("fs"));', 'import(("node:fs"));'],
      ['import(((\n  "path"\n)));', 'import(((\n  "node:path"\n)));'],
      ['require(("fs"), { a: 1 });', 'require(("node:fs"), { a: 1 });'],
      ['require((`fs`));', 'require((`node:fs`));'],
      [
        'for (let i = of / require("fs") / 2; i < 1; i++) {}',
        'for (let i = of / require("node:fs") / 2; i < 1; i++) {}',
      ],
      [
        'for (const x of of / require("fs") / 2) {}',
        'for (const x of of / require("node:fs") / 2) {}',
      ],
      [
        'for (let i; of / require("fs") / 2; ) {}',
        'for (let i; of / require("node:fs") / 2; ) {}',
      ],
      [
        'for (let of = of / require("fs") / 2; of < 1; of++) {}',
        'for (let of = of / require("node:fs") / 2; of < 1; of++) {}',
      ],
      [
        'export default {} / import("path") / 2;',
        'export default {} / import("node:path") / 2;',
      ],
      [
        'export default {} / require("fs") / 2;',
        'export default {} / require("node:fs") / 2;',
      ],
      ['const x = obj.default / require("fs");', 'const x = obj.default / require("node:fs");'],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
    const preserved = [
      'foo(require)("fs");',
      '(!require)("fs");',
      '(require, other)("fs");',
      'require(("fs") + ".js");',
      'obj.require("fs");',
      'const o = { require: "fs" };',
      'notrequire("fs");',
      'for (const x of /require("fs")/) {}',
      'for await (const x of /require("fs")/) {}',
      'for (let of of /require("fs")/) {}',
      'for (const of of /import("path")/) {}',
      'for (const using of /require("fs")/.source) {}',
      'for (let using of /require("fs")/) {}',
      'for (using of /require("fs")/) {}',
      'export default /require("fs")/.test(y);',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
  });

  test("normalizes escaped string/template literals resolving to bare builtins", () => {
    const cases: Array<[string, string]> = [
      ['require("f\\u0073");', 'require("node:f\\u0073");'],
      ["require('\\x66\\x73');", "require('node:\\x66\\x73');"],
      ['import("p\\u0061th");', 'import("node:p\\u0061th");'],
      ['require("f\\u{73}/promises");', 'require("node:f\\u{73}/promises");'],
      ['require((`f\\u0073`));', 'require((`node:f\\u0073`));'],
      ['const s = "l\\u0063al"; require(s);', 'const s = "l\\u0063al"; require(s);'],
      ['require("\\u006eode:fs");', 'require("\\u006eode:fs");'],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
    const regexEscaped = 'const r = /require("f\\u0073")/;';
    expect(normalizeBuiltinSpecifierText(regexEscaped)).toBe(regexEscaped);
  });
});

describe("build failure cleanup", () => {
  function makeFailureFixture(prefix: string): { root: string; binDir: string } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const binDir = join(root, "bin");
    copyBuildFixture(root);
    mkdirSync(binDir);
    // Fast fake tsc that leaves partial dist output before the bun build step.
    const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
    mkdirSync(join(tscBin, ".."), { recursive: true });
    writeFileSync(
      tscBin,
      'const fs = require("node:fs");\nfs.mkdirSync("dist/core", { recursive: true });\nfs.writeFileSync("dist/core/index.js", "export const partial = 1;\\n");\n',
    );
    return { root, binDir };
  }

  test("missing bun reports build: error without TypeError and removes partial dist", () => {
    const { root, binDir } = makeFailureFixture("teamwork-build-missing-bun-");
    try {
      const run = spawnSync(process.execPath, ["scripts/build.mjs"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: binDir },
        timeout: 120_000,
      });
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("build: bun build (plugin) could not start");
      expect(run.stderr).not.toContain("TypeError");
      expect(run.stderr).not.toContain("Cannot read properties of undefined");
      expect(existsSync(join(root, "dist"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("non-executable bun reports build: error and removes partial dist", () => {
    const { root, binDir } = makeFailureFixture("teamwork-build-eacces-bun-");
    try {
      const bunPath = join(binDir, "bun");
      writeFileSync(bunPath, "#!/bin/sh\nexit 0\n");
      chmodSync(bunPath, 0o644);
      const run = spawnSync(process.execPath, ["scripts/build.mjs"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: binDir },
        timeout: 120_000,
      });
      expect(run.status, `stderr=${run.stderr}`).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("build: bun build (plugin) could not start");
      expect(run.stderr).not.toContain("TypeError");
      expect(existsSync(join(root, "dist"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("node-free build and packaging", () => {
  test("build succeeds with node hidden, preserves literal text and emits only node: builtin specifiers", () => {
    const fakeDir = makeFakeNodeDir();
    const tempRoot = mkdtempSync(join(tmpdir(), "teamwork-build-fixture-"));
    try {
      copyBuildFixture(tempRoot);
      symlinkSync(join(REPO_ROOT, "node_modules"), join(tempRoot, "node_modules"), "dir");

      const cliPath = join(tempRoot, "src", "cli", "index.ts");
      const original = readFileSync(cliPath, "utf8");
      const oldLine = "      io.stdout(PACKAGE_VERSION);";
      const literal = ' require("fs") from "os" import("path")';
      const newLine =
        '      io.stdout(PACKAGE_VERSION + " require(\\"fs\\") from \\"os\\" import(\\"path\\")");';
      if (!original.includes(oldLine)) {
        throw new Error(
          `#776 fixture setup failed: src/cli/index.ts no longer contains ${JSON.stringify(oldLine)}`,
        );
      }
      writeFileSync(cliPath, original.replace(oldLine, newLine));

      const env = { ...process.env, PATH: pathWithFakeNode(fakeDir) };
      const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
        cwd: tempRoot,
        env,
        encoding: "utf8",
        timeout: 180_000,
      });
      expect(build.status, `build failed: stdout=${build.stdout} stderr=${build.stderr}`).toBe(0);
      expect(build.stdout, `build stderr: ${build.stderr}`).toBe("");
      expect(build.stderr).toContain("build: ok");
      expect(build.stderr).not.toContain("FAKE_NODE_CALLED");

      const specifierPattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)"([ ]*)"/g;
      for (const rel of ["dist/plugin/index.js", "dist/cli/index.js", "dist/core/index.js"]) {
        const text = readFileSync(join(tempRoot, rel), "utf8");
        // Find code-position module specifiers in masked text, then read the
        // literal value from the original text at that same span: embedded
        // require/import text inside strings must not count as a specifier.
        const masked = maskNonCode(text);
        const specifiers: string[] = [];
        for (const match of masked.matchAll(specifierPattern)) {
          const maskedContent = match[1] ?? "";
          const contentStart = (match.index ?? 0) + match[0].length - maskedContent.length - 1;
          specifiers.push(text.slice(contentStart, contentStart + maskedContent.length));
        }
        expect(specifiers.length, `${rel} should reference builtin specifiers`).toBeGreaterThan(0);
        expect(
          specifiers.every((spec) => spec.startsWith("node:")),
          `${rel} must reference only node: builtins, got: ${specifiers.join(", ")}`,
        ).toBe(true);
      }
      const bundle = readFileSync(join(tempRoot, "dist", "cli", "index.js"), "utf8");
      expect(bundle).toContain('from "node:');

      const version = spawnSync(process.execPath, ["dist/cli/index.js", "--version"], {
        cwd: tempRoot,
        env,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(version.status, `--version failed: stdout=${version.stdout} stderr=${version.stderr}`).toBe(0);
      expect(version.stdout).toContain(literal);
      expect(version.stdout).not.toContain("node:fs");
      expect(version.stdout).not.toContain("node:os");
      expect(version.stdout).not.toContain("node:path");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
      rmSync(fakeDir, { recursive: true, force: true });
    }
  }, 180_000);

  test("preinstall and lint succeed with node hidden from PATH", () => {
    const fakeDir = makeFakeNodeDir();
    try {
      const env = { ...process.env, PATH: pathWithFakeNode(fakeDir) };
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      const preinstall = pkg.scripts?.["preinstall"] ?? "";
      const pre = spawnSync("sh", ["-c", preinstall], {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(pre.status, `preinstall stderr=${pre.stderr}`).toBe(0);
      expect(pre.stderr).not.toContain("FAKE_NODE_CALLED");

      const lint = spawnSync(process.execPath, ["run", "lint"], {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(lint.status, `lint stderr=${lint.stderr}`).toBe(0);
      expect(lint.stderr).not.toContain("FAKE_NODE_CALLED");
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  }, 180_000);
});
