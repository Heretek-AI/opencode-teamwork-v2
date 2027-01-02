import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasEmptyCatch, maskNonCode } from "../../scripts/lint.mjs";

// Pins for Remediation Epic #1324 squad p3-lint-build (#1303-#1306).
// Violating snippets live inside string literals (masked by lint.mjs).
const REPO_ROOT = join(import.meta.dir, "..", "..");

describe("#1305 lint pure-swallow try/catch shapes", () => {
  test("flags pure unary, array, object, comma and dead-declaration catches", () => {
    const flagged = [
      "try{}catch{ !0; }",
      "try{}catch{ -0; }",
      "try{}catch{ ~0; }",
      "try{}catch{ +0; }",
      "try{}catch{ []; }",
      "try{}catch{ [1, 2]; }",
      "try{}catch{ ({}); }",
      "try{}catch{ ({a: 1}); }",
      "try{}catch{ (0,1); }",
      "try{}catch{ 0,1; }",
      "try{}catch{ (0,!1); }",
      "try{}catch{ const x=1; }",
      "try{}catch{ let x=1; }",
      'try{}catch{ const x="hi"; }',
      "try{}catch{ const x=[1,2]; }",
      "try{}catch{ const x={a:1}; }",
      "try{}catch{ const x=1,y=2; }",
      "try{}catch{ void !0; }",
      "try{}catch{ void []; }",
    ];
    for (const snippet of flagged) {
      expect(hasEmptyCatch(snippet), snippet).toBe(true);
    }
  });

  test("flags the same pure shapes in promise handlers", () => {
    expect(hasEmptyCatch("p.catch(()=>(0,1))")).toBe(true);
    expect(hasEmptyCatch("p.catch(()=>{ const x=1; })")).toBe(true);
    expect(hasEmptyCatch("p.catch(()=>!0)")).toBe(true);
    expect(hasEmptyCatch("p.catch(()=>[])")).toBe(true);
  });

  test("controls stay unflagged: effectful, deliberate return, unknown handlers", () => {
    const passing = [
      // CR: `var` is function-scoped — its catch initializer can update a
      // value read after the catch, so it is never judged dead.
      "try{}catch{ var x=0; }",
      "try{}catch{ foo(); }",
      "try{}catch{ x++; }",
      "try{}catch{ return; }",
      "try{}catch{ const x=foo(); }",
      "try{}catch{ const x=1,y=foo(); }",
      "try{}catch{ (0,foo()); }",
      "try{}catch{ [foo()]; }",
      "try{}catch{ !foo(); }",
      "try{}catch{ recover(); }",
      "try{}catch{ obj.noop(); }",
      "p.catch(handler)",
      "p.catch(()=>foo())",
      "try{}catch{ x = 1; }",
      "try{}catch{ delete x.y; }",
    ];
    for (const snippet of passing) {
      expect(hasEmptyCatch(snippet), snippet).toBe(false);
    }
  });
});

describe("#1303 build normalizes dist/core/index.js", () => {
  test("build.mjs source normalizes the core artifact after tsc and before bundles", () => {
    const buildMjs = readFileSync(join(REPO_ROOT, "scripts", "build.mjs"), "utf8");
    const coreCall = 'normalizeBuiltinSpecifiers(join(DIST_DIR, "core", "index.js"))';
    expect(buildMjs).toContain(coreCall);
    const tscAt = buildMjs.indexOf('runStep("tsc"');
    const coreAt = buildMjs.indexOf(coreCall);
    const bundleAt = buildMjs.indexOf('runStep("bun build (plugin)"');
    expect(tscAt).toBeGreaterThan(-1);
    expect(coreAt).toBeGreaterThan(tscAt);
    expect(bundleAt).toBeGreaterThan(-1);
    expect(coreAt).toBeLessThan(bundleAt);
  });

  test("bare builtin in src/core ships node:-prefixed in dist/core, string literal preserved", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "teamwork-p3-core-"));
    try {
      cpSync(join(REPO_ROOT, "scripts"), join(tempRoot, "scripts"), { recursive: true });
      cpSync(join(REPO_ROOT, "src"), join(tempRoot, "src"), { recursive: true });
      copyFileSync(join(REPO_ROOT, "tsconfig.build.json"), join(tempRoot, "tsconfig.build.json"));
      copyFileSync(join(REPO_ROOT, "package.json"), join(tempRoot, "package.json"));
      symlinkSync(join(REPO_ROOT, "node_modules"), join(tempRoot, "node_modules"), "dir");
      const corePath = join(tempRoot, "src", "core", "index.ts");
      const original = readFileSync(corePath, "utf8");
      writeFileSync(
        corePath,
        original +
          '\nimport { readFileSync as teamworkP3ProbeRead } from "fs";\n' +
          "export const teamworkP3ProbeLiteral = 'from \"fs\" require(\"os\")';\n" +
          "export const teamworkP3ProbeReadRef = teamworkP3ProbeRead;\n",
      );
      const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
        cwd: tempRoot,
        encoding: "utf8",
        timeout: 180_000,
      });
      expect(build.status, `build failed: stdout=${build.stdout} stderr=${build.stderr}`).toBe(0);
      const coreText = readFileSync(join(tempRoot, "dist", "core", "index.js"), "utf8");
      // Actual specifiers (masked positions read back from original text).
      const masked = maskNonCode(coreText);
      const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)"([ ]*)"/g;
      const specifiers: string[] = [];
      for (const match of masked.matchAll(pattern)) {
        const maskedContent = match[1] ?? "";
        const contentStart = (match.index ?? 0) + match[0].length - maskedContent.length - 1;
        specifiers.push(coreText.slice(contentStart, contentStart + maskedContent.length));
      }
      expect(specifiers, coreText.slice(0, 2000)).toContain("node:fs");
      expect(specifiers).not.toContain("fs");
      expect(specifiers.every((spec) => !spec.startsWith("node:") || spec.startsWith("node:"))).toBe(
        true,
      );
      // #666/#776: bytes inside a string literal are never rewritten.
      expect(coreText).toContain('from "fs" require("os")');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 180_000);
});

