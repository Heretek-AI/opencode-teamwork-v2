import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";
import { hasEmptyCatch, hasFocusedOrSkippedTest } from "../../scripts/lint.mjs";

// #774/#764/#775/#776/#779 (P3): regression specimens live inside ordinary
// string literals (masked by scripts/lint.mjs when scanning tests/), so this
// file does not trip the repo lint gate it tests.

const repoRoot = join(import.meta.dir, "..", "..");

function runLintFixture(files: Record<string, string>): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const root = mkdtempSync(join(tmpdir(), "teamwork-lint-p3-"));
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

describe("lint focused/skipped guard paren/alias/dynamic-import/optional-bracket forms (#774/#764)", () => {
  test("flags parenthesized receivers, destructuring and aliases", () => {
    expect(hasFocusedOrSkippedTest('const o = (test).only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = ((test)).only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const {only} = (test); only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { skip: s } = (test); s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = (test); const o = t.only; o("x", () => {});')).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = (bt.test).only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = (bt["test"]).only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = (bt?.["test"]).only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(hasFocusedOrSkippedTest("const x = typeof (test).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const x = (test).only === undefined;")).toBe(false);
  });

  test("flags parenthesized receivers after non-callee keywords", () => {
    expect(hasFocusedOrSkippedTest("return (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("await (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("yield (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("throw (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("export default (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("wrap(test).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("makeTest().only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("(makeTest()).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("return (makeTest()).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("await (wrap(test)).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("typeof (test).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("obj.return(test).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("obj.default(test).only;")).toBe(false);
  });

  test("flags conditional aliases in either branch order", () => {
    expect(
      hasFocusedOrSkippedTest('const t = cond ? test : other; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond ? other : test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = cond ? bt.test : other; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = cond ? other : bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = cond ? bt.expect : other; const o = t.only;',
      ),
    ).toBe(false);
  });

  test("flags multi-line conditional aliases in either branch order", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const t = cond\n ? test\n : other; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = cond\n ? other\n : test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ? cfg\n : other; const o = t.only;'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ?? test; const o = t.only;'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n || test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n && test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ?.test; const o = t.only;'),
    ).toBe(false);
  });

  test("flags short-circuit aliases in alias and destructured sources (#801 review)", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const t = test || test; const focused = t.only; focused("focused", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = ready && test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = cond ?? test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const { only } = test || test; only("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const { skip } = cond ?? describe; skip("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = bt?.test || bt?.test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = cfg || other; const o = t.only; o("x", () => {});',
      ),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest(
        "const t = makeTest() || makeTest(); const o = t.only; o(\"x\", () => {});",
      ),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest(
        "const { only } = makeTest() || makeTest(); only(\"x\", () => {});",
      ),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest(
        'const t = test && makeTest(); const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = makeTest() || test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = makeTest() && makeTest(); const o = t.only; o("x", () => {});',
      ),
    ).toBe(false);
  });

  test("flags dynamic bun:test imports as namespace aliases", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const o = bt.test.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = (await import("bun:test")); const o = bt.test.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const o = bt["test"].only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const t = bt["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const t = bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const s = bt?.["xtest"]; s("x", () => {});',
      ),
    ).toBe(true);
  });

  test("flags optional-chained static bracket namespace members (#764)", () => {
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; bt?.["test"].only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = bt?.["test"].only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const { only } = bt?.["test"]; only("x", () => {});',
      ),
    ).toBe(true);
  });

  test("keeps the direct focused-test call control flagged", () => {
    expect(hasFocusedOrSkippedTest('test.only("x", () => {});')).toBe(true);
  });

  test("does not flag call-result receivers, non-test ternaries/imports, dynamic keys or masked forms", () => {
    expect(hasFocusedOrSkippedTest("const o = makeTest().only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const o = wrap(test).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const o = (makeTest()).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const o = (wrap(test)).only;")).toBe(false);
    expect(
      hasFocusedOrSkippedTest("const t = cond ? cfg : other; const o = t.only;"),
    ).toBe(false);
    expect(hasFocusedOrSkippedTest("const t = cond ?? other; const o = t.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const o = cond?.test.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const t = (cfg); const o = t.only;")).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const { only } = bt?.["expect"];'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const bt = await import("./local"); const o = bt.test.only;'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const bt = await import("./local"); const o = bt["test"].only;'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const x = bt?.expect.only;'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const x = bt?.["expect"];'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const x = bt?.["expect"].only;'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = bt[key].only; o("x", () => {});',
      ),
    ).toBe(false);
    expect(hasFocusedOrSkippedTest("const o = (cfg).only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const { only } = (cfg);")).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const s = "const o = (test).only; o(\\"x\\", () => {});";'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('// const o = (test).only;\ntest("x", () => {});'),
    ).toBe(false);
  });
});

