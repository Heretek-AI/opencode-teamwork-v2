// test-cost — verifies session-tree cost aggregation and the manual addUsd
// fallback for the 1.0.0 `teamwork_cost` tool (tools/cost.ts).
//
// Hermeticity: the tree-aggregation assertions run against a synthetic
// OpenCode database created in this test and selected through OPENCODE_DB (the
// same override the CLI honours). HOME/XDG_DATA_HOME/XDG_STATE_HOME are
// redirected to temp directories, so the developer's real database, service
// registration, or run store is never read or written.
//
// The fixture tree is root -> child -> grandchild. Spend must reach 1% of the
// default $20 budget because the cost tool floors the percentage.
import assert from "node:assert"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import {
  getOpencodeDbPath,
  registerCostTool,
  readSessionTreeUsage,
} from "../plugins/opencode-teamwork/tools/cost.ts"
import { registerRunTool } from "../plugins/opencode-teamwork/tools/run.ts"
import { projectKey, teamworkDataDir } from "../plugins/opencode-teamwork/run-store.ts"
import { resolveTrustedExecutable } from "../lib/exec-path.mjs"
import { registerTool } from "./tool-registry.mjs"

const base = mkdtempSync(join(tmpdir(), "teamwork-cost-"))
const repo = join(base, "repo")
const xdg = join(base, "xdg")
const home = join(base, "home")
const state = join(base, "state")
for (const dir of [repo, home, state]) mkdirSync(dir, { recursive: true })

const dbPath = join(base, "opencode-test.db")
const ROOT = "ses_cost_root"
const CHILD = "ses_cost_child"
const GRANDCHILD = "ses_cost_grandchild"
const EXPECTED_SPENT = 0.65
const DEFAULT_BUDGET = 20

const savedEnv = {
  OPENCODE_DB: process.env.OPENCODE_DB,
  OPENCODE_CHANNEL: process.env.OPENCODE_CHANNEL,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
}
process.env.XDG_DATA_HOME = xdg
process.env.XDG_STATE_HOME = state
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.OPENCODE_DB
delete process.env.OPENCODE_CHANNEL

let nodeSqlitePromise

function loadNodeSqlite() {
  if (nodeSqlitePromise === undefined) nodeSqlitePromise = import("node:sqlite").catch(() => null)
  return nodeSqlitePromise
}

const SCHEMA = `CREATE TABLE session_v2 (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  agent TEXT,
  cost REAL,
  tokens_input INTEGER,
  tokens_output INTEGER,
  tokens_reasoning INTEGER,
  tokens_cache_read INTEGER,
  tokens_cache_write INTEGER
)`

const ROWS = [
  [ROOT, null, "team/sentinel", 0, 0, 0, 0, 0, 0],
  [CHILD, ROOT, "team/worker", 0.3, 80, 40, 2, 4, 1],
  [GRANDCHILD, CHILD, "team/verifier", 0.35, 20, 10, 1, 0, 0],
]

function sqlLiteral(value) {
  if (value === null) return "NULL"
  if (typeof value === "number") return String(value)
  return `'${String(value).replaceAll("'", "''")}'`
}

function assertApprox(actual, expected, msg) {
  assert(
    typeof actual === "number" && Math.abs(actual - expected) < 1e-9,
    msg ?? `expected ${expected} (+/- 1e-9), got ${actual}`,
  )
}

async function createFixtureDatabase(file = dbPath, rows = ROWS) {
  const mod = await loadNodeSqlite()
  if (mod && typeof mod.DatabaseSync === "function") {
    const db = new mod.DatabaseSync(file)
    try {
      db.exec(SCHEMA)
      const insert = db.prepare(
        "INSERT INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      for (const row of rows) insert.run(...row)
      return
    } finally {
      db.close()
    }
  }
  // Fallback for Node builds without node:sqlite.
  const statements = [
    SCHEMA,
    ...rows.map(
      (row) =>
        `INSERT INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (${row
          .map(sqlLiteral)
          .join(", ")})`,
    ),
  ]
  const sqliteBin = resolveTrustedExecutable("sqlite3")
  assert(sqliteBin, "sqlite3 executable must be available for fallback test")
  execFileSync(sqliteBin, [file, statements.join(";\n") + ";"], { encoding: "utf8", timeout: 5000 })
}

function buildTools(ctx) {
  const tools = {}
  const editor = { add: (tool) => registerTool(tools, tool) }
  registerRunTool(editor, { root: repo })
  registerCostTool(editor, { root: repo, ctx })
  return tools
}

const onlineCtx = {
  app: { channel: "local" },
  session: {
    get: async ({ sessionID }) =>
      sessionID === ROOT
        ? { agent: "team/sentinel", cost: 0, tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } }
        : undefined,
  },
}