const EXPECTED_PACKED = [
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
  "agents/teamwork-auditor.md",
  "agents/teamwork-challenger.md",
  "agents/teamwork-critic.md",
  "agents/teamwork-dependency.md",
  "agents/teamwork-explorer.md",
  "agents/teamwork-implementer.md",
  "agents/teamwork-interviewer.md",
  "agents/teamwork-orchestrator.md",
  "agents/teamwork-reviewer.md",
  "agents/teamwork-spec-miner.md",
  "agents/teamwork-spec-reviewer.md",
  "agents/teamwork-test-writer.md",
  "agents/teamwork-victory-auditor.md",
  "agents/teamwork-worker.md",
  "agents/teamwork.md",
  "dist/cli/index.d.ts",
  "dist/cli/index.js",
  "dist/core/index.d.ts",
  "dist/core/index.js",
  "dist/plugin/index.d.ts",
  "dist/plugin/index.js",
  "dist/tui/index.js",
  "docs/GROUND_TRUTH.md",
  "package.json",
  "src/cli/index.ts",
  "src/core/index.ts",
  "src/plugin/index.ts",
  "src/plugin/mention-wake.ts",
  "src/plugin/shared.ts",
  "src/plugin/stall-check.ts",
  "src/plugin/teamwork-plan.ts",
  "src/plugin/teamwork-reports.ts",
  "src/plugin/ui-bridge.ts",
  "src/plugin/ui-contract.ts",
  "src/plugin/verifier-watch.ts",
];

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
  if (!closed) throw new Error("could not locate closing single quote for CI packaging guard");
  return bodyLines.join("\n");
}

function runGuardWithPreinstall(
  guardScript: string,
  basePackage: Record<string, unknown>,
  preinstall: string,
): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p3-guard-"));
  try {
    writeFileSync(
      join(root, "pack.json"),
      JSON.stringify([{ files: EXPECTED_PACKED.map((path) => ({ path })) }]),
    );
    const pkg = JSON.parse(JSON.stringify(basePackage)) as Record<string, unknown>;
    const scripts = pkg["scripts"] as Record<string, unknown>;
    pkg["scripts"] = { ...scripts, preinstall };
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    const result = spawnSync(process.execPath, ["-e", guardScript], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: root },
      timeout: 120_000,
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

describe("#1304 CI packaging guard functionally probes preinstall", () => {
  const ciYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const guardScript = extractPackagingGuardScript(ciYml);
  const basePackage = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
  ) as Record<string, unknown>;

  test("real preinstall passes; no-op-with-strings and always-fail preinstalls fail", () => {
    const realPreinstall = (basePackage["scripts"] as Record<string, unknown>)["preinstall"];
    expect(typeof realPreinstall).toBe("string");
    const clean = runGuardWithPreinstall(guardScript, basePackage, String(realPreinstall));
    expect(clean.status, `stdout=${clean.stdout} stderr=${clean.stderr}`).toBe(0);

    // Contains every substring the old guard required, but never checks a
    // bun version and always exits 0 (old-bun leg must catch it).
    const fakeNoop =
      'bun -e "console.log(\'requires bun >=1.4.4 process.exit(1) 1.4.4 bun\')"';
    expect(fakeNoop).toContain("bun");
    expect(fakeNoop).toContain("1.4.4");
    expect(fakeNoop).toContain("requires bun >=1.4.4");
    expect(fakeNoop).toContain("process.exit(1)");
    const noopRun = runGuardWithPreinstall(guardScript, basePackage, fakeNoop);
    expect(
      noopRun.status,
      `no-op preinstall must fail guard; stdout=${noopRun.stdout} stderr=${noopRun.stderr}`,
    ).not.toBe(0);

    // Always exits 1 (new-bun leg must catch it) despite containing strings.
    const fakeAlwaysFail =
      'bun -e "console.log(\'requires bun >=1.4.4 process.exit(1) 1.4.4 bun\'); process.exit(1)"';
    const failRun = runGuardWithPreinstall(guardScript, basePackage, fakeAlwaysFail);
    expect(
      failRun.status,
      `always-fail preinstall must fail guard; stdout=${failRun.stdout} stderr=${failRun.stderr}`,
    ).not.toBe(0);
  }, 180_000);
});

describe("#1306 CODEOWNERS covers .github/skills symlink", () => {
  test("line pin adjacent to .agents/skills and ls-files mode 120000", () => {
    const lines = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8").split("\n");
    const skillsLine = "/.github/skills @BillyOutlast";
    expect(lines).toContain(skillsLine);
    const at = lines.indexOf(skillsLine);
    expect(lines[at - 1]).toBe("/.agents/skills/ @BillyOutlast");
    const ls = spawnSync("git", ["ls-files", "-s", ".github/skills"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(ls.status, `git ls-files stderr=${ls.stderr}`).toBe(0);
    expect(ls.stdout.startsWith("120000 ")).toBe(true);
    expect(existsSync(join(REPO_ROOT, ".github", "skills"))).toBe(true);
  });
});