describe("lint CLI focused/skipped gate paren/alias/dynamic-import/optional-bracket forms (#774/#764)", () => {
  const header = 'import { test } from "bun:test";\n';

  const cases: Array<[string, string]> = [
    [
      "parenthesized receiver",
      header + 'const o = (test).only;\no("focused", () => {});\n',
    ],
    [
      "parenthesized destructure",
      header + 'const { only } = (test);\nonly("focused", () => {});\n',
    ],
    [
      "parenthesized alias",
      header + 'const t = (test);\nconst o = t.only;\no("focused", () => {});\n',
    ],
    [
      "conditional alias",
      header + 'const t = cond ? other : test;\nconst o = t.only;\no("focused", () => {});\n',
    ],
    [
      "dynamic import dot member",
      'const bt = await import("bun:test");\nconst o = bt.test.only;\no("focused", () => {});\n',
    ],
    [
      "dynamic import bracket member",
      'const bt = await import("bun:test");\nconst o = bt["test"].only;\no("focused", () => {});\n',
    ],
    [
      "optional bracket namespace alias",
      'import * as bt from "bun:test";\nconst t = bt?.["test"];\nconst o = t.only;\no("focused", () => {});\n',
    ],
    [
      "optional bracket namespace destructure",
      'import * as bt from "bun:test";\nconst { only } = bt?.["test"];\nonly("focused", () => {});\n',
    ],
    [
      "parenthesized namespace receiver",
      'import * as bt from "bun:test";\nconst o = (bt.test).only;\no("focused", () => {});\n',
    ],
  ];

  for (const [label, src] of cases) {
    test(`exits 1 for ${label}`, () => {
      const rel = "tests/p3-focus-cli.test.ts";
      const run = runLintFixture({ [rel]: src });
      expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(1);
      expect(run.stderr).toContain(rel);
      expect(run.stderr).toContain("focused/skipped test");
    });
  }
});

describe("lint hasEmptyCatch promise handler spellings (#775)", () => {
  test("flags whitespace, comments, optional calls, parenthesized and computed-key handlers", () => {
    expect(hasEmptyCatch("p. catch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.\ncatch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p./*x*/catch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.catch((() => {}));")).toBe(true);
    expect(hasEmptyCatch("p.catch((function () {}));")).toBe(true);
    expect(hasEmptyCatch("const noop = () => {}; p.catch((noop));")).toBe(true);
    expect(hasEmptyCatch("p.then(ok, (() => {}));")).toBe(true);
    expect(hasEmptyCatch("p.catch?.(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.then?.(ok, () => {});")).toBe(true);
    expect(hasEmptyCatch('p?.["catch"]?.(() => {});')).toBe(true);
    expect(hasEmptyCatch('p["cat" + "ch"](() => {});')).toBe(true);
    expect(hasEmptyCatch('p["th" + "en"](ok, () => {});')).toBe(true);
    expect(hasEmptyCatch("p . then(() => 1, () => {});")).toBe(true);
    expect(hasEmptyCatch("p . catch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => {});")).toBe(true);
  });

  test("leaves effectful, unknown and deliberate-return handlers unflagged", () => {
    expect(hasEmptyCatch("p.catch((e) => recover(e));")).toBe(false);
    expect(hasEmptyCatch("p.catch?.(() => recover());")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => recover());")).toBe(false);
    expect(hasEmptyCatch("p.catch?.(recover);")).toBe(false);
    expect(hasEmptyCatch("p.then(ok, onError);")).toBe(false);
    expect(hasEmptyCatch("p.then(() => true);")).toBe(false);
    expect(hasEmptyCatch('p["cat" + "ch"](() => recover());')).toBe(false);
    expect(hasEmptyCatch("p.then(ok, (e) => { record(e); });")).toBe(false);
    expect(hasEmptyCatch("p.catch((() => { return fallback; }));")).toBe(false);
  });
});

describe("lint CLI promise handler empty-catch gate (#775)", () => {
  test("exits 1 for bypass spellings in src/c.ts", () => {
    const src = [
      "export function f(p: Promise<unknown>): void {",
      "  p. catch(() => {});",
      "  p.",
      "  catch(() => {});",
      "  p./*x*/catch(() => {});",
      "  p.catch((() => {}));",
      "  p.then(ok, (() => {}));",
      "  p.catch?.(() => {});",
      "  p.then?.(ok, () => {});",
      '  p["cat" + "ch"](() => {});',
      '  p["th" + "en"](ok, () => {});',
      "  p . then(() => 1, () => {});",
      "}",
      "",
    ].join("\n");
    const run = runLintFixture({ "src/c.ts": src });
    expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(1);
    expect(run.stderr).toContain("src/c.ts");
    expect(run.stderr).toContain("empty catch");
  });
});

