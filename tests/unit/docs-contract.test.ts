import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import plugin from "../../src/plugin/index.ts";
import type { ToolDefinition } from "../../src/plugin/index.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

// ---------------------------------------------------------------------------
// Conservative strict-YAML frontmatter validator (no YAML dependency, no
// subprocess): enough YAML to validate agent frontmatter and reject illegal
// unquoted plain scalars containing ": " (e.g. worker's old description).
// ---------------------------------------------------------------------------

interface PermissionRule {
  action: string;
  resource: string;
  effect: string;
  line: number;
}

interface ParsedFrontmatter {
  scalars: Map<string, string>;
  topLevelKeys: string[];
  permissions: PermissionRule[];
  hasPermissions: boolean;
}

interface PermissionField {
  value: string;
  line: number;
}

function extractFrontmatterLines(
  raw: string,
  label: string,
): { lines: readonly string[]; startLine: number } {
  const lines = raw.split(/\r?\n/);
  if ((lines[0] ?? "") !== "---") {
    throw new Error(`${label}: frontmatter must start with --- on line 1`);
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) throw new Error(`${label}: frontmatter missing closing ---`);
  return { lines: lines.slice(1, closing), startLine: 2 };
}

function leadingIndent(line: string): number {
  const match = /^[ \t]*/.exec(line);
  return match === null ? 0 : match[0].length;
}

function stripYamlInlineComment(text: string): string {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "#" && (index === 0 || /\s/.test(text[index - 1] ?? ""))) {
      return text.slice(0, index);
    }
  }
  return text;
}

function validatePlainScalarText(
  text: string,
  label: string,
  lineNo: number,
  context: string,
): string {
  const value = stripYamlInlineComment(text).trimEnd();
  if (value.trim() === "") {
    throw new Error(`${label}:${lineNo}: ${context} must be a non-empty scalar`);
  }
  const colonSpace = /:([ \t]|$)/.exec(value);
  if (colonSpace !== null) {
    throw new Error(`${label}:${lineNo}: unquoted plain scalar contains ': ' (${context})`);
  }
  return value.trim();
}

function findClosingQuote(text: string, quote: '"' | "'"): { index: number } | null {
  if (quote === "'") {
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== "'") continue;
      if (text[index + 1] === "'") {
        index += 1;
        continue;
      }
      return { index };
    }
    return null;
  }
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === '"') return { index };
  }
  return null;
}

function decodeQuotedScalar(raw: string, quote: '"' | "'"): string {
  if (quote === "'") return raw.replace(/''/g, "'");
  const escapes: Record<string, string> = {
    n: "\n",
    t: "\t",
    r: "\r",
    '"': '"',
    "\\": "\\",
    "/": "/",
  };
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] ?? "";
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[index + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    index += 1;
    out += escapes[next] ?? next;
  }
  return out;
}

function parseInlineScalar(
  rest: string,
  label: string,
  lineNo: number,
  context: string,
): string {
  const first = rest.trimStart();
  if (first === "" || first.startsWith("#")) {
    throw new Error(`${label}:${lineNo}: ${context} must have a scalar value`);
  }
  if (first.startsWith('"') || first.startsWith("'")) {
    const quote: '"' | "'" = first.startsWith('"') ? '"' : "'";
    const inner = first.slice(1);
    const closing = findClosingQuote(inner, quote);
    if (closing === null) {
      throw new Error(`${label}:${lineNo}: unterminated quoted scalar for ${context}`);
    }
    const trailing = inner.slice(closing.index + 1).trim();
    if (trailing !== "" && !trailing.startsWith("#")) {
      throw new Error(`${label}:${lineNo}: unexpected content after quoted scalar for ${context}`);
    }
    return decodeQuotedScalar(inner.slice(0, closing.index), quote);
  }
  return validatePlainScalarText(first, label, lineNo, context);
}

function parseQuotedScalarValue(
  initial: string,
  lines: readonly string[],
  lineIndex: number,
  startLine: number,
  label: string,
  context: string,
): { value: string; nextIndex: number } {
  const quote: '"' | "'" = initial.startsWith('"') ? '"' : "'";
  let accumulated = initial.slice(1);
  let scanLine = lineIndex;
  for (let guard = 0; guard < 100; guard += 1) {
    const closing = findClosingQuote(accumulated, quote);
    if (closing !== null) {
      const trailing = accumulated.slice(closing.index + 1).trim();
      if (trailing !== "" && !trailing.startsWith("#")) {
        throw new Error(
          `${label}:${startLine + scanLine}: unexpected content after quoted scalar for ${context}`,
        );
      }
      return {
        value: decodeQuotedScalar(accumulated.slice(0, closing.index), quote),
        nextIndex: scanLine + 1,
      };
    }
    scanLine += 1;
    const nextLine = lines[scanLine];
    if (nextLine === undefined) {
      throw new Error(`${label}:${startLine + lineIndex}: unterminated quoted scalar for ${context}`);
    }
    if (nextLine.trim() !== "" && leadingIndent(nextLine) === 0) {
      throw new Error(
        `${label}:${startLine + scanLine}: unterminated quoted scalar for ${context}`,
      );
    }
    accumulated += ` ${nextLine.trim()}`;
  }
  throw new Error(`${label}:${startLine + lineIndex}: unterminated quoted scalar for ${context}`);
}

