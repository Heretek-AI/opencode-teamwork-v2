#!/usr/bin/env bun
/**
 * Regenerate the embedded agent definitions in `src/plugin/embedded-agents.ts`
 * from the shipped `agents/*.md` files so the plugin can register the same
 * agents at runtime through OpenCode's `agent.transform` API.
 *
 * #1398: the generated definitions live in a dedicated sibling module (packed
 * and bundled by scripts/build.mjs into the single-file plugin artifact) so
 * src/plugin/index.ts stays readable instead of carrying one ~80KB line.
 *
 * The agent Markdown files remain the single source of truth. Run this script
 * after editing any of them:
 *
 *   bun scripts/sync-agent-prompts.ts
 *
 * `--check` exits 1 when the generated block is stale (used by unit tests and
 * CI), without writing anything.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const AGENTS_DIR = join(ROOT, "agents");
const TARGET = join(ROOT, "src", "plugin", "embedded-agents.ts");
const BEGIN_MARKER = "// BEGIN GENERATED EMBEDDED AGENTS (scripts/sync-agent-prompts.ts)";
const END_MARKER = "// END GENERATED EMBEDDED AGENTS";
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
  "teamwork-optimizer-victory-auditor.md",
  "teamwork-document-victory-auditor.md",
  "teamwork-dependency.md",
  "teamwork-explorer.md",
  "teamwork-worker.md",
] as const;

type AgentMode = "primary" | "subagent" | "all";
type AgentEffect = "allow" | "deny" | "ask";

interface AgentPermission {
  action: string;
  resource: string;
  effect: AgentEffect;
}

interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  mode: AgentMode;
  system: string;
  permissions: AgentPermission[];
}

interface FrontmatterState {
  fields: Map<string, string>;
  permissions: AgentPermission[];
  currentPermission: Partial<AgentPermission> | null;
  inPermissions: boolean;
}

const MODES: ReadonlySet<string> = new Set(["primary", "subagent", "all"]);
const EFFECTS: ReadonlySet<string> = new Set(["allow", "deny", "ask"]);
const PERMISSION_KEYS: ReadonlySet<string> = new Set(["action", "resource", "effect"]);

function unquoteScalar(raw: string, context: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new Error(`${context}: unterminated double-quoted scalar`);
    }
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "string") {
      throw new TypeError(`${context}: quoted scalar must decode to a string`);
    }
    return parsed;
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new Error(`${context}: unterminated single-quoted scalar`);
    }
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

function splitKeyValue(line: string, context: string): [string, string] {
  const colon = line.indexOf(":");
  if (colon <= 0) {
    throw new Error(`${context}: expected 'key: value', got ${JSON.stringify(line)}`);
  }
  const key = line.slice(0, colon).trim();
  if (key === "") throw new Error(`${context}: empty key`);
  return [key, line.slice(colon + 1)];
}

function flushPermission(state: FrontmatterState, context: string): void {
  const rule = state.currentPermission;
  if (rule === null) return;
  const { action, resource, effect } = rule;
  if (action === undefined || resource === undefined || effect === undefined) {
    throw new Error(`${context}: incomplete permission rule ${JSON.stringify(rule)}`);
  }
  if (!EFFECTS.has(effect)) {
    throw new Error(`${context}: invalid permission effect ${JSON.stringify(effect)}`);
  }
  state.permissions.push({ action, resource, effect: effect as AgentEffect });
  state.currentPermission = null;
}

function permissionFieldValue(
  rule: Partial<AgentPermission>,
  key: string,
): string | undefined {
  switch (key) {
    case "action":
      return rule.action;
    case "resource":
      return rule.resource;
    case "effect":
      return rule.effect;
    default:
      return undefined;
  }
}

function assignPermissionField(
  rule: Partial<AgentPermission>,
  key: string,
  value: string,
  context: string,
): Partial<AgentPermission> {
  if (!PERMISSION_KEYS.has(key)) {
    throw new Error(`${context}: unknown permission field ${JSON.stringify(key)}`);
  }
  if (permissionFieldValue(rule, key) !== undefined) {
    throw new Error(`${context}: duplicate permission field ${JSON.stringify(key)}`);
  }
  switch (key) {
    case "action":
      return { ...rule, action: value };
    case "resource":
      return { ...rule, resource: value };
    default:
      return { ...rule, effect: value as AgentEffect };
  }
}

function parseListPermissionLine(
  state: FrontmatterState,
  line: string,
  context: string,
): void {
  if (!state.inPermissions) {
    throw new Error(`${context}: list item outside permissions`);
  }
  flushPermission(state, context);
  const [key, value] = splitKeyValue(line.slice(4), context);
  state.currentPermission = assignPermissionField(
    {},
    key,
    unquoteScalar(value, context),
    context,
  );
}

function parseIndentedPermissionLine(
  state: FrontmatterState,
  line: string,
  context: string,
): void {
  if (!state.inPermissions || state.currentPermission === null) {
    throw new Error(`${context}: indented field outside a permission rule`);
  }
  const [key, value] = splitKeyValue(line.trim(), context);
  state.currentPermission = assignPermissionField(
    state.currentPermission,
    key,
    unquoteScalar(value, context),
    context,
  );
}

function parseTopLevelFieldLine(
  state: FrontmatterState,
  line: string,
  context: string,
): void {
  flushPermission(state, context);
  state.inPermissions = false;
  const [key, value] = splitKeyValue(line, context);
  if (key !== "name" && key !== "description" && key !== "mode") {
    throw new Error(`${context}: unknown frontmatter key ${JSON.stringify(key)}`);
  }
  if (state.fields.has(key)) {
    throw new Error(`${context}: duplicate frontmatter key ${JSON.stringify(key)}`);
  }
  state.fields.set(key, unquoteScalar(value, context));
}

function consumeFrontmatterLine(
  state: FrontmatterState,
  line: string,
  context: string,
): void {
  if (line === "" || line.trimStart().startsWith("#")) return;
  if (line.startsWith("permissions:")) {
    if (line.slice("permissions:".length).trim() !== "") {
      throw new Error(`${context}: permissions must be a block list`);
    }
    state.inPermissions = true;
    return;
  }
  if (line.startsWith("  - ")) {
    parseListPermissionLine(state, line, context);
    return;
  }
  if (line.startsWith("    ")) {
    parseIndentedPermissionLine(state, line, context);
    return;
  }
  if (line.startsWith(" ")) {
    throw new Error(`${context}: unexpected indented line ${JSON.stringify(line)}`);
  }
  parseTopLevelFieldLine(state, line, context);
}

function parseFrontmatter(
  file: string,
  frontmatter: string[],
): { fields: Map<string, string>; permissions: AgentPermission[] } {
  const state: FrontmatterState = {
    fields: new Map(),
    permissions: [],
    currentPermission: null,
    inPermissions: false,
  };
  const context = `${file}: frontmatter`;
  for (const line of frontmatter) {
    consumeFrontmatterLine(state, line, context);
  }
  flushPermission(state, context);
  return { fields: state.fields, permissions: state.permissions };
}

function parseMode(file: string, mode: string | undefined): AgentMode {
  if (mode === undefined || !MODES.has(mode)) {
    throw new Error(`${file}: frontmatter mode must be primary, subagent, or all`);
  }
  return mode as AgentMode;
}

function parseAgentMarkdown(file: string, raw: string): AgentDefinition {
  const lines = raw.split(/\r?\n/);
  if (lines[0] !== "---") {
    throw new Error(`${file}: frontmatter must start with ---`);
  }
  const closing = lines.indexOf("---", 1);
  if (closing === -1) {
    throw new Error(`${file}: frontmatter missing closing ---`);
  }
  const system = lines.slice(closing + 1).join("\n").trim();
  if (system === "") throw new Error(`${file}: agent body must not be empty`);
  const { fields, permissions } = parseFrontmatter(file, lines.slice(1, closing));
  const name = fields.get("name") ?? file.replace(/\.md$/, "");
  const description = fields.get("description");
  if (description === undefined || description === "") {
    throw new Error(`${file}: frontmatter description is required`);
  }
  return {
    id: name,
    name,
    description,
    mode: parseMode(file, fields.get("mode")),
    system,
    permissions,
  };
}

const FILE_HEADER = `/**
 * Generated embedded agent definitions (#1398 split from src/plugin/index.ts).
 * Source of truth: agents/*.md. Regenerate with:
 *   bun scripts/sync-agent-prompts.ts
 */
