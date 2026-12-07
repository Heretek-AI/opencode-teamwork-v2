// test-catalog — the 1.0.0 tool contract the model actually sees.
//
// OpenCode's effective tool id is
//   options.namespace ? namespace + "_" + name : name
// (packages/core/src/tool/runtime.ts). A registration that forgets
// options.namespace is called `run`, `peer`, … while every prompt calls
// `teamwork_run`, `teamwork_peer`, …; nothing else in the suite would notice.
//
// This test registers the real 1.0.0 tool set through the same effective-name
// shim the other tests use and asserts:
//   * exactly the 4 bridge teamwork_* ids, no bare-name registration;
//   * options.namespace === "teamwork" and options.codemode === false;
//   * every input schema is the strict Standard-Schema wrapper (ADR 0019), its
//     model-facing JSON Schema is still an object schema, and every keyword it
//     uses is in the validator's supported set;
//   * every teamwork_* token referenced by the remaining agents/team/**/*.md
//     and the single command template resolves to a registered id;
//   * the permission hook's `resources` contract: a resource object carries a
//     single path key, and a multi-key object is validated on EVERY path-like
//     value (an outside path is denied, never silently widened by a legit
//     first key).
//
// It also pins the version contract: the root and vendored plugin versions stay
// in lockstep and the optional @opencode/plugin peer is declared.

import { registerRunTool } from "../plugins/opencode-teamwork/tools/run.ts"
import { registerPeerTool } from "../plugins/opencode-teamwork/tools/peer.ts"
import { registerWorktreeTool } from "../plugins/opencode-teamwork/tools/worktree.ts"
import { registerCostTool } from "../plugins/opencode-teamwork/tools/cost.ts"
import { registerPermissionHooks } from "../plugins/opencode-teamwork/permissions.ts"
import { createRun } from "../plugins/opencode-teamwork/run-store.ts"
import { COMMANDS } from "../plugins/opencode-teamwork/index.ts"
import { SUPPORTED_KEYWORDS, isStrictInput, strictInput } from "../plugins/opencode-teamwork/tool-schema.mjs"
import { effectiveToolName } from "./tool-registry.mjs"
import { compareStrings as cmp } from "./test-helpers.mjs"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import assert from "node:assert"

const ROOT = fileURLToPath(new URL("../", import.meta.url))

// The 1.0.0 gap-bridge tools, listed explicitly so an accidental removal or a
// new tool both fail until the contract (and the prompt references) are updated.
const EXPECTED_TOOLS = new Set(["teamwork_run", "teamwork_peer", "teamwork_worktree", "teamwork_cost"])

const registered = new Map()
{
  // Exactly the 4 tools, registered in one transform with the shared editor —
  // the same shape `index.ts` uses.
  const editor = {
    namespace: () => {},
    add: (tool) => registered.set(effectiveToolName(tool), tool),
  }
  registerRunTool(editor, { root: ROOT })
  registerPeerTool(editor, { root: ROOT })
  registerWorktreeTool(editor, { root: ROOT })
  registerCostTool(editor, { root: ROOT, ctx: undefined })
}

const ids = [...registered.keys()].sort(cmp)
assert.deepStrictEqual(
  ids,
  [...EXPECTED_TOOLS].sort(cmp),
  `the registered teamwork_* ids drifted.\nregistered: ${ids.join(", ")}\nexpected:   ${[...EXPECTED_TOOLS].sort(cmp).join(", ")}`,
)

// Exactly one slash command: /teamwork.
assert.equal(COMMANDS.length, 1, `expected exactly 1 command, found ${COMMANDS.length}`)
assert.equal(COMMANDS[0].name, "teamwork", `the single command must be /teamwork`)
assert.match(COMMANDS[0].template, /\$ARGUMENTS/, "/teamwork must consume $ARGUMENTS")

// The validator enforces exactly this subset; a schema using anything else
// must fail registration rather than be silently under-validated. Walk the
// model-facing schema independently of `strictInput`'s own assertion so a
// keyword the wrapper forgot to reject is still caught here.
function assertSupportedKeywords(schema, id, path = id) {
  assert(schema && typeof schema === "object" && !Array.isArray(schema), `${path}: schema must be an object`)
  for (const key of Object.keys(schema)) {
    assert(SUPPORTED_KEYWORDS.includes(key), `${path}: unsupported schema keyword "${key}" (ADR 0019)`)
  }
  if (schema.properties) {
    for (const [name, child] of Object.entries(schema.properties)) assertSupportedKeywords(child, id, `${path}.${name}`)
  }
  if (schema.items) assertSupportedKeywords(schema.items, id, `${path}[]`)
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    assertSupportedKeywords(schema.additionalProperties, id, `${path}.*`)
  }
  for (const [index, child] of (schema.anyOf ?? []).entries()) {
    assertSupportedKeywords(child, id, `${path}.anyOf[${index}]`)
  }
}

for (const [id, tool] of registered) {
  assert(id.startsWith("teamwork_"), `bare-name registration "${id}" — add options.namespace`)
  assert.deepStrictEqual(
    tool.options,
    { namespace: "teamwork", codemode: { pinned: true } },
    `${id} must declare options {namespace:"teamwork", codemode:{pinned:true}}`,
  )
  assert(isStrictInput(tool.input), `${id} input must be wrapped in strictInput (ADR 0019)`)
  const jsonSchema = tool.input["~standard"].jsonSchema.input({ target: "draft-2020-12" })
  assert(jsonSchema?.type === "object", `${id} must expose an object input schema to the model`)
  assert.strictEqual(jsonSchema.additionalProperties, false, `${id} root object must reject unknown properties`)
  assertSupportedKeywords(jsonSchema, id)
}