function parseBlockScalarValue(
  initial: string,
  lines: readonly string[],
  lineIndex: number,
  startLine: number,
  label: string,
  context: string,
): { value: string; nextIndex: number } {
  const header = stripYamlInlineComment(initial).trim();
  const headerMatch = /^([>|])([+-]?)([1-9]?)([+-]?)$/.exec(header);
  if (headerMatch === null) {
    throw new Error(`${label}:${startLine + lineIndex}: invalid block scalar header for ${context}`);
  }
  if ((headerMatch[2] ?? "") !== "" && (headerMatch[4] ?? "") !== "") {
    throw new Error(`${label}:${startLine + lineIndex}: duplicate chomping indicator for ${context}`);
  }
  const folded = headerMatch[1] === ">";
  const explicitIndentRaw = headerMatch[3] ?? "";
  let blockIndent = explicitIndentRaw === "" ? null : Number(explicitIndentRaw);
  const contentLines: string[] = [];
  let nextIndex = lineIndex + 1;
  while (nextIndex < lines.length) {
    const line = lines[nextIndex] ?? "";
    if (line.trim() === "") {
      contentLines.push("");
      nextIndex += 1;
      continue;
    }
    const indent = leadingIndent(line);
    if (indent === 0) break;
    if (blockIndent === null) blockIndent = indent;
    if (indent < blockIndent) {
      throw new Error(
        `${label}:${startLine + nextIndex}: block scalar content under-indented for ${context}`,
      );
    }
    contentLines.push(line.slice(blockIndent));
    nextIndex += 1;
  }
  while (contentLines.length > 0 && contentLines[contentLines.length - 1] === "") {
    contentLines.pop();
  }
  if (contentLines.length === 0) {
    throw new Error(`${label}:${startLine + lineIndex}: block scalar for ${context} has no content`);
  }
  let value: string;
  if (!folded) {
    value = contentLines.join("\n");
  } else {
    const pieces: string[] = [];
    for (const contentLine of contentLines) {
      if (contentLine === "") {
        pieces.push("\n");
        continue;
      }
      if (pieces.length > 0 && pieces[pieces.length - 1] !== "\n") pieces.push(" ");
      pieces.push(contentLine.trim());
    }
    value = pieces.join("").trim();
  }
  return { value, nextIndex };
}

function parseScalarValue(
  initialRest: string,
  lines: readonly string[],
  lineIndex: number,
  startLine: number,
  label: string,
  context: string,
): { value: string; nextIndex: number } {
  const lineNo = startLine + lineIndex;
  const first = initialRest.trimStart();
  if (first === "") {
    throw new Error(`${label}:${lineNo}: ${context} must be a scalar value`);
  }
  if (first.startsWith('"') || first.startsWith("'")) {
    return parseQuotedScalarValue(first, lines, lineIndex, startLine, label, context);
  }
  if (first.startsWith("|") || first.startsWith(">")) {
    return parseBlockScalarValue(first, lines, lineIndex, startLine, label, context);
  }
  if (first.startsWith("#")) {
    throw new Error(`${label}:${lineNo}: ${context} must be a scalar value`);
  }
  const pieces: string[] = [validatePlainScalarText(first, label, lineNo, context)];
  let nextIndex = lineIndex + 1;
  let pendingBlank = false;
  while (nextIndex < lines.length) {
    const nextLine = lines[nextIndex] ?? "";
    if (nextLine.trim() === "") {
      pendingBlank = true;
      nextIndex += 1;
      continue;
    }
    if (leadingIndent(nextLine) === 0) break;
    if (nextLine.trimStart().startsWith("#")) {
      nextIndex += 1;
      continue;
    }
    const continuation = validatePlainScalarText(
      nextLine.trim(),
      label,
      startLine + nextIndex,
      context,
    );
    if (pendingBlank) pieces.push("\n");
    pieces.push(continuation);
    pendingBlank = false;
    nextIndex += 1;
  }
  return { value: pieces.join(" "), nextIndex };
}

