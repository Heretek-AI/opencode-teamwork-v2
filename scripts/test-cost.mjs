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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
);
CREATE INDEX idx_session_v2_parent ON session_v2(parent_id)`

const ROWS = [
  [ROOT, null, "team/sentinel", 0, 0, 0, 0, 0, 0],
  [CHILD, ROOT, "team/worker", 0.3, 80, 40, 2, 4, 1],
  [GRANDCHILD, CHILD, "team/verifier", 0.35, 20, 10, 1, 0, 0],
]

// Overlap fixture: root $1 + child $2 + grandchild $4. Anchoring a recursive
// query at both the child and the root used to count the grandchild twice, so
// `[child, root]` reported $13 instead of $7.
const OVER_ROOT = "ses_over_root"
const OVER_CHILD = "ses_over_child"
const OVER_GRAND = "ses_over_grand"
const OVER_ROWS = [
  [OVER_ROOT, null, "team/sentinel", 1, 100, 10, 0, 0, 0],
  [OVER_CHILD, OVER_ROOT, "team/worker", 2, 200, 20, 0, 0, 0],
  [OVER_GRAND, OVER_CHILD, "team/verifier", 4, 400, 40, 0, 0, 0],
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
  // Fallback for Node builds without node:sqlite. The SQL is passed on stdin,
  // not argv: a 5,000-row fixture exceeds the exec argv limit (E2BIG) under
  // `node --no-experimental-sqlite`.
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
  execFileSync(sqliteBin, [file], { encoding: "utf8", timeout: 15000, input: statements.join(";\n") + ";" })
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

  await runCase("overlapping roots are deduped (7 not 13, tokens counted once)", async () => {
    const overlapDb = join(base, "opencode-overlap.db")
    await createFixtureDatabase(overlapDb, OVER_ROWS)
    const saved = process.env.OPENCODE_DB
    process.env.OPENCODE_DB = overlapDb
    try {
      const single = await readSessionTreeUsage(onlineCtx, [OVER_ROOT], OVER_ROOT)
      const overlap = await readSessionTreeUsage(onlineCtx, [OVER_CHILD, OVER_ROOT], OVER_ROOT)
      const childCaller = await readSessionTreeUsage(onlineCtx, [OVER_CHILD], OVER_CHILD)
      assert(single && overlap && childCaller, "the overlap database must be read")
      const cost = (tree) => tree.sessions.reduce((sum, session) => sum + session.cost, 0)
      const inputTokens = (tree) => tree.sessions.reduce((sum, session) => sum + session.tokens.input, 0)

      assert.equal(single.sessions.length, 3)
      assert.equal(overlap.sessions.length, 3, "shared descendants must appear once")
      assert.equal(new Set(overlap.sessions.map((session) => session.id)).size, 3)
      assertApprox(cost(single), 7)
      assertApprox(cost(overlap), 7)
      // A child caller sees its own subtree ($6), not the parent's $1.
      assertApprox(cost(childCaller), 6)
      assert.equal(inputTokens(overlap), inputTokens(single), "tokens must not be double counted")
      console.log(
        `    overlapping roots: [root]=$${cost(single)} [child,root]=$${cost(overlap)} [child]=$${cost(childCaller)}`,
      )
    } finally {
      process.env.OPENCODE_DB = saved
    }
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

  await runCase("OPENCODE_CHANNEL env wins even when ctx.app.channel is unset", async () => {
    const envXdg = join(base, "xdg-envchan")
    const envDb = join(envXdg, "opencode", "opencode-nightly.db")
    mkdirSync(join(envXdg, "opencode"), { recursive: true })
    await createFixtureDatabase(envDb, [[ROOT, null, "team/sentinel", 0.75, 0, 0, 0, 0, 0]])
    const savedXdg = process.env.XDG_DATA_HOME
    const savedDb = process.env.OPENCODE_DB
    delete process.env.OPENCODE_DB
    process.env.XDG_DATA_HOME = envXdg
    process.env.OPENCODE_CHANNEL = "nightly"
    try {
      const bareCtx = { app: {}, session: { get: async () => undefined } }
      assert.equal(getOpencodeDbPath(bareCtx), envDb)
      const tools = buildTools(bareCtx)
      const runId = await initRun(tools, "env channel fixture")
      const res = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
      assert(res.content.includes("spent: $0.75"), `OPENCODE_CHANNEL must select opencode-nightly.db: ${res.content}`)
    } finally {
      process.env.XDG_DATA_HOME = savedXdg
      if (savedDb === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = savedDb
      delete process.env.OPENCODE_CHANNEL
    }
  })

  await runCase("explicit sessionId from another caller excludes the caller spend", async () => {
    const OTHER = "ses_other_target"
    const ALIEN = "ses_alien_caller"
    const mod = await loadNodeSqlite()
    if (mod && typeof mod.DatabaseSync === "function") {
      const db = new mod.DatabaseSync(dbPath)
      try {
        const insert = db.prepare(
          "INSERT OR IGNORE INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        insert.run(OTHER, null, "team/worker", 1, 10, 5, 0, 0, 0)
        insert.run(ALIEN, null, "team/worker", 5, 50, 25, 0, 0, 0)
      } finally {
        db.close()
      }
    } else {
      const sqliteBin = resolveTrustedExecutable("sqlite3")
      assert(sqliteBin, "sqlite3 executable must be available for fallback test")
      execFileSync(sqliteBin, [dbPath], {
        encoding: "utf8",
        timeout: 15000,
        input: `INSERT OR IGNORE INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES ('${OTHER}', NULL, 'team/worker', 1, 10, 5, 0, 0, 0);\nINSERT OR IGNORE INTO session_v2 (id, parent_id, agent, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES ('${ALIEN}', NULL, 'team/worker', 5, 50, 25, 0, 0, 0);\n`,
      })
    }
    const tools = buildTools(onlineCtx)
    const runId = await initRun(tools, "isolation fixture")
    // Drop the bound root session so the query is scoped by the explicit
    // sessionId alone: the caller's own spend must not leak in.
    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    rmSync(join(runDir, ".meta.json"), { force: true })
    const res = await tools.teamwork_cost.execute({ action: "report", runId, sessionId: OTHER }, { sessionID: ALIEN })
    assert(res.content.includes("spent: $1"), `only the explicit session spend may be reported: ${res.content}`)
    assert(!res.content.includes("spent: $6"), `the caller spend must not leak in: ${res.content}`)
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

  await runCase("addUsd rejects negative/NaN/Infinity and budget preserves the total", async () => {
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "addUsd validation fixture")
    await Promise.all(
      [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map(async (bad) => {
        const res = await tools.teamwork_cost.execute({ action: "report", runId, addUsd: bad }, { sessionID: ROOT })
        assert(res.content.startsWith("Error:"), `addUsd ${String(bad)} must be refused: ${res.content}`)
      }),
    )
    const tooBig = await tools.teamwork_cost.execute({ action: "report", runId, addUsd: 1e12 }, { sessionID: ROOT })
    assert(tooBig.content.startsWith("Error:"), `an overflowing addUsd must be refused: ${tooBig.content}`)

    const first = await tools.teamwork_cost.execute({ action: "report", runId, addUsd: 2 }, { sessionID: ROOT })
    assert(first.content.includes("spent: $2"), first.content)
    // `budget` also honors addUsd (bookkeeping), and the persisted total is
    // reflected in both the spent figure and the remaining budget.
    const budgetAdd = await tools.teamwork_cost.execute({ action: "budget", runId, addUsd: 3 }, { sessionID: ROOT })
    assert(budgetAdd.content.includes("spent: $5"), budgetAdd.content)
    assert(budgetAdd.content.includes("remaining: $15"), budgetAdd.content)
    const budgetRead = await tools.teamwork_cost.execute({ action: "budget", runId }, { sessionID: ROOT })
    assert(budgetRead.content.includes("spent: $5"), budgetRead.content)
    assert(!budgetRead.content.includes("Infinity"), `no $Infinity may leak: ${budgetRead.content}`)

    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    const costs = JSON.parse(readFileSync(join(runDir, "costs.json"), "utf8"))
    assert.equal(costs.manualUsd, 5)
    assert.equal(costs.byTask?._unattributed, 5)
  })

  await runCase("a cyclic session graph terminates and counts each session once", async () => {
    const cycleDb = join(base, "opencode-cycle.db")
    const CYCLE_A = "ses_cycle_a"
    const CYCLE_B = "ses_cycle_b"
    await createFixtureDatabase(cycleDb, [
      [CYCLE_A, CYCLE_B, "team/worker", 0.25, 10, 1, 0, 0, 0],
      [CYCLE_B, CYCLE_A, "team/verifier", 0.5, 20, 2, 0, 0, 0],
    ])
    const saved = process.env.OPENCODE_DB
    process.env.OPENCODE_DB = cycleDb
    try {
      const started = Date.now()
      const tree = await readSessionTreeUsage(onlineCtx, [CYCLE_A], CYCLE_A)
      const elapsed = Date.now() - started
      assert(tree, "the cyclic database must be read")
      assert(elapsed < 5000, `a cyclic graph must terminate quickly, took ${elapsed}ms`)
      assert.equal(tree.sessions.length, 2, "each session in the cycle must appear exactly once")
      assertApprox(tree.sessions.reduce((sum, session) => sum + session.cost, 0), 0.75)
      console.log(`    cyclic graph: 2 sessions, $0.75, terminated in ${elapsed}ms`)
    } finally {
      process.env.OPENCODE_DB = saved
    }
  })

  await runCase("a 5,000-session acyclic chain is complete and bounded", async () => {
    const chainDb = join(base, "opencode-chain.db")
    const N = 5000
    const ids = Array.from({ length: N }, (_, i) => `ses_chain_${String(i).padStart(4, "0")}`)
    const rows = ids.map((id, i) => [id, i === 0 ? null : ids[i - 1], "team/worker", 0, 0, 0, 0, 0, 0])
    await createFixtureDatabase(chainDb, rows)
    const saved = process.env.OPENCODE_DB
    process.env.OPENCODE_DB = chainDb
    try {
      const started = Date.now()
      const tree = await readSessionTreeUsage(onlineCtx, [ids[0]], ids[0])
      const elapsed = Date.now() - started
      assert(tree, "the chain database must be read")
      assert.equal(tree.sessions.length, N, `expected ${N} sessions, got ${tree.sessions?.length}`)
      assert(elapsed < 30000, `a 5k chain must aggregate in bounded time, took ${elapsed}ms`)
      console.log(`    acyclic chain: ${tree.sessions.length} sessions in ${elapsed}ms`)
    } finally {
      process.env.OPENCODE_DB = saved
    }
  })

  await runCase("remaining budget is clamped at zero when spend exceeds it", async () => {
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "over-budget fixture")
    const res = await tools.teamwork_cost.execute(
      { action: "budget", runId, addUsd: 25, budgetUsd: 20 },
      { sessionID: ROOT },
    )
    assert(res.content.includes("remaining: $0"), `remaining must clamp at zero, not go negative: ${res.content}`)
    assert(!res.content.includes("remaining: $-"), `remaining must never be negative: ${res.content}`)
  })

  await runCase("cost ignores a symlinked .meta.json ($20, not $999)", async () => {
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "cost meta symlink")
    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    const victim = join(base, `victim-meta-${runId}.json`)
    writeFileSync(victim, JSON.stringify({ rootSessionId: "ses_spoofed", budgetUsd: 999 }) + "\n")
    rmSync(join(runDir, ".meta.json"), { force: true })
    symlinkSync(victim, join(runDir, ".meta.json"))
    const res = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    assert(!res.content.includes("$999"), `a symlinked budget must not be followed: ${res.content}`)
    assert(!res.content.includes("ses_spoofed"), `a symlinked session must not be followed: ${res.content}`)
    assert(res.content.includes("Budget: $20"), `the default budget must be used: ${res.content}`)
    console.log(`    symlinked .meta.json ignored: ${res.content.split("\n")[0]}`)
  })

  await runCase("cost does not block on a FIFO .meta.json", async () => {
    const mkfifo = resolveTrustedExecutable("mkfifo")
    assert(mkfifo, "a trusted mkfifo executable must be available")
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "cost meta fifo")
    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    rmSync(join(runDir, ".meta.json"), { force: true })
    execFileSync(mkfifo, [join(runDir, ".meta.json")], { encoding: "utf8", timeout: 5000 })
    const started = Date.now()
    const res = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    const elapsed = Date.now() - started
    assert(elapsed < 5000, `a FIFO .meta.json must not block the event loop, took ${elapsed}ms`)
    assert(res.content.includes("Budget: $20"), `the default budget must be used: ${res.content}`)
    console.log(`    FIFO .meta.json refused without blocking (${elapsed}ms)`)
  })

  await runCase("cost ignores a symlinked and a FIFO costs.json", async () => {
    const mkfifo = resolveTrustedExecutable("mkfifo")
    assert(mkfifo, "a trusted mkfifo executable must be available")
    process.env.OPENCODE_DB = join(base, "does-not-exist.db")
    const tools = buildTools(offlineCtx)
    const runId = await initRun(tools, "cost costs.json safety")
    const runDir = join(teamworkDataDir(), projectKey(repo), runId)
    const first = await tools.teamwork_cost.execute({ action: "report", runId, addUsd: 2 }, { sessionID: ROOT })
    assert(first.content.includes("spent: $2"), first.content)
    const victim = join(base, `victim-costs-${runId}.json`)
    writeFileSync(
      victim,
      JSON.stringify({ runId, manualUsd: 999, byTask: {}, updatedAt: new Date().toISOString() }) + "\n",
    )
    rmSync(join(runDir, "costs.json"), { force: true })
    symlinkSync(victim, join(runDir, "costs.json"))
    const spoofed = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    assert(!spoofed.content.includes("$999"), `a symlinked costs.json must not be followed: ${spoofed.content}`)
    assert(spoofed.content.includes("spent: $0"), `a refused costs.json hides the total, never spoofs it: ${spoofed.content}`)
    rmSync(join(runDir, "costs.json"), { force: true })
    execFileSync(mkfifo, [join(runDir, "costs.json")], { encoding: "utf8", timeout: 5000 })
    const started = Date.now()
    const fifo = await tools.teamwork_cost.execute({ action: "report", runId }, { sessionID: ROOT })
    const elapsed = Date.now() - started
    assert(elapsed < 5000, `a FIFO costs.json must not block the event loop, took ${elapsed}ms`)
    assert(!fifo.content.includes("$999"), fifo.content)
    console.log(`    costs.json symlink + FIFO refused (${elapsed}ms for the FIFO read)`)
  })

  await runCase("unpriced sessions with tokens are reported explicitly instead of silent $0", async () => {
    const unpricedDb = join(base, "unpriced.db")
    const UNPRICED_ROOT = "ses_unpriced_root"
    const UNPRICED_CHILD = "ses_unpriced_child"
    await createFixtureDatabase(unpricedDb, [
      [UNPRICED_ROOT, null, "team/sentinel", 0, 50000, 1200, 0, 0, 0],
      [UNPRICED_CHILD, UNPRICED_ROOT, "team/implementer", 0, 40000, 800, 0, 0, 0],
    ])
    process.env.OPENCODE_DB = unpricedDb
    const tools = buildTools(offlineCtx)
    const res = await tools.teamwork_cost.execute({ action: "budget", sessionId: UNPRICED_ROOT }, { sessionID: UNPRICED_ROOT })
    assert(res.content.includes("$0 priced + 2 unpriced session(s)"), res.content)
    assert(res.content.includes("90000 in / 2000 out tokens"), res.content)
    assert(res.content.includes("80% USD budget warning is unavailable for unpriced sessions"), res.content)
  })

  await runCase("mixed priced and unpriced sessions surface both priced total and unpriced count", async () => {
    const mixedDb = join(base, "mixed.db")
    const MIX_ROOT = "ses_mix_root"
    const MIX_CHILD = "ses_mix_child"
    await createFixtureDatabase(mixedDb, [
      [MIX_ROOT, null, "team/sentinel", 1.5, 1000, 200, 0, 0, 0],
      [MIX_CHILD, MIX_ROOT, "team/implementer", 0, 5000, 300, 0, 0, 0],
    ])
    process.env.OPENCODE_DB = mixedDb
    const tools = buildTools(offlineCtx)
    const res = await tools.teamwork_cost.execute({ action: "report", sessionId: MIX_ROOT }, { sessionID: MIX_ROOT })
    assert(res.content.includes("$1.5 priced + 1 unpriced session(s)"), res.content)
    assert(res.content.includes("6000 in / 500 out tokens"), res.content)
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
