import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const EXTERNAL_SCOPE_FILES = [
  "agents/coordinator.md",
  "agents/worker.md",
  "agents/verifier.md",
  "agents/narrator.md",
  "agents/README.md",
] as const;
const INSTALLED_PROMPTS = [
  "agents/coordinator.md",
  "agents/worker.md",
  "agents/verifier.md",
  "agents/narrator.md",
] as const;
const AGENT_FILES = [
  "coordinator.md",
  "worker.md",
  "narrator.md",
  "monitor.md",
  "verifier.md",
] as const;

function readRepo(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
}

interface TextWindow {
  match: string;
  text: string;
}

function windowsAround(text: string, pattern: RegExp, radius: number): TextWindow[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const matcher = new RegExp(pattern.source, flags);
  const windows: TextWindow[] = [];
  for (const match of text.matchAll(matcher)) {
    const index = match.index ?? 0;
    windows.push({
      match: match[0],
      text: text.slice(Math.max(0, index - radius), index + match[0].length + radius),
    });
  }
  return windows;
}

function sentencesOf(text: string): string[] {
  return text
    .split(/\.(?=\s)|;\s+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function sectionBetween(text: string, startMarker: string, endMarker: string, label: string): string {
  const start = text.indexOf(startMarker);
  expect(start, `${label}: missing start marker ${JSON.stringify(startMarker)}`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(end, `${label}: missing end marker ${JSON.stringify(endMarker)}`).toBeGreaterThan(start);
  return text.slice(start, end);
}

// ---------------------------------------------------------------------------
// Conservative strict-YAML frontmatter validator (no YAML dependency, no
// subprocess): enough YAML to validate agent frontmatter and reject illegal
// unquoted plain scalars containing ": " (e.g. worker's old description).
// ---------------------------------------------------------------------------

interface ExtractedFrontmatter {
  lines: readonly string[];
  startLine: number;
}

interface PermissionField {
  value: string;
  line: number;
}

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

function extractFrontmatterLines(raw: string, label: string): ExtractedFrontmatter {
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
    const char = text[index];
    if (char === "#" && (index === 0 || /\s/.test(text[index - 1] ?? ""))) {
      return text.slice(0, index);
    }
  }
  return text;
}

function validatePlainScalarText(text: string, label: string, lineNo: number, context: string): string {
  const value = stripYamlInlineComment(text).trimEnd();
  if (value.trim() === "") {
    throw new Error(`${label}:${lineNo}: ${context} must be a non-empty scalar`);
  }
  const colonSpace = /:([ \t]|$)/.exec(value);
  if (colonSpace !== null) {
    const at = colonSpace.index;
    const excerpt = value.slice(Math.max(0, at - 28), at + 44).trim();
    throw new Error(
      `${label}:${lineNo}: unquoted plain scalar contains ': ' (${context}: ...${excerpt}...)`,
    );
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
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === '"') return { index };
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

function parseInlineScalar(rest: string, label: string, lineNo: number, context: string): string {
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
        `${label}:${startLine + scanLine}: unterminated quoted scalar for ${context} (unindented continuation)`,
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
    throw new Error(`${label}:${startLine + lineIndex}: invalid block scalar header for ${context}: ${header}`);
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
  if (mode !== "primary" && mode !== "subagent") {
    throw new Error(
      `${label}: frontmatter mode must be primary or subagent (got ${JSON.stringify(mode)})`,
    );
  }
  if (hasPermissions && permissions.length === 0) {
    throw new Error(`${label}: permissions must contain at least one rule`);
  }
  return { scalars, topLevelKeys, permissions, hasPermissions };
}

// Lenient frontmatter inspection for tests that are not about YAML strictness.
function inspectFrontmatterShape(raw: string, label: string): {
  topLevelKeys: string[];
  permissionRuleCount: number;
  permissionEffects: Set<string>;
} {
  const { lines } = extractFrontmatterLines(raw, label);
  const topLevelKeys: string[] = [];
  let inPermissions = false;
  let permissionRuleCount = 0;
  const permissionEffects = new Set<string>();
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (leadingIndent(line) === 0) {
      const match = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(line);
      if (match === null) continue;
      const key = match[1] ?? "";
      topLevelKeys.push(key);
      inPermissions = key === "permissions";
      continue;
    }
    if (!inPermissions) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("- ")) {
      permissionRuleCount += 1;
      continue;
    }
    const effectMatch = /^effect:\s*"?([a-z]+)"?\s*$/.exec(trimmed);
    if (effectMatch !== null) permissionEffects.add(effectMatch[1] ?? "");
  }
  return { topLevelKeys, permissionRuleCount, permissionEffects };
}

function mentionsAllChannelShard(text: string, role: "narrator" | "monitor"): boolean {
  return (
    new RegExp(`\\b${role}(?:-N|-\\d+|-\\*)(?![A-Za-z0-9_])`, "i").test(text) ||
    new RegExp(`\\b${role}\\b[^.]{0,48}\\bshards?\\b`, "i").test(text)
  );
}

describe("P3 agents/prompts regression guards (2026-12-25)", () => {
  test("#783 coordinator documents schema requirement and empty-items agentMany exemption", () => {
    const coordinator = normalize(readRepo("agents/coordinator.md"));
    const spec = sectionBetween(coordinator, "Spec shape:", "Workflow vs swarm", "coordinator");

    expect(
      coordinator,
      "stale universal claim that schema is required for every agent/agentMany call must be gone",
    ).not.toMatch(/`schema` is required for every `agent`\/`agentMany` call/i);
    expect(
      coordinator,
      "stale universal schema-less failure wording must be gone",
    ).not.toMatch(
      /(?:^|[.;]\s*)(?:the |all )?schema-less calls fail with `WorkflowError` before any session is created/i,
    );

    expect(
      windowsAround(spec, /`?agent`?(?!Many)\b/gi, 180).some(
        (window) =>
          /`?schema`?/i.test(window.text) &&
          /(?:required|requires?|must)/i.test(window.text) &&
          /\b(?:call|step)s?\b/i.test(window.text),
      ),
      "coordinator must state schema is required for every agent call",
    ).toBe(true);
    expect(
      windowsAround(spec, /agentMany/gi, 220).some(
        (window) =>
          /`?schema`?/i.test(window.text) &&
          /(?:required|requires?|must)/i.test(window.text) &&
          /non-?empty/i.test(window.text),
      ),
      "coordinator must preserve that schema is required for non-empty agentMany fan-out",
    ).toBe(true);

    const emptyWindows = windowsAround(
      spec,
      /(?:empty\s+`?agentMany`?|`?agentMany`?[^.]{0,140}(?:empty|zero\s+items?|`?items`?\s*:\s*\[\])|`?items`?\s*:\s*\[\][^.]{0,140}`?agentMany`?)/gi,
      240,
    );
    expect(
      emptyWindows.length,
      "coordinator must document the empty-items agentMany exemption (items: [])",
    ).toBeGreaterThan(0);
    expect(
      emptyWindows.some(
        (window) =>
          /schema/i.test(window.text) &&
          /(?:succeed|succeeds|allowed|allows|passes|accept|completes|works|schema-less|without (?:a |the )?schema|no schema)/i.test(
            window.text,
          ) &&
          /(?:wfAgent|schema gate|finish[- ]gate|gate|not (?:invoked|run|called|consulted)|never (?:runs?|invoked|called|consulted)|skips?)/i.test(
            window.text,
          ),
      ),
      "coordinator must state empty agentMany (items: []) succeeds schema-less because the schema gate/wfAgent is not invoked",
    ).toBe(true);
  });

  test("#784 coordinator swarm_channel requires name except list, topic create-only, member preserved", () => {
    const coordinator = normalize(readRepo("agents/coordinator.md"));
    const block = sectionBetween(
      coordinator,
      "`teamwork_swarm_channel` —",
      "`teamwork_monitor_wait` —",
      "coordinator swarm_channel block",
    );

    expect(block).not.toMatch(/optional\s+`?name`?\s*,\s*`?topic`?/i);
    expect(block).not.toMatch(/`?name`?\s*,\s*`?topic`?\s*,\s*`?member`?/i);

    const clauses = sentencesOf(block);
    const nameClauses = clauses.filter((clause) => /`?name`?/i.test(clause));
    expect(
      nameClauses.some(
        (clause) => /\boptional\b/i.test(clause) && !/\bnot\s+optional\b/i.test(clause),
      ),
      "stale optional name claim must be gone",
    ).toBe(false);
    expect(
      nameClauses.some((clause) => /(?:required|must|needs?)/i.test(clause)),
      "swarm_channel block must state name is required for every op except list",
    ).toBe(true);
    expect(
      clauses.some(
        (clause) =>
          /`?name`?/i.test(clause) &&
          /(?:required|must|needs?)/i.test(clause) &&
          (/list/i.test(clause) || /(?:create|subscribe|unsubscribe|archive)/i.test(clause)),
      ),
      "swarm_channel block must connect required name to every op except list",
    ).toBe(true);
    expect(
      clauses.some(
        (clause) =>
          /`?topic`?/i.test(clause) &&
          /create/i.test(clause) &&
          /(?:only|just|solely|create-only|create only|for\s+`?create|on\s+`?create|ignored|non-create|other\s+ops?)/i.test(
            clause,
          ),
      ),
      "swarm_channel block must state topic is create-only",
    ).toBe(true);
    expect(
      windowsAround(block, /`?member`?/gi, 200).some(
        (window) =>
          /coordinator/i.test(window.text) &&
          /(?:subscribe|unsubscribe)/i.test(window.text) &&
          /(?:required|must)/i.test(window.text),
      ),
      "swarm_channel block must preserve that coordinator passes member for subscribe/unsubscribe",
    ).toBe(true);
  });

  test("#785 narrator view and coordinator plan state validator-exact schema rules", () => {
    const narrator = normalize(readRepo("agents/narrator.md"));
    const coordinator = normalize(readRepo("agents/coordinator.md"));

    expect(narrator).not.toContain("The serialized view must be <64KB (65536 bytes).");
    const capWindows = windowsAround(narrator, /64\s*KB|65536/gi, 320);
    expect(capWindows.length, "narrator must state the view size cap").toBeGreaterThan(0);
    expect(
      capWindows.some(
        (window) =>
          /\bpretty\b/i.test(window.text) &&
          /(?:2[- ]space|two[- ]space|indent)/i.test(window.text) &&
          /(?:trailing\s+)?newline|\\n/i.test(window.text) &&
          /written|write|json\.stringify|serializ/i.test(window.text),
      ),
      "narrator must state the <64KB cap measured on the written pretty serialization (2-space indent + trailing newline)",
    ).toBe(true);

    expect(
      narrator,
      "narrator must state that unknown keys are rejected",
    ).toMatch(
      /unknown [^.]{0,90}(?:top[- ]level )?(?:keys?|key)[^.]{0,160}(?:reject|fail|invalid|closed)|(?:reject|fail|invalid)[^.]{0,150}unknown [^.]{0,90}keys?/i,
    );
    const hasClosedObject = (name: RegExp): boolean =>
      windowsAround(narrator, name, 260).some((window) =>
        /closed|unknown|extra|reject|fails?|no other|only (?:these|the|its|their) (?:listed )?keys|exact(?:ly)? (?:these|the|its|their) (?:listed )?keys/i.test(
          window.text,
        ),
      );
    expect(hasClosedObject(/\bphase\b/gi), "narrator must state phase is a closed object").toBe(
      true,
    );
    expect(hasClosedObject(/\breel\b/gi), "narrator must state reel is a closed object").toBe(true);
    expect(
      hasClosedObject(/\bfeedback_ack\b/gi),
      "narrator must state feedback_ack is a closed object",
    ).toBe(true);

    const plan = sectionBetween(coordinator, "1. Create the run", "2. Size the swarm", "coordinator plan step");
    expect(
      plan,
      "coordinator plan must state task keys are valid member names matching MEMBER_PATTERN",
    ).toMatch(/MEMBER_PATTERN/i);
    expect(
      windowsAround(plan, /MEMBER_PATTERN/gi, 220).some(
        (window) => /(?:task|key)/i.test(window.text) && /member/i.test(window.text),
      ),
      "coordinator plan must connect MEMBER_PATTERN to task keys",
    ).toBe(true);
    expect(
      plan,
      "coordinator plan must require non-empty string-array elements",
    ).toMatch(
      /non-?empty array of non-?empty strings|array[^.]{0,160}(?:elements?|entries|items?)[^.]{0,100}non-?empty|non-?empty[^.]{0,80}(?:elements?|entries|items?)[^.]{0,120}string|each[^.]{0,120}non-?empty string/i,
    );
    expect(
      plan,
      "stale unqualified array-of-strings transcription must be gone",
    ).not.toMatch(/a non-empty array of strings(?![^.]{0,140}non-?empty)/i);
    expect(
      plan,
      "coordinator plan must document closed plan/goal/thread key shapes (unknown keys rejected)",
    ).toMatch(/closed|unknown keys?|reject(?:s|ed)? (?:an? )?(?:unknown|extra)|no extra keys|extra keys? (?:are )?(?:rejected|refused)/i);
    const hasClosedPlanShape = (name: RegExp): boolean =>
      windowsAround(plan, name, 400).some((window) =>
        /closed|unknown|extra key|reject|fails?|no other key/i.test(window.text),
      );
    expect(
      hasClosedPlanShape(/plan|top[- ]level/gi),
      "coordinator plan must state plan top-level keys are closed",
    ).toBe(true);
    expect(hasClosedPlanShape(/\bgoal\b/gi), "coordinator plan must state goal keys are closed").toBe(
      true,
    );
    expect(
      hasClosedPlanShape(/\bthreads?\b/gi),
      "coordinator plan must state thread keys are closed",
    ).toBe(true);
  });

  test("#786 agents/README documents the permissions frontmatter layer and actual top-level keys", () => {
    const readme = normalize(readRepo("agents/README.md"));

    expect(readme).not.toMatch(/exactly that proven shape/i);
    expect(readme).not.toMatch(/files? here use only\s+`?name`?\/`?description`?\/`?mode`?/i);

    const permissionsWindows = windowsAround(readme, /permissions/gi, 340);
    expect(permissionsWindows.length, "agents/README.md must document permissions").toBeGreaterThan(0);
    expect(
      permissionsWindows.some(
        (window) =>
          /allow/i.test(window.text) &&
          /deny/i.test(window.text) &&
          /(?:action|resource|effect|rule|triple)/i.test(window.text),
      ),
      "agents/README.md must document the permissions allow/deny rule list",
    ).toBe(true);

    const expectedByFile: Record<(typeof AGENT_FILES)[number], string[]> = {
      "coordinator.md": ["description", "mode", "name"],
      "worker.md": ["description", "mode", "name", "permissions"],
      "narrator.md": ["description", "mode", "name", "permissions"],
      "monitor.md": ["description", "mode", "name", "permissions"],
      "verifier.md": ["description", "mode", "name", "permissions"],
    };
    for (const file of AGENT_FILES) {
      const shape = inspectFrontmatterShape(readRepo(`agents/${file}`), `agents/${file}`);
      expect(
        [...shape.topLevelKeys].sort(),
        `agents/${file} actual frontmatter top-level keys`,
      ).toEqual(expectedByFile[file]);
      if (file === "coordinator.md") {
        expect(shape.permissionRuleCount, "coordinator.md has no permissions block").toBe(0);
      } else {
        expect(
          shape.permissionRuleCount,
          `agents/${file} must carry permission rules`,
        ).toBeGreaterThan(0);
        expect(shape.permissionEffects.has("deny"), `agents/${file} permission deny rule`).toBe(
          true,
        );
        expect(
          shape.permissionEffects.has("allow") || shape.permissionEffects.has("ask"),
          `agents/${file} permission allow/ask rules`,
        ).toBe(true);
      }
    }
  });

  test("#787 coordinator classifies [error] as host session-outcome notice, not operator numbers", () => {
    const coordinator = normalize(readRepo("agents/coordinator.md"));
    const monitor = normalize(readRepo("agents/monitor.md"));
    const worker = normalize(readRepo("agents/worker.md"));

    expect(coordinator).not.toMatch(
      /Declared allowances\/(?:`?\[quota\]`?\/)?`?\[error\]`?\s+posts\s+are\s+operator numbers/i,
    );
    expect(coordinator).not.toMatch(/Declared allowances\/`?\[quota\]`?\/`?\[error\]`?\s+posts/i);
    expect(coordinator).not.toMatch(
      /`?\[error\]`?[^.]{0,80}\b(?:posts?\s+are|is)\s+(?:an?\s+)?operator[- ]?(?:number|supplied|declared)|operator[- ]?(?:number|supplied|declared)[^.]{0,80}\b(?:posts?\s+are|is)\s+`?\[error\]`?/i,
    );

    const errorWindows = windowsAround(coordinator, /\[error\]/gi, 240);
    expect(errorWindows.length, "coordinator must describe [error] notices").toBeGreaterThan(0);
    expect(
      errorWindows.some(
        (window) =>
          /host/i.test(window.text) &&
          /session/i.test(window.text) &&
          /outcome/i.test(window.text) &&
          /not (?:an? )?operator|never (?:an? )?operator|not operator/i.test(window.text),
      ),
      "coordinator must describe [error] as a host session-outcome error notice, not an operator number",
    ).toBe(true);

    const allowedWindows = windowsAround(coordinator, /Declared allowances|\[quota\]/gi, 220);
    expect(
      allowedWindows.some(
        (window) =>
          /operator numbers?/i.test(window.text) &&
          /\[quota\]/i.test(window.text) &&
          !/\[quota\]`?\/`?\[error\]/i.test(window.text),
      ),
      "coordinator must keep declared allowances/[quota] as operator numbers",
    ).toBe(true);

    for (const [file, text] of [
      ["agents/coordinator.md", coordinator],
      ["agents/monitor.md", monitor],
      ["agents/worker.md", worker],
    ] as const) {
      expect(
        windowsAround(text, /\[error\]/gi, 240).some(
          (window) =>
            /host/i.test(window.text) &&
            /session/i.test(window.text) &&
            /outcome/i.test(window.text) &&
            /error/i.test(window.text),
        ),
        `${file} must consistently describe [error] as host session-outcome error`,
      ).toBe(true);
    }
  });

  test("#788 strict YAML frontmatter validates all five agents and preserves worker description", () => {
    // Validator behaviour on focused fixtures: quoted scalars and line
    // continuations accept ": ", plain scalars reject it.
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

    const parsedByFile = new Map<string, ParsedFrontmatter>();
    for (const file of AGENT_FILES) {
      const raw = readRepo(`agents/${file}`);
      let parsed: ParsedFrontmatter | null = null;
      let failure = "";
      try {
        parsed = parseAgentFrontmatter(raw, `agents/${file}`);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      expect(
        failure,
        `agents/${file} frontmatter must be strict YAML (${failure})`,
      ).toBe("");
      if (parsed !== null) parsedByFile.set(file, parsed);
    }

    const workerFrontmatter = parsedByFile.get("worker.md");
    expect(workerFrontmatter, "worker.md frontmatter must parse").toBeDefined();
    const workerDescription = workerFrontmatter?.scalars.get("description") ?? "";
    for (const wakeToken of ["@own-name", "@prefix", "@all", "@#channel"]) {
      expect(
        workerDescription,
        `worker description must preserve wake token ${wakeToken}`,
      ).toContain(wakeToken);
    }
    expect(workerDescription, "worker description must mention done reporting").toMatch(/done/i);
    expect(workerDescription, "worker description must mention @coordinator").toContain(
      "@coordinator",
    );
    expect(workerDescription, "worker description must mention reporting done").toMatch(/report/i);
  });

  test("#789 verifier documents worker done text mentions can wake its park", () => {
    const verifier = normalize(readRepo("agents/verifier.md"));

    expect(verifier).not.toMatch(/can never wake you/i);
    expect(verifier).not.toMatch(/that post alone never wakes you/i);
    expect(verifier).not.toMatch(/mentions only `?coordinator`? and can never wake/i);

    const doneWindows = windowsAround(verifier, /structured done|\[done\]/gi, 460);
    expect(doneWindows.length, "verifier must discuss worker structured done posts").toBeGreaterThan(0);
    expect(
      doneWindows.some(
        (window) =>
          /coordinator/i.test(window.text) &&
          /mentions?/i.test(window.text) &&
          /(?:free text|text token|@<[^>]+>|@[A-Za-z0-9_-]*(?:member|name|verifier)|@token|@mention)/i.test(
            window.text,
          ) &&
          /collect|pars|extract|merge|include|add/i.test(window.text) &&
          /wake/i.test(window.text),
      ),
      "verifier must state structured done mentions coordinator but free-text @member tokens are collected into mentions and can wake the verifier park",
    ).toBe(true);
    expect(
      windowsAround(verifier, /dispatch|trigger/gi, 240).some(
        (window) =>
          /coordinator/i.test(window.text) &&
          /(?:exact[- ]?(?:member[- ]?)?name|by (?:exact )?name|@<[^>]+>|exact[- ]name)/i.test(
            window.text,
          ) &&
          /\b(?:only|solely|exclusively)\b/i.test(window.text),
      ),
      "verifier must state only a coordinator exact-name dispatch is the trigger",
    ).toBe(true);
    expect(
      verifier,
      "verifier must state a worker [done] is not a dispatch/trigger",
    ).toMatch(
      /(?:worker(?:'s)?\s+(?:structured\s+)?(?:done|\[done\])|`?\[done\]`?)[^.]{0,180}not\s+(?:a\s+|your\s+)?(?:dispatch|trigger)|not\s+(?:a\s+|your\s+)?(?:dispatch|trigger)[^.]{0,180}(?:worker|\[done\])/i,
    );
  });

  test("#790 all-channel scope names only coordinator/narrator/monitor and excludes verifier", () => {
    for (const relativePath of EXTERNAL_SCOPE_FILES) {
      const text = normalize(readRepo(relativePath));
      expect(text, `${relativePath} must not claim bare 'standing roles all'`).not.toMatch(
        /standing roles all/i,
      );
      expect(
        text,
        `${relativePath} must not claim 'standing roles see every channel'`,
      ).not.toMatch(/standing roles see every channel/i);

      const scopeWindows = windowsAround(
        text,
        /all[- ]?channel|all channels|every channel|standing role/gi,
        340,
      );
      expect(
        scopeWindows.some(
          (window) =>
            /\bcoordinator\b/i.test(window.text) &&
            /\bnarrator\b/i.test(window.text) &&
            /\bmonitor\b/i.test(window.text) &&
            mentionsAllChannelShard(window.text, "narrator") &&
            mentionsAllChannelShard(window.text, "monitor") &&
            /all[- ]?channel|all channels|every channel/i.test(window.text) &&
            (/only|solely|exclusively|all[- ]?channel (?:roles?|members?) (?:are|is)|not all[- ]?channel/i.test(
              window.text,
            ) ||
              /verifier[^.]{0,120}(?:not|isn't|is not|never|doesn't|does not|only|excluded)/i.test(
                window.text,
              ) ||
              /(?:not|excluding|except)\s+`?verifier`?/i.test(window.text)),
          `${relativePath} must scope all-channel access to coordinator/narrator/monitor (incl narrator-N/monitor-N), excluding verifier`,
        ),
      ).toBe(true);
    }

    const verifier = normalize(readRepo("agents/verifier.md"));
    expect(
      verifier,
      "verifier.md must explicitly state verifier is not all-channel",
    ).toMatch(
      /(?:verifier|you)[^.]{0,140}(?:not|isn't|is not|aren't|never)[^.]{0,80}all[- ]?channel|not (?:an? )?all[- ]?channel[^.]{0,120}(?:verifier|role|member)/i,
    );
    expect(
      verifier,
      "verifier.md must state default view is main + subscriptions unless channel:'*'",
    ).toMatch(
      /(?:default|without `channel`|omitted|omitting)[^.]{0,240}`?main`?\s*\+\s*`?subscriptions?`?/i,
    );
    expect(verifier, "verifier.md must preserve the wildcard channel contract").toMatch(
      /`?channel`?\s*(?::|=)\s*`?"\*"`?|`?"\*"`?[^.]{0,50}(?:all channels|every channel)/i,
    );

    for (const relativePath of INSTALLED_PROMPTS) {
      const text = normalize(readRepo(relativePath));
      expect(text, `${relativePath} must preserve 'member annotates wakes'`).toContain(
        "`member` annotates `wakes`",
      );
      expect(
        text,
        `${relativePath} must preserve the member board_read view contract`,
      ).toMatch(
        /without `channel`[^.]{0,140}(?:selects|view|own view)|`main`\s*\+\s*subscriptions/,
      );
      expect(text, `${relativePath} must preserve main+subscriptions default view`).toMatch(
        /`?main`?\s*\+\s*`?subscriptions?`?/,
      );
      expect(text, `${relativePath} must preserve the wildcard channel contract`).toMatch(
        /`?"\*"`?\s*(?:all|every channel)/i,
      );
    }
  });

  test("#791 coordinator and worker document the @all ack breaker and coordinator step 8 warns budget", () => {
    const coordinator = normalize(readRepo("agents/coordinator.md"));
    const worker = normalize(readRepo("agents/worker.md"));

    for (const [relativePath, text] of [
      ["agents/coordinator.md", coordinator],
      ["agents/worker.md", worker],
    ] as const) {
      expect(text, `${relativePath} must mention breaker`).toMatch(/breaker/i);
      expect(text, `${relativePath} must mention all-ack-loop`).toContain("all-ack-loop");
      expect(text, `${relativePath} must document headSeq skipping suppressed posts`).toMatch(
        /headSeq/i,
      );

      const breakerContext = windowsAround(text, /all-ack-loop|breaker/gi, 1100)
        .map((window) => window.text)
        .join(" ");
      expect(
        breakerContext,
        `${relativePath} must document the 3-consecutive budget`,
      ).toMatch(/(?:\b3\b|three)\s+consecutive|consecutive[^.]{0,100}(?:\b3\b|three)/i);
      expect(
        breakerContext,
        `${relativePath} must document @all-only wake episodes`,
      ).toMatch(/@all`?[- ]?only|only[^.]{0,100}@all/i);
      expect(
        breakerContext,
        `${relativePath} must document identical-repeat dedupe`,
      ).toMatch(/dedup|duplicate|identical/i);
      expect(
        breakerContext,
        `${relativePath} must document suppression as timeout`,
      ).toMatch(/suppress|suppresses|suppressed|ignored|not delivered/i);
      expect(breakerContext, `${relativePath} must document timeout outcome`).toMatch(/timeout/i);
      expect(
        breakerContext,
        `${relativePath} must document headSeq skipping suppressed episodes`,
      ).toMatch(/(?:skip\w*|past|scan\w*|cursor|advance\w*)[^.]{0,120}headSeq|headSeq[^.]{0,120}(?:skip\w*|past|scan\w*|cursor|advance\w*)/i);
      expect(
        breakerContext,
        `${relativePath} must document direct/channel/any-post reset`,
      ).toMatch(/reset|breaks? the|clears?/i);
      expect(
        breakerContext,
        `${relativePath} must name the resetting wake kinds`,
      ).toMatch(/direct|channel|any[- ]post|mentionsOnly/i);
    }

    const step8 = sectionBetween(
      coordinator,
      "8. **Re-wake",
      "9. Workspace modes",
      "coordinator step 8",
    );
    expect(step8, "step 8 must not recommend bare @all acknowledgement as harmless").not.toMatch(
      /use `@all` or no post/i,
    );
    expect(step8, "step 8 must prefer no post for acknowledgements").toMatch(/no post/i);
    expect(
      step8,
      "step 8 must warn that @all acknowledgements consume the ack-loop budget/breaker",
    ).toMatch(
      /@all[^.]{0,220}(?:budget|breaker|limit|three|3 consecutive|warn)|(?:budget|breaker|limit|warn)[^.]{0,220}@all/i,
    );
  });

  test("#765 coordinator swarm_add partial failure keeps unbound member and removes session on depth/bind failure", () => {
    const coordinator = normalize(readRepo("agents/coordinator.md"));
    const block = sectionBetween(
      coordinator,
      "`teamwork_swarm_add` —",
      "`teamwork_swarm_status` —",
      "coordinator swarm_add block",
    );

    expect(block).not.toMatch(/leaves member and session in place/i);
    expect(block).not.toMatch(/member and session in place/i);
    expect(block).not.toMatch(/\(they remain; no rollback\)/i);

    expect(block, "swarm_add block must document unbound member record").toMatch(/unbound/i);
    expect(
      windowsAround(block, /member/gi, 180).some(
        (window) =>
          /(?:remains?|persists?|stays?|kept|retained|survives?)/i.test(window.text) &&
          /unbound|record|retry/i.test(window.text),
      ),
      "swarm_add block must state the member record remains (unbound) for retry",
    ).toBe(true);
    expect(block, "swarm_add retry must keep same-name/brief resume contract").toMatch(
      /retry[^.]{0,220}(?:same name\/brief|(?:same|identical|matching)\s+name[^.]{0,60}brief)/i,
    );
    expect(block).toMatch(/retry[^.]{0,260}resume|resume[^.]{0,260}retry/i);

    const sessionRemovalNear = (keyword: RegExp): boolean =>
      windowsAround(block, keyword, 280).some(
        (window) =>
          /(?:remov|discard|delet)/i.test(window.text) &&
          /session/i.test(window.text) &&
          /(?:fail|failure|failed|error)/i.test(window.text),
      );
    expect(
      sessionRemovalNear(/depth/i),
      "swarm_add must state depth-persistence (#557) failure removes the just-created session",
    ).toBe(true);
    expect(
      sessionRemovalNear(/\bbind\b/i),
      "swarm_add must state bind-step (#562) failure removes the just-created session",
    ).toBe(true);

    expect(
      block,
      "stale claim that a session remains only after bind/prompt succeeds must be gone",
    ).not.toMatch(/session remains only after bind\/prompt succeeds/i);
    expect(
      windowsAround(block, /\bbound\b|\bbinding\b/gi, 360).some(
        (window) =>
          /(?:once|after|when)[^.]{0,80}bind/i.test(window.text) &&
          /(?:board[- ]?post|prompt)/i.test(window.text) &&
          /fail/i.test(window.text) &&
          /session/i.test(window.text) &&
          /(?:remains?|stays?|kept|survives?|exists?|in place)/i.test(window.text) &&
          /retry/i.test(window.text),
      ),
      "swarm_add must state that once binding succeeds, a later board-post or prompt failure leaves the bound member and its session in place for retry",
    ).toBe(true);
  });
});