function parsePermissionField(
  text: string,
  fields: Map<string, PermissionField>,
  label: string,
  lineNo: number,
): void {
  const colonIndex = text.indexOf(":");
  if (colonIndex <= 0) {
    throw new Error(`${label}:${lineNo}: expected 'field: value' in permissions rule`);
  }
  const key = text.slice(0, colonIndex).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
    throw new Error(`${label}:${lineNo}: invalid permissions field name ${JSON.stringify(key)}`);
  }
  if (fields.has(key)) {
    throw new Error(`${label}:${lineNo}: duplicate permissions field '${key}'`);
  }
  const afterColon = text.slice(colonIndex + 1);
  if (afterColon !== "" && !/^[ \t]/.test(afterColon)) {
    throw new Error(`${label}:${lineNo}: expected whitespace after ':' in permissions field`);
  }
  const value = parseInlineScalar(afterColon.trimStart(), label, lineNo, `permissions.${key}`);
  fields.set(key, { value, line: lineNo });
}

function finishPermissionRule(
  fields: Map<string, PermissionField> | null,
  fallbackLine: number,
  label: string,
): PermissionRule | null {
  if (fields === null) return null;
  const line = fields.get("action")?.line ?? fallbackLine;
  for (const required of ["action", "resource", "effect"] as const) {
    if (!fields.has(required)) {
      throw new Error(`${label}:${line}: permissions rule missing '${required}'`);
    }
  }
  for (const field of fields.keys()) {
    if (field !== "action" && field !== "resource" && field !== "effect") {
      throw new Error(`${label}:${line}: permissions rule has unknown field '${field}'`);
    }
  }
  const action = fields.get("action")?.value ?? "";
  const resource = fields.get("resource")?.value ?? "";
  const effect = fields.get("effect")?.value ?? "";
  if (action === "" || resource === "") {
    throw new Error(`${label}:${line}: permissions rule action/resource must be non-empty strings`);
  }
  if (effect !== "allow" && effect !== "deny" && effect !== "ask") {
    throw new Error(
      `${label}:${line}: permissions rule effect must be allow, deny, or ask (got ${JSON.stringify(effect)})`,
    );
  }
  return { action, resource, effect, line };
}

function parsePermissionsBlock(
  lines: readonly string[],
  startIndex: number,
  startLine: number,
  label: string,
): { rules: PermissionRule[]; nextIndex: number } {
  const rules: PermissionRule[] = [];
  let index = startIndex;
  let currentFields: Map<string, PermissionField> | null = null;
  let currentLine = startLine + startIndex;
  let itemIndent: number | null = null;
  const commit = (): void => {
    const rule = finishPermissionRule(currentFields, currentLine, label);
    if (rule !== null) rules.push(rule);
    currentFields = null;
  };
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const lineNo = startLine + index;
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const indent = leadingIndent(line);
    if (indent === 0) break;
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) {
      index += 1;
      continue;
    }
    if (trimmed.startsWith("-")) {
      commit();
      itemIndent = indent;
      currentLine = lineNo;
      const rest = trimmed.slice(1).trimStart();
      if (rest === "") {
        throw new Error(
          `${label}:${lineNo}: permissions list item must start with an action/resource/effect field`,
        );
      }
      currentFields = new Map<string, PermissionField>();
      parsePermissionField(rest, currentFields, label, lineNo);
      index += 1;
      continue;
    }
    if (itemIndent === null || currentFields === null) {
      throw new Error(`${label}:${lineNo}: unexpected content in permissions list`);
    }
    if (indent <= itemIndent) {
      throw new Error(
        `${label}:${lineNo}: permissions rule fields must be indented under the list item`,
      );
    }
    parsePermissionField(trimmed, currentFields, label, lineNo);
    index += 1;
  }
  commit();
  return { rules, nextIndex: index };
}