describe("build preserves string literals when normalizing builtin specifiers (#776)", () => {
  test("built bundle keeps embedded require/import specifier text verbatim", () => {
    const temp = mkdtempSync(join(tmpdir(), "teamwork-build-literal-"));
    try {
      cpSync(join(repoRoot, "scripts"), join(temp, "scripts"), { recursive: true });
      cpSync(join(repoRoot, "src"), join(temp, "src"), { recursive: true });
      copyFileSync(join(repoRoot, "tsconfig.build.json"), join(temp, "tsconfig.build.json"));
      copyFileSync(join(repoRoot, "package.json"), join(temp, "package.json"));
      symlinkSync(join(repoRoot, "node_modules"), join(temp, "node_modules"), "dir");

      const cliPath = join(temp, "src", "cli", "index.ts");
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

      const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
        cwd: temp,
        encoding: "utf8",
        timeout: 180_000,
      });
      expect(
        build.status,
        `build failed: stdout=${build.stdout} stderr=${build.stderr}`,
      ).toBe(0);
      expect(build.stdout, `build stderr: ${build.stderr}`).toBe("");

      const bundle = readFileSync(join(temp, "dist", "cli", "index.js"), "utf8");
      expect(bundle).toContain('from "node:');

      const version = spawnSync("bun", ["dist/cli/index.js", "--version"], {
        cwd: temp,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(
        version.status,
        `--version failed: stdout=${version.stdout} stderr=${version.stderr}`,
      ).toBe(0);
      expect(version.stdout).toContain(literal);
      expect(version.stdout).not.toContain("node:fs");
      expect(version.stdout).not.toContain("node:os");
      expect(version.stdout).not.toContain("node:path");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 180_000);
});

describe("build normalizeBuiltinSpecifierText scanner (#776)", () => {
  test("does not rewrite regex literals after control-flow condition parens", () => {
    expect(normalizeBuiltinSpecifierText('if (x) /require("fs")/.test(y);')).toBe(
      'if (x) /require("fs")/.test(y);',
    );
    expect(normalizeBuiltinSpecifierText('while (x) /import("path")/.test(y);')).toBe(
      'while (x) /import("path")/.test(y);',
    );
    expect(normalizeBuiltinSpecifierText('for (;;) /from "os"/.test(y);')).toBe(
      'for (;;) /from "os"/.test(y);',
    );
    expect(normalizeBuiltinSpecifierText('if ((x)) /require("fs")/.test(y);')).toBe(
      'if ((x)) /require("fs")/.test(y);',
    );
    expect(normalizeBuiltinSpecifierText('with (x) /require("fs")/.test(y);')).toBe(
      'with (x) /require("fs")/.test(y);',
    );
    expect(
      normalizeBuiltinSpecifierText('for await (const x of y) /require("fs")/.test(y);'),
    ).toBe('for await (const x of y) /require("fs")/.test(y);');
    expect(normalizeBuiltinSpecifierText('export default /require("fs")/.test(y);')).toBe(
      'export default /require("fs")/.test(y);',
    );
    expect(normalizeBuiltinSpecifierText('const x = obj.default / 2;')).toBe(
      'const x = obj.default / 2;',
    );
  });

  test("normalizes only actual module specifier literals", () => {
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
  });

  test("skips regex literals while still normalizing later real specifiers", () => {
    expect(
      normalizeBuiltinSpecifierText('const r = /from "fs"|require\\("os"\\)/; const f = require("path");'),
    ).toBe(
      'const r = /from "fs"|require\\("os"\\)/; const f = require("node:path");',
    );
  });
});

const EXPECTED_PACKED_PATHS = [
  "AGENTS.md",
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "agents/coordinator.md",
  "agents/monitor.md",
  "agents/narrator.md",
  "agents/verifier.md",
  "agents/worker.md",
  "dist/cli/index.d.ts",
  "dist/cli/index.js",
  "dist/core/index.d.ts",
  "dist/core/index.js",
  "dist/plugin/index.d.ts",
  "dist/plugin/index.js",
  "docs/GROUND_TRUTH.md",
  "package.json",
  "src/cli/index.ts",
  "src/core/index.ts",
  "src/plugin/index.ts",
];

const RUNTIME_DEP_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
] as const;

function isEmptyRuntimeDepField(value: unknown): boolean {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0;
  return false;
}

function extractPackagingGuardScript(ciYml: string): string {
  const marker = "node -e '";
  const markerAt = ciYml.indexOf(marker);
  if (markerAt === -1) {
    throw new Error("could not locate node -e ' packaging guard in .github/workflows/ci.yml");
  }
  const lineStart = ciYml.lastIndexOf("\n", markerAt) + 1;
  const indentPrefix = ciYml.slice(lineStart, markerAt);
  const rawLines = ciYml.slice(markerAt + marker.length).split("\n");
  const bodyLines: string[] = [];
  let closed = false;
  for (const rawLine of rawLines) {
    if (rawLine.trim() === "'") {
      closed = true;
      break;
    }
    bodyLines.push(
      rawLine.startsWith(indentPrefix) ? rawLine.slice(indentPrefix.length) : rawLine,
    );
  }
  if (!closed) {
    throw new Error("could not locate closing single quote for CI packaging guard");
  }
  const script = bodyLines.join("\n");
  if (!script.includes("pack.json") || !script.includes("package.json")) {
    throw new Error("extracted CI packaging guard script is missing expected file reads");
  }
  return script;
}

function runPackagingGuardFixture(
  script: string,
  packageJson: Record<string, unknown>,
): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-pack-guard-"));
  try {
    writeFileSync(
      join(root, "pack.json"),
      JSON.stringify([{ files: EXPECTED_PACKED_PATHS.map((path) => ({ path })) }]),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify(packageJson, null, 2) + "\n");
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: root },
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

function clonePackageJson(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function updateDevDependencies(
  pkg: Record<string, unknown>,
  update: (deps: Record<string, string>) => void,
): void {
  const current = pkg["devDependencies"];
  const deps: Record<string, string> =
    typeof current === "object" && current !== null && !Array.isArray(current)
      ? { ...(current as Record<string, string>) }
      : {};
  update(deps);
  pkg["devDependencies"] = deps;
}

describe("zero-runtime-deps packaging gates (#779)", () => {
  const ciYml = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  const guardScript = extractPackagingGuardScript(ciYml);
  const basePackage = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as Record<string, unknown>;

  test("current package.json keeps runtime dependency fields empty/absent and exact devDependency pins", () => {
    expect(EXPECTED_PACKED_PATHS).toHaveLength(21);
    for (const field of RUNTIME_DEP_FIELDS) {
      const value = basePackage[field];
      expect(
        isEmptyRuntimeDepField(value),
        `${field} must be empty or absent, got ${JSON.stringify(value)}`,
      ).toBe(true);
    }
    expect(basePackage["devDependencies"]).toEqual({
      "@types/bun": "1.4.4",
      "typescript": "7.1.2",
    });
  });

  test("CI packaging guard accepts the clean package fixture", () => {
    const run = runPackagingGuardFixture(guardScript, clonePackageJson(basePackage));
    expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(0);
  });

  test("CI packaging guard accepts empty runtime dependency containers", () => {
    const pkg = clonePackageJson(basePackage);
    pkg["dependencies"] = {};
    pkg["optionalDependencies"] = {};
    pkg["peerDependencies"] = {};
    pkg["bundledDependencies"] = [];
    pkg["bundleDependencies"] = [];
    const run = runPackagingGuardFixture(guardScript, pkg);
    expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(0);
  });

  const mutations: Array<[string, (pkg: Record<string, unknown>) => void]> = [
    [
      "optionalDependencies",
      (pkg) => {
        pkg["optionalDependencies"] = { "left-pad": "1.3.0" };
      },
    ],
    [
      "peerDependencies",
      (pkg) => {
        pkg["peerDependencies"] = { "left-pad": "1.3.0" };
      },
    ],
    [
      "bundledDependencies",
      (pkg) => {
        pkg["bundledDependencies"] = ["left-pad"];
      },
    ],
    [
      "bundleDependencies",
      (pkg) => {
        pkg["bundleDependencies"] = ["left-pad"];
      },
    ],
    [
      "extra devDependency",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          deps["left-pad"] = "1.3.0";
        });
      },
    ],
    [
      "wrong devDependency version",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          deps["typescript"] = "7.1.1";
        });
      },
    ],
    [
      "missing devDependency",
      (pkg) => {
        updateDevDependencies(pkg, (deps) => {
          delete deps["typescript"];
        });
      },
    ],
    [
      "non-empty dependencies",
      (pkg) => {
        pkg["dependencies"] = { "left-pad": "1.3.0" };
      },
    ],
  ];

  for (const [label, mutate] of mutations) {
    test(`CI packaging guard rejects ${label}`, () => {
      const pkg = clonePackageJson(basePackage);
      mutate(pkg);
      const run = runPackagingGuardFixture(guardScript, pkg);
      expect(
        run.status,
        `expected CI packaging guard to reject ${label}; stdout=${run.stdout} stderr=${run.stderr}`,
      ).not.toBe(0);
      expect(run.status).not.toBeNull();
    });
  }
});
