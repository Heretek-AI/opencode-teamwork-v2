#!/usr/bin/env bun
/**
 * Regenerate `src/plugin/embedded-agents.ts` from the five shipped
 * `agents/*.md` definitions so the plugin can register the same agents at
 * runtime through OpenCode's `agent.transform` API.
 *
 * The agent Markdown files remain the single source of truth. Run this
 * script after editing any of them:
 *
 *   bun scripts/sync-agent-prompts.ts
 *
 * `--check` exits 1 when the generated file is stale (used by unit tests and
 * CI), without writing anything.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const AGENTS_DIR = join(ROOT, "agents");
const OUTPUT = join(ROOT, "src", "plugin", "embedded-agents.ts");
const AGENT_FILES = [
  "coordinator.md",
  "worker.md",
  "narrator.md",
  "monitor.md",
  "verifier.md",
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

const MODES: ReadonlySet<string> = new Set(["primary", "subagent", "all"]);
const EFFECTS: ReadonlySet<string> = new Set(["allow", "deny", "ask"]);

function unquoteScalar(raw: string, context: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new Error(`${context}: unterminated double-quoted scalar`);
    }
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "string") {
      throw new Error(`${context}: quoted scalar must decode to a string`);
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
  const value = line.slice(colon + 1);
  if (key === "") throw new Error(`${context}: empty key`);
  return [key, value];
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
  const frontmatter = lines.slice(1, closing);
  const system = lines.slice(closing + 1).join("\n").trim();
  if (system === "") throw new Error(`${file}: agent body must not be empty`);

  const fields = new Map<string, string>();
  const permissions: AgentPermission[] = [];
  let currentPermission: Partial<AgentPermission> | null = null;
  let inPermissions = false;

  const flushPermission = (context: string): void => {
    if (currentPermission === null) return;
    const { action, resource, effect } = currentPermission;
    if (action === undefined || resource === undefined || effect === undefined) {
      throw new Error(`${context}: incomplete permission rule ${JSON.stringify(currentPermission)}`);
    }
    if (!EFFECTS.has(effect)) {
      throw new Error(`${context}: invalid permission effect ${JSON.stringify(effect)}`);
    }
    permissions.push({ action, resource, effect: effect as AgentEffect });
    currentPermission = null;
  };

  for (const line of frontmatter) {
    const context = `${file}: frontmatter`;
    if (line === "" || line.trimStart().startsWith("#")) continue;
    if (line.startsWith("permissions:")) {
      if (line.slice("permissions:".length).trim() !== "") {
        throw new Error(`${context}: permissions must be a block list`);
      }
      inPermissions = true;
      continue;
    }
    if (line.startsWith("  - ")) {
      if (!inPermissions) throw new Error(`${context}: list item outside permissions`);
      flushPermission(context);
      const [key, value] = splitKeyValue(line.slice(4), context);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${context}: unknown permission field ${JSON.stringify(key)}`);
      }
      const parsedValue = unquoteScalar(value, context);
      currentPermission =
        key === "action"
          ? { action: parsedValue }
          : key === "resource"
            ? { resource: parsedValue }
            : { effect: parsedValue as AgentEffect };
      continue;
    }
    if (line.startsWith("    ")) {
      if (!inPermissions || currentPermission === null) {
        throw new Error(`${context}: indented field outside a permission rule`);
      }
      const [key, value] = splitKeyValue(line.trim(), context);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${context}: unknown permission field ${JSON.stringify(key)}`);
      }
      if (currentPermission[key] !== undefined) {
        throw new Error(`${context}: duplicate permission field ${JSON.stringify(key)}`);
      }
      const parsedValue = unquoteScalar(value, context);
      if (key === "action") currentPermission.action = parsedValue;
      else if (key === "resource") currentPermission.resource = parsedValue;
      else currentPermission.effect = parsedValue as AgentEffect;
      continue;
    }
    if (line.startsWith(" ")) {
      throw new Error(`${context}: unexpected indented line ${JSON.stringify(line)}`);
    }
    flushPermission(context);
    inPermissions = false;
    const [key, value] = splitKeyValue(line, context);
    if (key !== "name" && key !== "description" && key !== "mode") {
      throw new Error(`${context}: unknown frontmatter key ${JSON.stringify(key)}`);
    }
    if (fields.has(key)) throw new Error(`${context}: duplicate frontmatter key ${JSON.stringify(key)}`);
    fields.set(key, unquoteScalar(value, context));
  }
  flushPermission(`${file}: frontmatter`);

  const name = fields.get("name") ?? file.replace(/\.md$/, "");
  const description = fields.get("description");
  const mode = fields.get("mode");
  if (description === undefined || description === "") {
    throw new Error(`${file}: frontmatter description is required`);
  }
  if (mode === undefined || !MODES.has(mode)) {
    throw new Error(`${file}: frontmatter mode must be primary, subagent, or all`);
  }
  return {
    id: name,
    name,
    description,
    mode: mode as AgentMode,
    system,
    permissions,
  };
}

function render(agents: readonly AgentDefinition[]): string {
  return `// Generated by scripts/sync-agent-prompts.ts from agents/*.md.
// Do not edit by hand: edit the agent Markdown files and run
// \`bun scripts/sync-agent-prompts.ts\`.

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

export const EMBEDDED_AGENT_DEFINITIONS: readonly EmbeddedAgentDefinition[] = ${JSON.stringify(
    agents,
    null,
    2,
  )};
`;
}

const definitions: AgentDefinition[] = [];
for (const file of AGENT_FILES) {
  const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
  definitions.push(parseAgentMarkdown(file, raw));
}
const expectedIds = AGENT_FILES.map((file) => file.replace(/\.md$/, ""));
for (const [index, definition] of definitions.entries()) {
  if (definition.id !== expectedIds[index]) {
    throw new Error(
      `agents/${AGENT_FILES[index]}: frontmatter name ${JSON.stringify(definition.id)} must match filename id ${JSON.stringify(expectedIds[index])}`,
    );
  }
}

const content = render(definitions);
const check = process.argv.includes("--check");
if (check) {
  let current = "";
  try {
    current = readFileSync(OUTPUT, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`sync-agent-prompts: cannot read ${OUTPUT}: ${message}`);
    process.exit(1);
  }
  if (current !== content) {
    console.error(
      "sync-agent-prompts: src/plugin/embedded-agents.ts is stale; run `bun scripts/sync-agent-prompts.ts`",
    );
    process.exit(1);
  }
  console.log("sync-agent-prompts: ok");
} else {
  writeFileSync(OUTPUT, content, "utf8");
  console.log(`sync-agent-prompts: wrote ${OUTPUT} (${definitions.length} agents)`);
}