function parseAgentFrontmatter(raw: string, label: string): ParsedFrontmatter {
  const { lines, startLine } = extractFrontmatterLines(raw, label);
  const scalars = new Map<string, string>();
  const topLevelKeys: string[] = [];
  const permissions: PermissionRule[] = [];
  let hasPermissions = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const lineNo = startLine + index;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      index += 1;
      continue;
    }
    if (leadingIndent(line) > 0) {
      throw new Error(`${label}:${lineNo}: unexpected indented line at top level`);
    }
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      throw new Error(`${label}:${lineNo}: expected a 'key: value' frontmatter line`);
    }
    const key = line.slice(0, colonIndex);
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      throw new Error(`${label}:${lineNo}: invalid top-level key ${JSON.stringify(key)}`);
    }
    const afterColon = line.slice(colonIndex + 1);
    if (afterColon !== "" && !/^[ \t]/.test(afterColon)) {
      throw new Error(`${label}:${lineNo}: expected whitespace after ':' for key '${key}'`);
    }
    if (topLevelKeys.includes(key)) {
      throw new Error(`${label}:${lineNo}: duplicate top-level frontmatter key '${key}'`);
    }
    topLevelKeys.push(key);
    const rest = afterColon.trimStart();
    if (key === "permissions") {
      if (rest !== "" && !rest.startsWith("#")) {
        throw new Error(`${label}:${lineNo}: permissions must be a block rule list`);
      }
      hasPermissions = true;
      const parsed = parsePermissionsBlock(lines, index + 1, startLine, label);
      permissions.push(...parsed.rules);
      index = parsed.nextIndex;
      continue;
    }
    if (key !== "name" && key !== "description" && key !== "mode") {
      throw new Error(`${label}:${lineNo}: unsupported top-level frontmatter key '${key}'`);
    }
    const parsed = parseScalarValue(rest, lines, index, startLine, label, `frontmatter key '${key}'`);
    if (parsed.value.trim() === "") {
      throw new Error(`${label}:${lineNo}: frontmatter key '${key}' must be a non-empty scalar`);
    }
    scalars.set(key, parsed.value);
    index = parsed.nextIndex;
  }
  for (const required of ["name", "description", "mode"] as const) {
    if (!scalars.has(required)) {
      throw new Error(`${label}: frontmatter missing required key '${required}'`);
    }
  }
  const mode = scalars.get("mode") ?? "";
  if (mode !== "primary" && mode !== "subagent" && mode !== "all") {
    throw new Error(`${label}: frontmatter mode must be primary, subagent or all (got ${JSON.stringify(mode)})`);
  }
  if (hasPermissions && permissions.length === 0) {
    throw new Error(`${label}: permissions must contain at least one rule`);
  }
  return { scalars, topLevelKeys, permissions, hasPermissions };
}

const AGENT_FILES = [
  "coordinator.md",
  "worker.md",
  "narrator.md",
  "monitor.md",
  "verifier.md",
  "teamwork.md",
  "teamwork-interviewer.md",
  "teamwork-orchestrator.md",
  "teamwork-spec-miner.md",
  "teamwork-spec-reviewer.md",
  "teamwork-test-writer.md",
  "teamwork-implementer.md",
  "teamwork-reviewer.md",
  "teamwork-challenger.md",
  "teamwork-critic.md",
  "teamwork-auditor.md",
  "teamwork-victory-auditor.md",
  "teamwork-dependency.md",
  "teamwork-explorer.md",
  "teamwork-worker.md",
] as const;