// The guard itself must be able to fail: unsupported constructs (format, $ref,
// oneOf) are refused loudly at registration time, not treated as annotations.
for (const { label, candidate, pattern } of [
  { label: "format", candidate: { type: "object", properties: { x: { type: "string", format: "email" } }, additionalProperties: false }, pattern: /unsupported keyword "format"/ },
  { label: "$ref", candidate: { type: "object", properties: { x: { $ref: "#/$defs/x" } }, additionalProperties: false }, pattern: /unsupported keyword "\$ref"/ },
  { label: "oneOf", candidate: { type: "object", oneOf: [{ type: "object", properties: {}, additionalProperties: false }] }, pattern: /unsupported keyword "oneOf"/ },
]) {
  let refused = false
  try {
    strictInput(candidate)
  } catch (error) {
    refused = pattern.test(String(error?.message))
  }
  assert(refused, `strictInput must refuse unsupported construct (${label})`)
}

function markdownFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...markdownFiles(path))
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path)
  }
  return files
}

function toolTokens(text) {
  const tokens = []
  for (const match of text.matchAll(/\bteamwork_[a-z0-9_]+/g)) {
    const index = match.index ?? 0
    // ~/teamwork_projects/{name} is a filesystem path, not a tool.
    if (text[index - 1] === "/" || text[index - 1] === "\\") continue
    tokens.push(match[0])
  }
  return tokens
}

// Only the 1.0.0 roster agents and the single command template are scanned:
// the v0.x engine prompts were deleted in M5.
const sources = [
  ...markdownFiles(join(ROOT, "agents", "team")).map((file) => ({
    label: file.slice(ROOT.length),
    text: readFileSync(file, "utf8"),
  })),
  ...COMMANDS.map((command) => ({ label: `command ${command.name}`, text: command.template })),
]

const referenced = new Map()
for (const source of sources) {
  for (const token of toolTokens(source.text)) {
    if (!referenced.has(token)) referenced.set(token, source.label)
  }
}

assert(referenced.size > 0, "the prompts must reference at least one teamwork_* tool")
for (const [token, label] of referenced) {
  assert(EXPECTED_TOOLS.has(token), `${label} references ${token}, but no such tool is registered`)
}

// Permission-event `resources` contract: one path key per resource object, and
// a multi-key object validates EVERY path-like value — an outside path is
// denied rather than silently widened by a legitimate first key.
{
  const xdg = mkdtempSync(join(tmpdir(), "teamwork-catalog-xdg-"))
  const prevXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = xdg
  try {
    const fakeRoot = mkdtempSync(join(tmpdir(), "teamwork-catalog-root-"))
    const ref = createRun(fakeRoot, "catalog resources contract")
    const seen = []
    await registerPermissionHooks({ permission: { hook: (name, fn) => seen.push({ name, fn }) } }, () => [
      ref.runDir,
    ])
    assert.equal(seen.length, 1)
    assert.equal(seen[0].name, "evaluate")
    const evaluate = async (agent, action, resources) => {
      const ev = { sessionID: "ses_catalog", agent, action, resources }
      await seen[0].fn(ev)
      return ev
    }

    const legit = join(ref.runDir, "SPEC.md")
    const alsoLegit = join(ref.runDir, "TARGET_SPEC.json")
    const outside = join(fakeRoot, "evil.txt")

    const single = await evaluate("team/spec-miner", "edit", [legit])
    assert.notEqual(single.effect, "deny", "a single legitimate path key must be allowed")

    const mixed = await evaluate("team/spec-miner", "edit", [{ path: legit, uri: outside }])
    assert.equal(mixed.effect, "deny", "a multi-key object with an outside path must be denied")

    const mixedReversed = await evaluate("team/spec-miner", "edit", [{ path: outside, uri: legit }])
    assert.equal(mixedReversed.effect, "deny", "key order must not smuggle an outside path past the guard")

    const bothLegit = await evaluate("team/spec-miner", "edit", [{ path: legit, uri: alsoLegit }])
    assert.notEqual(bothLegit.effect, "deny", "a multi-key object with every path inside the run dir is allowed")
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = prevXdg
    rmSync(xdg, { recursive: true, force: true })
  }
}

const rootPackage = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const pluginPackage = JSON.parse(readFileSync(join(ROOT, "plugins", "opencode-teamwork", "package.json"), "utf8"))
assert.strictEqual(pluginPackage.version, rootPackage.version, "the vendored plugin package must track the root version")
assert.strictEqual(rootPackage.peerDependencies?.["@opencode/plugin"], "^2.4", "the optional peer window must be ^2.4")
assert.strictEqual(
  rootPackage.peerDependenciesMeta?.["@opencode/plugin"]?.optional,
  true,
  "the @opencode/plugin peer must stay optional (dependency-free installs)",
)

// The published package stays dependency-free: all harness dependencies live in
// tests/runtime/package.json, and tests/ is excluded from the tarball by
// omission. The CI packaging guard checks the actual pack listing too.
const dependencies = rootPackage.dependencies ?? {}
assert.strictEqual(Object.keys(dependencies).length, 0, "the root package must declare no runtime dependencies")
const files = rootPackage.files ?? []
assert(
  !files.some((entry) => entry === "tests" || entry.startsWith("tests/")),
  "tests/ must never be listed in package.json files",
)

console.log(
  `✓ test-catalog passed: ${ids.length} teamwork_* tools, namespace/codemode/strict-input contract, ${referenced.size} prompt token(s) all resolve, resources contract pinned, version ${rootPackage.version}`,
)