const offlineCtx = {
  app: { channel: "local" },
  // No cost field: the tool must fall back to manual addUsd, not invent spend.
  session: { get: async () => ({ agent: "team/sentinel" }) },
}

async function initRun(tools, request = "cost fixture") {
  const res = await tools.teamwork_run.execute({ action: "init", request }, { sessionID: ROOT })
  const match = /Initialized run (\S+)/.exec(res.content)
  assert(match, `run init must report the run id: ${res.content}`)
  return match[1]
}

let passed = 0
let failed = 0

async function runCase(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}: ${err?.stack || err}`)
  }
}

try {
  await createFixtureDatabase()
  process.env.OPENCODE_DB = dbPath

  console.log("test-cost:")

  await runCase("OPENCODE_DB wins over the channel filename", () => {
    assert.equal(getOpencodeDbPath({ app: { channel: "nightly" } }), dbPath)
  })

  await runCase("synthetic session tree aggregates root + child + grandchild", async () => {
    const tree = await readSessionTreeUsage(onlineCtx, [ROOT], ROOT)
    assert(tree, "the synthetic database must be read")
    assert.match(tree.source, /sqlite/)
    assert.equal(tree.sessions.length, 3)
    assertApprox(
      tree.sessions.reduce((sum, session) => sum + session.cost, 0),
      EXPECTED_SPENT,
    )
  })

  await runCase("teamwork_cost report uses the OPENCODE_DB tree and is stable on re-call", async () => {
    const tools = buildTools(onlineCtx)
    const runId = await initRun(tools)
    const first = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    assert(first.content.includes("opencode session tree"), first.content)
    assert(first.content.includes("spent: $0.65"), first.content)
    assert(first.content.includes(`(${Math.floor((EXPECTED_SPENT / DEFAULT_BUDGET) * 100)}%)`), first.content)
    const second = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    assert(second.content.includes("spent: $0.65"), `a re-read must not double count: ${second.content}`)
  })

  await runCase("a non-standard channel reads opencode-<channel>.db", async () => {
    const channelXdg = join(base, "xdg-nightly")
    const channelDb = join(channelXdg, "opencode", "opencode-nightly.db")
    mkdirSync(join(channelXdg, "opencode"), { recursive: true })
    await createFixtureDatabase(channelDb, [[ROOT, null, "team/sentinel", 0.5, 0, 0, 0, 0, 0]])
    const savedXdg = process.env.XDG_DATA_HOME
    delete process.env.OPENCODE_DB
    process.env.XDG_DATA_HOME = channelXdg
    try {
      const channelCtx = { app: { channel: "nightly" }, session: { get: async () => ({ agent: "team/sentinel" }) } }
      const tools = buildTools(channelCtx)
      const runId = await initRun(tools, "channel fixture")
      const res = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
      assert(res.content.includes("opencode session tree"), `the channel database must be read: ${res.content}`)
      assert(res.content.includes("spent: $0.5"), `opencode-nightly.db must be selected for channel nightly: ${res.content}`)
    } finally {
      process.env.XDG_DATA_HOME = savedXdg
      process.env.OPENCODE_DB = dbPath
    }
  })

  await runCase("manual addUsd fallback persists an honest, additive total", async () => {
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "offline fixture")
    const res = await tools.teamwork_cost.execute(
      { action: "report", runId, addUsd: 1.5, taskId: "T1" },
      { sessionID: ROOT },
    )
    assert(res.content.includes("spent: $1.5"), res.content)
    assert(res.content.includes("manual (client unavailable)"), `source must be manual: ${res.content}`)

    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    const costs = JSON.parse(readFileSync(join(runDir, "costs.json"), "utf8"))
    assertApprox(costs.manualUsd, 1.5)
    assertApprox(costs.byTask?.T1, 1.5)

    // A re-call without addUsd reports the persisted amount, not zero and not
    // double the amount.
    const again = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    assert(again.content.includes("spent: $1.5"), `the manual total must persist: ${again.content}`)

    const invalid = await tools.teamwork_cost.execute(
      { action: "report", runId, addUsd: 1, taskId: "../escape" },
      { sessionID: ROOT },
    )
    assert(invalid.content.includes("invalid task id"), invalid.content)
  })

  if (failed > 0) {
    console.error(`\n✗ test-cost: ${failed} failed, ${passed} passed`)
    process.exitCode = 1
  } else {
    console.log(`\n✓ test-cost passed: ${passed} checks`)
  }
} finally {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(base, { recursive: true, force: true })
}