describe("agents frontmatter contract", () => {
  test("strict YAML rejects unquoted ': ' and accepts quoted, folded and continued scalars", () => {
    expect(() =>
      parseAgentFrontmatter(
        '---\nname: probe\ndescription: "Board is the only channel: wakes on @all"\nmode: primary\n---\n',
        "quoted",
      ),
    ).not.toThrow();
    expect(() =>
      parseAgentFrontmatter(
        "---\nname: probe\ndescription: 'Board: only channel'\nmode: primary\n---\n",
        "single-quoted",
      ),
    ).not.toThrow();
    expect(() =>
      parseAgentFrontmatter(
        "---\nname: probe\ndescription: >-\n  Board is the only channel: wakes on @all\nmode: primary\n---\n",
        "folded",
      ),
    ).not.toThrow();
    expect(() =>
      parseAgentFrontmatter(
        "---\nname: probe\ndescription: Board is the only\n  channel wakes on @all\nmode: primary\n---\n",
        "plain-continuation",
      ),
    ).not.toThrow();
    expect(() =>
      parseAgentFrontmatter(
        "---\nname: probe\ndescription: Board is the only channel: wakes on @all\nmode: primary\n---\n",
        "plain-bad",
      ),
    ).toThrow(/unquoted plain scalar contains ': '/);
    expect(() =>
      parseAgentFrontmatter(
        "---\nname: probe\ndescription: Board is the only\n  channel: wakes on @all\nmode: primary\n---\n",
        "plain-bad-continuation",
      ),
    ).toThrow(/unquoted plain scalar contains ': '/);
  });

  test("every shipped agent has exactly the permissions listed here, in order (#1401)", () => {
    const base = ["deny *", "allow read", "ask read *.env", "ask read *.env.*", "allow read *.env.example"];
    const allow = (...actions: string[]): string[] => actions.map((action) => `allow ${action}`);
    const deny = (...actions: string[]): string[] => actions.map((action) => `deny ${action}`);
    const search = allow("glob", "grep");
    const board = allow("teamwork_board_read", "teamwork_board_post", "teamwork_board_wait");
    // Only the Sentinel and the Orchestrator lead a run; the tools check that too (#1436).
    const report = allow("teamwork_status", "teamwork_gate");
    const lead = [...report, ...allow("teamwork_rotate", "teamwork_spawn", "teamwork_interview", "teamwork_plan")];
    const readOnlyWith = (tools: string[]): string[] => [...base, ...search, ...board, ...tools, ...deny("edit", "shell", "subagent")];
    const readOnly = readOnlyWith(report);
    const judge = [...base, ...search, "allow external_directory", ...board, ...report, ...deny("edit", "shell", "subagent")];
    const builder = [...base, ...search, ...allow("edit", "shell", "external_directory"), ...board, "allow teamwork_status", "deny subagent"];
    const expected: Record<(typeof AGENT_FILES)[number], string[]> = {
      "coordinator.md": [],
      "worker.md": [...base, ...search, ...allow("edit", "shell", "external_directory"), ...board, "allow teamwork_swarm_channel", "deny subagent"],
      "narrator.md": [...base, "allow teamwork_board_read", "deny teamwork_board_wait", ...allow("teamwork_view_write", "teamwork_swarm_channel"), ...deny("edit", "shell", "subagent", "teamwork_board_post")],
      "monitor.md": [...base, ...allow("teamwork_board_read", "teamwork_board_wait", "teamwork_board_post", "teamwork_monitor_wait", "teamwork_swarm_channel"), ...deny("edit", "shell", "subagent")],
      "verifier.md": [...base, ...search, ...allow("shell", "external_directory"), ...board, ...allow("teamwork_swarm_status", "teamwork_swarm_channel"), ...deny("edit", "subagent")],
      "teamwork.md": [...base, ...search, "allow external_directory", ...board, ...allow("teamwork_status", "teamwork_gate", "teamwork_rotate", "teamwork_start", "teamwork_spawn", "teamwork_interview", "teamwork_plan", "question"), ...deny("edit", "shell", "subagent")],
      "teamwork-interviewer.md": readOnlyWith([...report, "allow teamwork_interview"]),
      "teamwork-orchestrator.md": readOnlyWith(lead),
      "teamwork-spec-miner.md": readOnly,
      "teamwork-spec-reviewer.md": readOnly,
      "teamwork-test-writer.md": [...base, ...search, ...allow("shell", "external_directory"), ...board, ...allow("teamwork_status", "teamwork_gate", "edit"), "deny subagent"],
      "teamwork-implementer.md": builder,
      "teamwork-reviewer.md": judge,
      "teamwork-challenger.md": judge,
      "teamwork-critic.md": readOnly,
      "teamwork-auditor.md": judge,
      "teamwork-victory-auditor.md": [...base, ...search, "allow external_directory", ...board, ...report, "deny edit", "allow shell", "deny subagent"],
      "teamwork-dependency.md": readOnly,
      "teamwork-explorer.md": readOnly,
      "teamwork-worker.md": builder,
    };
    for (const file of AGENT_FILES) {
      const rules = parseAgentFrontmatter(readRepo(`agents/${file}`), `agents/${file}`).permissions;
      expect(rules.map((rule) => `${rule.effect} ${rule.action}${rule.resource === "*" ? "" : ` ${rule.resource}`}`), file).toEqual(expected[file]);
    }
  });

  test("all shipped agents carry strict frontmatter with expected keys, modes and permissions", () => {
    const expectedKeys: Record<(typeof AGENT_FILES)[number], string[]> = {
      "coordinator.md": ["description", "mode", "name"],
      "worker.md": ["description", "mode", "name", "permissions"],
      "narrator.md": ["description", "mode", "name", "permissions"],
      "monitor.md": ["description", "mode", "name", "permissions"],
      "verifier.md": ["description", "mode", "name", "permissions"],
      "teamwork.md": ["description", "mode", "name", "permissions"],
      "teamwork-interviewer.md": ["description", "mode", "name", "permissions"],
      "teamwork-orchestrator.md": ["description", "mode", "name", "permissions"],
      "teamwork-spec-miner.md": ["description", "mode", "name", "permissions"],
      "teamwork-spec-reviewer.md": ["description", "mode", "name", "permissions"],
      "teamwork-test-writer.md": ["description", "mode", "name", "permissions"],
      "teamwork-implementer.md": ["description", "mode", "name", "permissions"],
      "teamwork-reviewer.md": ["description", "mode", "name", "permissions"],
      "teamwork-challenger.md": ["description", "mode", "name", "permissions"],
      "teamwork-critic.md": ["description", "mode", "name", "permissions"],
      "teamwork-auditor.md": ["description", "mode", "name", "permissions"],
      "teamwork-victory-auditor.md": ["description", "mode", "name", "permissions"],
      "teamwork-dependency.md": ["description", "mode", "name", "permissions"],
      "teamwork-explorer.md": ["description", "mode", "name", "permissions"],
      "teamwork-worker.md": ["description", "mode", "name", "permissions"],
    };
    const expectedAllow: Record<string, string[]> = {
      "worker.md": [
        "read",
        "glob",
        "grep",
        "edit",
        "shell",
        "external_directory",
        "teamwork_board_read",
        "teamwork_board_post",
        "teamwork_board_wait",
        "teamwork_swarm_channel",
      ],
      "verifier.md": [
        "read",
        "glob",
        "grep",
        "shell",
        "external_directory",
        "teamwork_board_read",
        "teamwork_board_post",
        "teamwork_board_wait",
        "teamwork_swarm_status",
        "teamwork_swarm_channel",
      ],
      "monitor.md": [
        "read",
        "teamwork_board_read",
        "teamwork_board_wait",
        "teamwork_board_post",
        "teamwork_monitor_wait",
        "teamwork_swarm_channel",
      ],
      "narrator.md": [
        "read",
        "teamwork_board_read",
        "teamwork_view_write",
        "teamwork_swarm_channel",
      ],
    };
    const expectedDeny: Record<string, string[]> = {
      "worker.md": ["*", "subagent"],
      "verifier.md": ["*", "edit", "subagent"],
      "monitor.md": ["*", "edit", "shell", "subagent"],
      "narrator.md": ["*", "teamwork_board_wait", "edit", "shell", "subagent", "teamwork_board_post"],
    };
    const parsedByFile = new Map<string, ParsedFrontmatter>();
    for (const file of AGENT_FILES) {
      const parsed = parseAgentFrontmatter(readRepo(`agents/${file}`), `agents/${file}`);
      parsedByFile.set(file, parsed);
      expect(parsed.scalars.get("name"), `${file} name`).toBe(file.replace(/\.md$/, ""));
      expect(parsed.scalars.get("description")?.trim().length ?? 0, `${file} description`).toBeGreaterThan(0);
      expect(parsed.scalars.get("mode"), `${file} mode`).toBe(
        file === "coordinator.md" ? "primary" : file === "teamwork.md" ? "all" : "subagent",
      );
      expect([...parsed.topLevelKeys].sort(), `${file} top-level keys`).toEqual(expectedKeys[file]);
      if (file === "coordinator.md") {
        expect(parsed.hasPermissions).toBe(false);
        expect(parsed.permissions).toHaveLength(0);
        continue;
      }
      expect(parsed.hasPermissions).toBe(true);
      expect(parsed.permissions.length, `${file} permission rules`).toBeGreaterThan(0);
      const first = parsed.permissions[0];
      expect(first).toMatchObject({ action: "*", resource: "*", effect: "deny" });
      for (const action of expectedAllow[file] ?? []) {
        expect(
          parsed.permissions.some((rule) => rule.action === action && rule.effect === "allow"),
          `${file} allows ${action}`,
        ).toBe(true);
      }
      for (const action of expectedDeny[file] ?? []) {
        expect(
          parsed.permissions.some((rule) => rule.action === action && rule.effect === "deny"),
          `${file} denies ${action}`,
        ).toBe(true);
      }
      // Environment-file reads stay ask (or explicitly allowed for .env.example).
      expect(
        parsed.permissions.some(
          (rule) => rule.action === "read" && rule.resource === "*.env" && rule.effect === "ask",
        ),
        `${file} asks for .env reads`,
      ).toBe(true);
    }

    const worker = parsedByFile.get("worker.md");
    expect(worker?.permissions[worker.permissions.length - 1]).toMatchObject({
      action: "subagent",
      effect: "deny",
    });
    const narrator = parsedByFile.get("narrator.md");
    expect(narrator?.permissions[narrator.permissions.length - 1]).toMatchObject({
      action: "teamwork_board_post",
      resource: "*",
      effect: "deny",
    });
    const verifier = parsedByFile.get("verifier.md");
    const editDenyIdx = verifier?.permissions.findIndex((rule) => rule.action === "edit" && rule.effect === "deny") ?? -1;
    const shellAllowIdx = verifier?.permissions.findIndex((rule) => rule.action === "shell" && rule.effect === "allow") ?? -1;
    expect(editDenyIdx).toBeGreaterThan(shellAllowIdx);
    expect((verifier?.permissions.length ?? 0) - editDenyIdx).toBeLessThanOrEqual(2);
    expect(verifier?.permissions[verifier.permissions.length - 1]).toMatchObject({
      action: "subagent",
      effect: "deny",
    });

    const workerDescription = worker?.scalars.get("description") ?? "";
    for (const wakeToken of ["@own-name", "@prefix", "@all", "@#channel"]) {
      expect(workerDescription, `worker description preserves ${wakeToken}`).toContain(wakeToken);
    }
    expect(workerDescription).toMatch(/done/i);
    expect(workerDescription).toContain("@coordinator");
    expect(workerDescription).toMatch(/report/i);
  });
});

