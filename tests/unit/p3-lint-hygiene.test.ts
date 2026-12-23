import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasExplicitAnyOrTsIgnore,
  hasFocusedOrSkippedTest,
} from "../../scripts/lint.mjs";

const REPO_ROOT = join(import.meta.dir, "..", "..");

type CodeownersRule = { pattern: string; owners: string[]; line: number };

function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").replace(/#.*$/, "").trim();
    if (line === "") continue;
    const parts = line.split(/\s+/);
    const pattern = parts[0] ?? "";
    if (pattern === "") continue;
    rules.push({ pattern, owners: parts.slice(1), line: i + 1 });
  }
  return rules;
}

function globBodyToRegExpSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      out += ".*";
      if (pattern[i + 1] === "*") i += 1;
    } else if (ch === "?") {
      out += ".";
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

function codeownersPatternMatches(pattern: string, file: string): boolean {
  let normalized = pattern;
  const directoryPattern = normalized.endsWith("/");
  if (directoryPattern) normalized = normalized.slice(0, -1);
  const anchored = normalized.startsWith("/");
  if (anchored) normalized = normalized.slice(1);
  const body = globBodyToRegExpSource(normalized);
  const prefix = anchored ? "^" : "(?:^|.*/)";
  if (directoryPattern) {
    return new RegExp(prefix + body + "/").test(file);
  }
  return new RegExp(prefix + body + "$").test(file);
}

type SpawnAnalysis = {
  callLines: Set<number>;
  extents: Array<{ start: number; end: number }>;
};

type ScanMode = "code" | "line-comment" | "block-comment" | "single" | "double" | "template";

function findCallEndLine(source: string, openParenOffset: number, startLine: number): number {
  let depth = 0;
  let line = startLine;
  let mode: ScanMode = "code";
  let i = openParenOffset;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (mode === "line-comment") {
      if (ch === "\n") {
        mode = "code";
        line += 1;
      }
      i += 1;
      continue;
    }
    if (mode === "block-comment") {
      if (ch === "*" && next === "/") {
        mode = "code";
        i += 2;
        continue;
      }
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }
    if (mode === "single" || mode === "double") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if ((mode === "single" && ch === "'") || (mode === "double" && ch === '"')) {
        mode = "code";
        i += 1;
        continue;
      }
      if (ch === "\n") {
        mode = "code";
        line += 1;
      }
      i += 1;
      continue;
    }
    if (mode === "template") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        mode = "code";
        i += 1;
        continue;
      }
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      mode = "line-comment";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      mode = "block-comment";
      i += 2;
      continue;
    }
    if (ch === "'") {
      mode = "single";
      i += 1;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      i += 1;
      continue;
    }
    if (ch === "`") {
      mode = "template";
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return line;
    } else if (ch === "\n") {
      line += 1;
    }
    i += 1;
  }
  return line;
}

function scanSpawnCalls(source: string): SpawnAnalysis {
  const lines = source.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const callLines = new Set<number>();
  const extents: Array<{ start: number; end: number }> = [];
  const callPattern = /\b(?:spawnSync|spawn)\s*\(/g;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    const trimmed = line.trim();
    if (
      trimmed === "" ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*") ||
      trimmed.startsWith("import ")
    ) {
      continue;
    }
    callPattern.lastIndex = 0;
    let match = callPattern.exec(line);
    while (match !== null) {
      const lineNumber = lineIndex + 1;
      callLines.add(lineNumber);
      const openIndex = match.index + match[0].lastIndexOf("(");
      const openOffset = (lineStarts[lineIndex] ?? 0) + openIndex;
      const endLine = findCallEndLine(source, openOffset, lineNumber);
      extents.push({ start: lineNumber, end: endLine });
      match = callPattern.exec(line);
    }
  }
  return { callLines, extents };
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (ch === "\\" && inDouble) {
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function unquoteToml(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function inlineTableAllowsToken(value: string, token: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  for (const entry of trimmed.slice(1, -1).split(",")) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    const key = unquoteToml(entry.slice(0, eq));
    const val = unquoteToml(entry.slice(eq + 1));
    if (key === token && val === token) return true;
  }
  return false;
}

function isShellTypoType(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "sh" ||
    lower === "bash" ||
    lower === "shell" ||
    lower === "shellscript" ||
    lower === "zsh" ||
    lower === "ksh" ||
    lower === "dash"
  );
}

function typosConfigAllowsToken(text: string, token: string): boolean {
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line === "") continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = unquoteToml(line.slice(0, eq));
    const rawValue = line.slice(eq + 1).trim();
    if (section === "default.extend-words") {
      if (key === token && unquoteToml(rawValue) === token) return true;
      continue;
    }
    const typeExtend = /^type\.([A-Za-z0-9_-]+)\.extend-words$/.exec(section);
    if (typeExtend !== null) {
      if (isShellTypoType(typeExtend[1] ?? "") && key === token && unquoteToml(rawValue) === token) {
        return true;
      }
      continue;
    }
    const typeSection = /^type\.([A-Za-z0-9_-]+)$/.exec(section);
    if (typeSection !== null && key === "extend-words") {
      if (isShellTypoType(typeSection[1] ?? "") && inlineTableAllowsToken(rawValue, token)) {
        return true;
      }
    }
  }
  return false;
}