export type EmbeddedAgentMode = "primary" | "subagent" | "all";
export type EmbeddedAgentEffect = "allow" | "deny" | "ask";

export interface EmbeddedAgentPermission {
  readonly action: string;
  readonly resource: string;
  readonly effect: EmbeddedAgentEffect;
}

export interface EmbeddedAgentDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly mode: EmbeddedAgentMode;
  readonly system: string;
  readonly permissions: readonly EmbeddedAgentPermission[];
}
`;

function renderBlock(agents: readonly AgentDefinition[]): string {
  // Pretty-printed multiple lines (no 80KB single generated line, #1398).
  const formatted = JSON.stringify(agents, null, 2);
  return [
    BEGIN_MARKER,
    `export const EMBEDDED_AGENT_DEFINITIONS: readonly EmbeddedAgentDefinition[] = ${formatted};`,
    END_MARKER,
  ].join("\n");
}

function renderFile(agents: readonly AgentDefinition[]): string {
  return `${FILE_HEADER}\n${renderBlock(agents)}\n`;
}

function loadDefinitions(): AgentDefinition[] {
  const definitions: AgentDefinition[] = [];
  for (const file of AGENT_FILES) {
    const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
    definitions.push(parseAgentMarkdown(file, raw));
  }
  for (const [index, definition] of definitions.entries()) {
    const expectedId = AGENT_FILES[index]?.replace(/\.md$/, "");
    if (definition.id !== expectedId) {
      throw new Error(
        `agents/${AGENT_FILES[index]}: frontmatter name ${JSON.stringify(definition.id)} must match filename id ${JSON.stringify(expectedId)}`,
      );
    }
  }
  return definitions;
}

const definitions = loadDefinitions();
const updated = renderFile(definitions);
let current = "";
try {
  current = readFileSync(TARGET, "utf8");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (!process.argv.includes("--check")) {
    writeFileSync(TARGET, updated, "utf8");
    console.log(`sync-agent-prompts: wrote ${TARGET} (${definitions.length} agents)`);
    process.exit(0);
  }
  console.error(`sync-agent-prompts: cannot read ${TARGET}: ${message}`);
  process.exit(1);
}

if (process.argv.includes("--check")) {
  if (updated !== current) {
    console.error(
      "sync-agent-prompts: src/plugin/embedded-agents.ts is stale; run `bun scripts/sync-agent-prompts.ts`",
    );
    process.exit(1);
  }
  console.log("sync-agent-prompts: ok");
} else {
  writeFileSync(TARGET, updated, "utf8");
  console.log(`sync-agent-prompts: wrote ${TARGET} (${definitions.length} agents)`);
}