describe("agents tool-ID and required-parameter parity", () => {
  function registeredTools(): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    const cleanup = plugin.setup({
      location: { directory: REPO_ROOT },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      tool: {
        transform: (fn) => {
          fn({
            namespace: () => {},
            add: (tool) => {
              tools.push(tool);
            },
          });
        },
        hook: () => ({ dispose: () => {} }),
      },
      permission: { hook: () => ({ dispose: () => {} }) },
    });
    cleanup();
    return tools;
  }

  test("every teamwork_* token in agents/*.md is a registered tool id", () => {
    const tools = registeredTools();
    const allowlist = new Set(tools.map((tool) => `teamwork_${tool.name}`));
    expect(allowlist.size).toBe(26);
    const agentsDir = join(REPO_ROOT, "agents");
    const files = readdirSync(agentsDir)
      .filter((file) => file.endsWith(".md"))
      .sort();
    expect(files).toEqual([
      "README.md",
      "coordinator.md",
      "monitor.md",
      "narrator.md",
      "teamwork-auditor.md",
      "teamwork-challenger.md",
      "teamwork-critic.md",
      "teamwork-dependency.md",
      "teamwork-explorer.md",
      "teamwork-implementer.md",
      "teamwork-interviewer.md",
      "teamwork-orchestrator.md",
      "teamwork-reviewer.md",
      "teamwork-spec-miner.md",
      "teamwork-spec-reviewer.md",
      "teamwork-test-writer.md",
      "teamwork-victory-auditor.md",
      "teamwork-worker.md",
      "teamwork.md",
      "verifier.md",
      "worker.md",
    ]);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(agentsDir, file), "utf8");
      for (const token of text.matchAll(/teamwork_[a-z][a-z_]*/g)) {
        if (token[0] === "teamwork_projects") continue;
        if (!allowlist.has(token[0])) offenders.push(`${file}: ${token[0]}`);
      }
    }
    expect(offenders).toEqual([]);
    const coordinatorText = readFileSync(join(agentsDir, "coordinator.md"), "utf8");
    for (const name of [
      "swarm_add",
      "swarm_status",
      "swarm_kill",
      "swarm_prompt",
      "swarm_model",
      "swarm_models",
      "swarm_channel",
      "workflow_run",
      "monitor_wait",
    ]) {
      expect(coordinatorText).toContain(`teamwork_${name}`);
    }
  });

  test("transcribed required parameter sets match registered plugin schemas", () => {
    const tools = registeredTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const transcribed: Record<string, readonly string[]> = {
      "coordinator.md": [
        "ping",
        "run_create",
        "run_list",
        "board_post",
        "board_read",
        "board_wait",
        "view_write",
        "plan_write",
        "swarm_add",
        "swarm_status",
        "swarm_kill",
        "swarm_prompt",
        "swarm_model",
        "swarm_models",
        "swarm_title",
        "swarm_channel",
        "monitor_wait",
        "workflow_run",
        "workflow_status",
      ],
      "worker.md": ["board_post", "board_read", "board_wait"],
      "verifier.md": ["board_post", "board_read", "board_wait", "swarm_status"],
      "monitor.md": ["monitor_wait", "board_post", "board_read", "board_wait"],
      "narrator.md": ["board_read", "view_write"],
    };
    const noRequiredPhrase: Record<string, string> = {
      run_create: "`teamwork_run_create` — none required",
      run_list: "`teamwork_run_list` — no parameters",
      swarm_models: "`teamwork_swarm_models` — no parameters",
    };
    const documentedRequired = (text: string, name: string): string[] | null => {
      const match = new RegExp(
        `\`teamwork_${name}\`\\s*—\\s*required\\s+((?:\`[a-zA-Z0-9_]+\`(?:,\\s*)?)+)`,
      ).exec(text);
      if (match === null) return null;
      return [...(match[1] ?? "").matchAll(/`([a-zA-Z0-9_]+)`/g)].map((field) => field[1] ?? "");
    };
    const agentsDir = join(REPO_ROOT, "agents");
    for (const [file, toolNames] of Object.entries(transcribed)) {
      const text = readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
      for (const name of toolNames) {
        const tool = byName.get(name);
        expect(tool, `${file}: ${name} registered`).toBeDefined();
        const required = [...(tool?.input.required ?? [])].sort();
        if (required.length > 0) {
          const documented = documentedRequired(text, name);
          expect(documented, `${file}: \`teamwork_${name}\` required list`).not.toBeNull();
          expect([...(documented ?? [])].sort(), `${file}: \`teamwork_${name}\` required set`).toEqual(
            required,
          );
        } else {
          const expected = noRequiredPhrase[name] ?? `\`teamwork_${name}\``;
          expect(text.includes(expected), `${file}: ${expected}`).toBe(true);
          expect(
            documentedRequired(text, name),
            `${file}: \`teamwork_${name}\` must not document required fields`,
          ).toBeNull();
        }
      }
    }
  });
});