function extractNoLocalPathsPattern(lefthook: string): string {
  const lines = lefthook.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "- name: no-local-paths");
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s*- name:/.test(line)) {
      end = i;
      break;
    }
    if (line !== "" && !/^\s/.test(line)) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start, end).join("\n");
  const match = /^\s*PATTERN='([^']*)'\s*(?:#.*)?$/m.exec(block);
  return match?.[1] ?? "";
}

describe("P3 lint-hygiene red tests (#507-#514)", () => {
  test("#507 lint focused/skipped scan flags whitespace/newline/comment after dot", () => {
    expect(hasFocusedOrSkippedTest('test. skip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.\nskip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test./*c*/skip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test .skip("x", () => {});')).toBe(true);
  });

  test("#508 lint explicit-any scan flags readonly/keyof any type positions", () => {
    expect(hasExplicitAnyOrTsIgnore("let x: readonly any[] = [];")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type K = keyof any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type C = Promise<readonly any[]>;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const f = (...args: readonly any[]) => args;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const x: any = 1;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore('const s = "readonly any";')).toBe(false);
  });

  test("#509 lint suppression scan flags @ts-expect-error comment directives only", () => {
    expect(hasExplicitAnyOrTsIgnore('// @ts-expect-error\nexport const y: number = "s";')).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("/* @ts-expect-error */\nexport const y = 1;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const y = 1; // @ts-expect-error reason")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore('const s = "@ts-expect-error";')).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("// @ts-ignore\nfoo();")).toBe(true);
  });

  test("#510 CODEOWNERS owns live scripts/src files and drops stale deleted paths", () => {
    const codeowners = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8");
    const rules = parseCodeowners(codeowners);
    const trackedResult = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(trackedResult.status, String(trackedResult.stderr ?? "")).toBe(0);
    const tracked = (trackedResult.stdout ?? "").split("\0").filter((file) => file !== "");
    expect(tracked.length).toBeGreaterThan(0);
    const liveFiles = tracked.filter((file) => file.startsWith("scripts/") || file.startsWith("src/"));
    expect(liveFiles.length).toBeGreaterThan(0);

    const unowned: string[] = [];
    for (const file of liveFiles) {
      let finalOwners: string[] = [];
      for (const rule of rules) {
        if (codeownersPatternMatches(rule.pattern, file)) finalOwners = rule.owners;
      }
      if (finalOwners.length === 0 || !finalOwners.includes("@BillyOutlast")) {
        unowned.push(`${file} -> ${finalOwners.length > 0 ? finalOwners.join(" ") : "unowned"}`);
      }
    }
    expect(
      unowned,
      "every tracked scripts/ and src/ file must resolve to @BillyOutlast in CODEOWNERS",
    ).toEqual([]);

    const staleRules = rules.filter(
      (rule) => !tracked.some((file) => codeownersPatternMatches(rule.pattern, file)),
    );
    expect(
      staleRules.map((rule) => `${rule.line}: ${rule.pattern}`),
      "CODEOWNERS rules must not protect nonexistent deleted paths",
    ).toEqual([]);
  });

  test("#511 README host-drift descriptions cite workflow pin, not latest CLI", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "host-drift.yml"),
      "utf8",
    );
    const pinMatch = /^\s*open_code_version\s*=\s*"([^"]+)"/m.exec(workflow);
    const pin = pinMatch?.[1] ?? "";
    expect(pin, "host-drift workflow must declare open_code_version").toMatch(/^\d+\.\d+\.\d+$/);

    const lines = readFileSync(join(REPO_ROOT, "README.md"), "utf8").split(/\r?\n/);
    const chunks: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!/host-drift/i.test(line)) continue;
      if (line.trimStart().startsWith("|")) {
        chunks.push(line);
        continue;
      }
      let start = i;
      while (
        start > 0 &&
        (lines[start - 1] ?? "").trim() !== "" &&
        !(lines[start - 1] ?? "").startsWith("#")
      ) {
        start -= 1;
      }
      let end = i;
      while (
        end + 1 < lines.length &&
        (lines[end + 1] ?? "").trim() !== "" &&
        !(lines[end + 1] ?? "").startsWith("#")
      ) {
        end += 1;
      }
      const chunk = lines.slice(start, end + 1).join("\n");
      if (!chunks.includes(chunk)) chunks.push(chunk);
      i = end;
    }
    expect(chunks.length, "README must describe the host-drift workflow").toBeGreaterThan(0);

    const escapedPin = pin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const versionPattern = new RegExp("v" + escapedPin + "(?!\\d)");
    const offenders: string[] = [];
    for (const chunk of chunks) {
      const flat = chunk.replace(/\s+/g, " ").trim();
      if (!versionPattern.test(chunk)) offenders.push(`missing v${pin}: ${flat}`);
      for (const latestMatch of chunk.matchAll(/latest\s+(?:OpenCode\s+)?CLI/gi)) {
        const index = latestMatch.index ?? 0;
        const before = chunk.slice(Math.max(0, index - 24), index);
        if (!/\b(?:not|never|rather than|instead of)\s+(?:the\s+)?$/i.test(before)) {
          offenders.push(`claims latest CLI: ${flat}`);
          break;
        }
      }
    }
    expect(
      offenders,
      "README host-drift descriptions must match the workflow's pinned CLI version",
    ).toEqual([]);
  });

  test("#512 SECURITY.md subprocess inventory cites real spawn lines and covers all sites", () => {
    const secLines = readFileSync(join(REPO_ROOT, "SECURITY.md"), "utf8").split(/\r?\n/);
    const bulletStart = secLines.findIndex((line) => /no shell interpolation/i.test(line));
    expect(bulletStart, "SECURITY.md must keep the No shell interpolation bullet").toBeGreaterThanOrEqual(0);
    let bulletEnd = bulletStart + 1;
    while (bulletEnd < secLines.length) {
      const line = secLines[bulletEnd] ?? "";
      if (line.trim() === "" || line.startsWith("#") || /^[-*]\s/.test(line)) break;
      bulletEnd += 1;
    }
    const bullet = secLines.slice(bulletStart, bulletEnd).join("\n");
    const plain = bullet.replace(/`/g, "").replace(/\s+/g, " ").trim();

    expect(plain).toMatch(/no shell/i);
    expect(plain).toMatch(/argv[- ]array/i);
    expect(plain).toMatch(/\bexecFileSync\b/i);
    expect(plain).toMatch(
      /\b(?:no|never)\b[^.]*\bexecFileSync\b|\bexecFileSync\b[^.]*\b(?:not|never)\b/i,
    );

    const refs: Array<{ path: string; start: number; end: number; raw: string }> = [];
    const refPattern =
      /(src\/[A-Za-z0-9_./-]+):(\d+(?:-\d+)?(?:\s*(?:,\s*(?:and\s+)?|\/\s*|and\s+)(?::\s*)?\d+(?:-\d+)?)*)/g;
    let refMatch = refPattern.exec(plain);
    while (refMatch !== null) {
      const path = refMatch[1] ?? "";
      const spec = refMatch[2] ?? "";
      const tokenPattern = /(\d+)(?:-(\d+))?/g;
      let tokenMatch = tokenPattern.exec(spec);
      while (tokenMatch !== null) {
        const start = Number(tokenMatch[1]);
        const end = tokenMatch[2] !== undefined ? Number(tokenMatch[2]) : start;
        refs.push({ path, start, end, raw: `${path}:${tokenMatch[0]}` });
        tokenMatch = tokenPattern.exec(spec);
      }
      refMatch = refPattern.exec(plain);
    }
    expect(refs.length, "SECURITY.md inventory must cite source line references").toBeGreaterThan(0);

    const analysisCache = new Map<string, SpawnAnalysis>();
    const getAnalysis = (relPath: string): SpawnAnalysis | null => {
      const cached = analysisCache.get(relPath);
      if (cached !== undefined) return cached;
      const abs = join(REPO_ROOT, relPath);
      if (!existsSync(abs)) return null;
      const analysis = scanSpawnCalls(readFileSync(abs, "utf8"));
      analysisCache.set(relPath, analysis);
      return analysis;
    };

    const invalidRefs: string[] = [];
    for (const ref of refs) {
      if (ref.start < 1 || ref.end < ref.start) {
        invalidRefs.push(`${ref.raw}: invalid line range`);
        continue;
      }
      const analysis = getAnalysis(ref.path);
      if (analysis === null) {
        invalidRefs.push(`${ref.raw}: source file does not exist`);
        continue;
      }
      let hasCallLine = false;
      let allInExtent = true;
      for (let line = ref.start; line <= ref.end; line += 1) {
        if (analysis.callLines.has(line)) hasCallLine = true;
        if (!analysis.extents.some((extent) => line >= extent.start && line <= extent.end)) {
          allInExtent = false;
        }
      }
      if (!hasCallLine || !allInExtent) {
        invalidRefs.push(`${ref.raw}: does not cite spawn/spawnSync execution lines`);
      }
    }
    expect(
      invalidRefs,
      "every SECURITY.md source reference must point at actual spawn/spawnSync call lines",
    ).toEqual([]);

    const uncovered: string[] = [];
    for (const relPath of ["src/core/index.ts", "src/cli/index.ts"]) {
      const analysis = getAnalysis(relPath);
      expect(analysis, `${relPath} must exist`).not.toBeNull();
      if (analysis === null) continue;
      expect(analysis.callLines.size, `${relPath} must have spawn/spawnSync calls`).toBeGreaterThan(0);
      for (const callLine of analysis.callLines) {
        const covered = refs.some(
          (ref) => ref.path === relPath && callLine >= ref.start && callLine <= ref.end,
        );
        if (!covered) uncovered.push(`${relPath}:${callLine}`);
      }
    }
    expect(
      uncovered,
      "SECURITY.md subprocess inventory must cover every spawn/spawnSync call line",
    ).toEqual([]);
  });

  test("#513 typos config allows guard regex token, hook keeps it, hygiene runs typos", () => {
    // Concatenated so this file itself does not carry the guarded token raw.
    const guardToken = "b" + "a";
    const typosToml = readFileSync(join(REPO_ROOT, "typos.toml"), "utf8");
    expect(
      typosConfigAllowsToken(typosToml, guardToken),
      "typos.toml must allow the intentional shell-regex token (default or shell scoped)",
    ).toBe(true);

    const hook = readFileSync(
      join(REPO_ROOT, ".claude", "hooks", "pre-bash-guard.sh"),
      "utf8",
    );
    const pipeShellRegex = "(" + "b" + "a|z|d" + "a)?sh";
    expect(hook, "pre-bash-guard.sh must keep the pipe-to-shell regex").toContain(pipeShellRegex);

    const hygiene = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "hygiene.yml"),
      "utf8",
    );
    expect(
      /^\s*check_typos:\s*true\s*(?:#.*)?$/m.test(hygiene),
      "hygiene.yml must enable check_typos: true",
    ).toBe(true);
  });

  test("#514 lefthook no-local-paths pattern catches bare home paths (staged git grep)", () => {
    const lefthook = readFileSync(join(REPO_ROOT, "lefthook.yml"), "utf8");
    const pattern = extractNoLocalPathsPattern(lefthook);
    expect(pattern, "lefthook no-local-paths job must define PATTERN='...'").not.toBe("");

    // Raw home paths are assembled at runtime so this test file never carries
    // a literal machine-local path for the hook or lint backstop to flag.
    const homeRoot = "/ho" + "me/";
    const usersRoot = "/Us" + "ers/";
    const alice = "alice";
    const specimens: Array<{ text: string; matches: boolean }> = [
      { text: homeRoot + alice, matches: true },
      { text: homeRoot + alice + "/foo", matches: true },
      { text: usersRoot + alice, matches: true },
      { text: "HOME=" + homeRoot + alice, matches: true },
      { text: "file://" + homeRoot + alice, matches: true },
      { text: homeRoot + ".alice/foo", matches: true },
      { text: homeRoot + ".config/oc", matches: true },
      { text: usersRoot + ".alice/foo", matches: true },
      { text: homeRoot + "x/.config/opencode/opencode.json", matches: false },
      { text: homeRoot + "<user>/x", matches: false },
      { text: usersRoot + "...", matches: false },
      { text: homeRoot, matches: false },
      { text: "clean document with no local paths", matches: false },
    ];

    const dir = mkdtempSync(join(tmpdir(), "teamwork-lefthook-"));
    try {
      const git = (args: string[]) =>
        spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(git(["init", "-q"]).status).toBe(0);
      const fileNames = specimens.map((_, index) => `specimen-${index}.txt`);
      for (let i = 0; i < specimens.length; i += 1) {
        writeFileSync(join(dir, fileNames[i] ?? `specimen-${i}.txt`), `${specimens[i]?.text ?? ""}\n`);
      }
      const add = git(["add", "--", ...fileNames]);
      expect(add.status, String(add.stderr ?? "")).toBe(0);
      for (let i = 0; i < specimens.length; i += 1) {
        const specimen = specimens[i];
        if (specimen === undefined) continue;
        const result = git([
          "grep",
          "--cached",
          "-nIE",
          pattern,
          "--",
          fileNames[i] ?? `specimen-${i}.txt`,
        ]);
        expect(
          result.status === 0 || result.status === 1,
          `git grep failed: ${String(result.stderr ?? "")}`,
        ).toBe(true);
        expect(
          result.status === 0,
          `specimen ${i} match expectation ${String(specimen.matches)} (status=${String(result.status)}, output=${String(result.stdout ?? "")})`,
        ).toBe(specimen.matches);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
