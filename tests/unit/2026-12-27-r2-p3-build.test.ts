import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function makeBuildFixture(prefix: string): { root: string; binDir: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const binDir = join(root, "bin");
  cpSync(join(REPO_ROOT, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(REPO_ROOT, "src"), join(root, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "tsconfig.build.json"), join(root, "tsconfig.build.json"));
  cpSync(join(REPO_ROOT, "package.json"), join(root, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  mkdirSync(binDir);
  symlinkSync(process.execPath, join(binDir, "node"));
  return { root, binDir };
}

describe("P3 build remediation #1007: runStep spawn failures fail cleanly and remove partial dist", () => {
  test("missing bun reports build: error without TypeError and removes partial dist", () => {
    const { root, binDir } = makeBuildFixture("teamwork-p3-build-missing-bun-");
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
  }, 120_000);

  test("non-executable bun reports build: error and removes partial dist", () => {
    const { root, binDir } = makeBuildFixture("teamwork-p3-build-eacces-bun-");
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
  }, 120_000);
});

describe("P3 build remediation #1010: regex literal after class extends is preserved", () => {
  test("class heritage regex with require-like text is not rewritten", () => {
    const inputs = [
      'class C extends /require("fs")/ {}',
      'const C = class extends /import("path")/ {};',
      'class C extends /from "os"|require\\("crypto"\\)/ {}',
    ];
    for (const input of inputs) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
  });

  test("extends after dot is an identifier operand and division still normalizes", () => {
    expect(
      normalizeBuiltinSpecifierText('const q = obj.extends / require("fs") / 2;'),
    ).toBe('const q = obj.extends / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText(
        'const c = class extends /require("path")/ {} / require("fs") / 2;',
      ),
    ).toBe('const c = class extends /require("path")/ {} / require("node:fs") / 2;');
  });
});

describe("P3 build remediation #1035: class-expression depth survives nested extends bodies", () => {
  test("nested function and class bodies in extends heritage do not consume the class marker", () => {
    expect(
      normalizeBuiltinSpecifierText(
        'const c = class extends function() {} {} / require("fs") / 2;',
      ),
    ).toBe('const c = class extends function() {} {} / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText(
        'const c = class extends class { m() {} } {} / require("fs") / 2;',
      ),
    ).toBe('const c = class extends class { m() {} } {} / require("node:fs") / 2;');
  });

  test("deeper nested bodies in class heritage still normalize trailing division", () => {
    const cases: Array<[string, string]> = [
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
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
  });

  test("declaration class with nested class-expression heritage keeps trailing regex", () => {
    const input = 'class C extends class { m() {} } {} /require("fs")/.test(x);';
    expect(normalizeBuiltinSpecifierText(input)).toBe(input);
  });
});

describe("P3 build remediation #1062: scanner state around labels, switch, ASI, class fields, CRLF and U+2028/2029", () => {
  test("labeled and switch-case blocks keep following regex literals verbatim", () => {
    const preserved = [
      'foo: { break foo; }\n/require("fs")/.test("x");',
      'switch (1) { case 1: { } /import("path")/.test("x"); }',
      'switch (x) { case flag ? 1 : 2: { } /require("fs")/.test(x); }',
      'switch (x) { default: { } /require("fs")/.test(x); }',
      'if (ok) { foo: { break foo; } /require("fs")/.test(x); }',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
  });

  test("ASI after return newline treats following function/block as statements", () => {
    const preserved = [
      'function outer() {\n  return\n  function f() {}\n  /require("fs")/.test("x")\n}',
      'function f() {\n  return\n  {}\n  /require("fs")/.test("x")\n}',
      'function f() {\r\n  return\r\n  {}\r\n  /require("fs")/.test("x")\r\n}',
      'function f() {\n  return\u2028{}\n  /require("fs")/.test("x")\n}',
      'function f() {\n  return\u2028/require("fs")/.test("x")\n}',
      'if\u2028(x) /require("fs")/.test(y);',
      'while\u2029(x) /import("path")/.test(y);',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
  });

  test("class field named class in a class expression does not derail following regex", () => {
    const preserved = [
      'const C = class { class = 1; }; if (true) {} /require("fs")/.test("x");',
      'const C = class { class = 1; };\nif (true) {}\n/require("fs")/.test("x");',
      'const C = class { class() {} }; if (true) {} /require("fs")/.test("x");',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
    expect(
      normalizeBuiltinSpecifierText(
        'const C = class { class = 1; x = class {} / require("fs") / 2; };',
      ),
    ).toBe(
      'const C = class { class = 1; x = class {} / require("node:fs") / 2; };',
    );
  });

  test("object/ternary colons and later real specifiers still normalize", () => {
    const cases: Array<[string, string]> = [
      [
        'const x = cond ? { a: 1 } : { b: require("fs") };',
        'const x = cond ? { a: 1 } : { b: require("node:fs") };',
      ],
      [
        'const o = { a: {} }; const q = o.a / require("fs") / 2;',
        'const o = { a: {} }; const q = o.a / require("node:fs") / 2;',
      ],
      [
        'foo: { }\nconst f = require("os");',
        'foo: { }\nconst f = require("node:os");',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
  });

  test("CRLF line continuations in strings and U+2028/2029 comments do not hide or corrupt code", () => {
    const crlfString =
      'const s = "a\\\r\nrequire(\\"fs\\")"; const f = require("os");';
    expect(normalizeBuiltinSpecifierText(crlfString)).toBe(
      'const s = "a\\\r\nrequire(\\"fs\\")"; const f = require("node:os");',
    );
    const u2028Comment = '// require("fs")\u2028const f = require("os");';
    expect(normalizeBuiltinSpecifierText(u2028Comment)).toBe(
      '// require("fs")\u2028const f = require("node:os");',
    );
    const u2029Comment = '// require("fs")\u2029const f = require("path");';
    expect(normalizeBuiltinSpecifierText(u2029Comment)).toBe(
      '// require("fs")\u2029const f = require("node:path");',
    );
  });
});

describe("P3 build remediation #1063: scanner finds valid-JS bare builtin specifier forms", () => {
  test("parenthesized require/import callee and arguments normalize", () => {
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
    ];
    for (const [input, expected] of cases) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(expected);
    }
  });

  test("non-specifier literal contexts stay untouched", () => {
    const preserved = [
      'foo(require)("fs");',
      '(!require)("fs");',
      '(require, other)("fs");',
      'require(("fs") + ".js");',
      'obj.require("fs");',
      'const o = { require: "fs" };',
      'notrequire("fs");',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
  });

  test("for-header of used as identifier operand is division and RHS for-of regex stays regex", () => {
    expect(
      normalizeBuiltinSpecifierText(
        'for (let i = of / require("fs") / 2; i < 1; i++) {}',
      ),
    ).toBe('for (let i = of / require("node:fs") / 2; i < 1; i++) {}');
    expect(
      normalizeBuiltinSpecifierText(
        'for (const x of of / require("fs") / 2) {}',
      ),
    ).toBe('for (const x of of / require("node:fs") / 2) {}');
    const preserved = [
      'for (const x of /require("fs")/) {}',
      'for await (const x of /require("fs")/) {}',
      'for (let of of /require("fs")/) {}',
      'for (const of of /import("path")/) {}',
      'for (const using of /require("fs")/.source) {}',
      'for (let using of /require("fs")/) {}',
      'for (using of /require("fs")/) {}',
    ];
    for (const input of preserved) {
      expect(normalizeBuiltinSpecifierText(input), input).toBe(input);
    }
    expect(
      normalizeBuiltinSpecifierText('for (let i; of / require("fs") / 2; ) {}'),
    ).toBe('for (let i; of / require("node:fs") / 2; ) {}');
    expect(
      normalizeBuiltinSpecifierText(
        'for (let of = of / require("fs") / 2; of < 1; of++) {}',
      ),
    ).toBe('for (let of = of / require("node:fs") / 2; of < 1; of++) {}');
  });

  test("export default object division still finds dynamic import", () => {
    expect(
      normalizeBuiltinSpecifierText('export default {} / import("path") / 2;'),
    ).toBe('export default {} / import("node:path") / 2;');
    expect(
      normalizeBuiltinSpecifierText('export default {} / require("fs") / 2;'),
    ).toBe('export default {} / require("node:fs") / 2;');
    expect(normalizeBuiltinSpecifierText('export default /require("fs")/.test(y);')).toBe(
      'export default /require("fs")/.test(y);',
    );
    expect(
      normalizeBuiltinSpecifierText('const x = obj.default / require("fs");'),
    ).toBe('const x = obj.default / require("node:fs");');
  });

  test("escaped string and template literals resolving to bare builtins normalize", () => {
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