describe("binary pin anchors and docs version contract", () => {
  const PIN_SHA = "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9";
  const PIN_PREFIX = PIN_SHA.slice(0, 8);
  const PIN_VERSION = "1.6.4";

  test("GT §1 current on-disk pin carries the agy sha256, BuildID, size and version attribution", () => {
    const gtLines = readRepo("docs/GROUND_TRUTH.md").split("\n");
    const pinLine = gtLines.find((line) => line.includes("Current on-disk pin")) ?? "";
    expect(pinLine, "docs/GROUND_TRUTH.md must keep a 'Current on-disk pin' line").not.toBe("");
    const pinClause = pinLine.slice(Math.max(0, pinLine.indexOf("Current on-disk pin")));
    expect(pinClause).toContain(PIN_SHA);
    expect(pinClause).toContain(PIN_PREFIX);
    expect(pinClause, "§1 pin line must mention a BuildID").toContain("BuildID");
    expect(pinClause, "§1 pin line must cite a 32-hex BuildID value").toMatch(/\b[0-9a-f]{32}\b/);
    expect(pinClause, "§1 pin line must cite a byte size").toMatch(/\b\d+ B\b/);
    expect(pinClause).toContain(`Version attribution: **${PIN_VERSION}`);
  });

  test("README attributes the same agy version as the pinned GT §1 binary and no stale 1.6.3", () => {
    const readme = readRepo("README.md");
    const matches = Array.from(
      readme.matchAll(/`agy`\s+(\d+\.\d+\.\d+)/g),
      (match) => match[1] ?? "",
    );
    expect(matches.length).toBeGreaterThan(0);
    for (const version of matches) {
      expect(version).toBe(PIN_VERSION);
    }
    expect(readme).not.toContain("1.6.3");
  });

  test("package.json, README current release, CHANGELOG and SECURITY agree on the package version", () => {
    const pkg = JSON.parse(readRepo("package.json")) as { version?: unknown };
    const version = typeof pkg.version === "string" ? pkg.version : "";
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(readRepo("README.md")).toMatch(new RegExp(`Current release: \\[\`v${escaped}\`\\]`));
    expect(readRepo("CHANGELOG.md")).toMatch(new RegExp(`^## \\[${escaped}\\]`, "m"));
    const securityHeading = readRepo("SECURITY.md").split("\n").find((line) => /^#\s+/.test(line)) ?? "";
    expect(securityHeading).toContain(version);
  });

  test("SECURITY names every place in src/ that starts a program (#1436)", () => {
    const found: string[] = [];
    for (const file of ["cli", "core", "plugin", "tui"].flatMap((dir) =>
      readdirSync(join(REPO_ROOT, "src", dir)).map((name) => `src/${dir}/${name}`),
    )) {
      let owner = "";
      let script = false; // Inside a script kept as a template string.
      for (const line of readRepo(file).split("\n")) {
        const named = /^(?:export )?(?:async )?function (\w+)/.exec(line);
        const template = /^const (\w+) = String\.raw`/.exec(line);
        if (template !== null) script = true;
        if (template !== null || !script) owner = (template ?? named)?.[1] ?? owner;
        if (line.startsWith("`;")) script = false;
        if (/(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\(|Bun\.(?:spawn|spawnSync|\$)/.test(line)) {
          found.push(`${file} ${owner}`);
        }
      }
    }
    const listed = [...readRepo("SECURITY.md").matchAll(/^ {2}\| `(src\/[^`]+)` \| `(\w+)` \|/gm)]
      .map((match) => `${match[1]} ${match[2]}`);
    expect(found.sort()).toEqual(listed.sort());
    expect(listed).toHaveLength(8);
  });

  test("the drift check needs every shipped agent from the plugin and from the files (#1436)", () => {
    const workflow = readRepo(".github/workflows/host-drift.yml");
    const shipped = readdirSync(join(REPO_ROOT, "agents"))
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .map((name) => name.slice(0, -3));
    const needed = /const need = (\[[^\]]*\]);/.exec(workflow)?.[1] ?? "[]";
    expect((JSON.parse(needed) as string[]).sort()).toEqual(shipped.sort());
    expect(workflow).toContain("for file in agents/*.md; do");
    expect(workflow).toContain(
      `registered ${shipped.length} agents (${shipped.length} by the plugin, 0 already defined)`,
    );
  });

  test("installed agent prompts stay within the shared word budget", () => {
    let totalWords = 0;
    let coordinatorWords = 0;
    for (const file of AGENT_FILES) {
      const words = readRepo(`agents/${file}`).split(/\s+/).filter(Boolean).length;
      totalWords += words;
      if (file === "coordinator.md") coordinatorWords = words;
    }
    expect(coordinatorWords).toBeLessThanOrEqual(6200);
    expect(totalWords).toBeLessThanOrEqual(12000);
  });
});
