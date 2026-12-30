import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/plugin/index.ts";
import { loadTeamworkProgress, loadTeamworkSessionMap } from "../../src/core/index.ts";

/** Issue #1436: who may lead a /teamwork run, and what a changed plan keeps. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-leads-")));
const projectDir = join(root, "project");
const workspace = join(root, "workspace");
for (const dir of [projectDir, workspace]) mkdirSync(dir, { recursive: true });
process.env["XDG_DATA_HOME"] = join(root, "xdg");

const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
type Command = { name: string; execute: (input: unknown) => Promise<Json> };
const person = (text: string, created = Date.now()): Json => ({ type: "user", text, time: { created } });

let sessions = 0;

function host(directory = projectDir) {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, Command>();
  const conversations = new Map<string, Json[]>();
  const prompts: Json[] = [];
  const ctx = {
    location: { directory },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    command: {
      transform: (fn: (editor: unknown) => void) => {
        fn({ add: (command: Command) => commands.set(command.name, command) });
        return { dispose: () => {} };
      },
    },
    session: {
      create: async () => ({ id: `ses_leads_${(sessions += 1)}` }),
      prompt: async (input: Json) => void prompts.push(input),
      synthetic: async () => {},
      switchAgent: async () => {},
      context: async ({ sessionID }: { sessionID: string }) => conversations.get(sessionID) ?? [],
      get: async () => ({ outcome: "succeeded" }),
      interrupt: async () => {},
      wait: async () => {},
      // The host keeps the old session: what a rotation only warns about.
      remove: async () => {
        throw new Error("cannot remove");
      },
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const cleanup = plugin.setup(ctx as never);
  const call = async (name: string, input: Json, sessionID?: string): Promise<string> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const result = await tool.execute(input, { agent: "build", ...(sessionID === undefined ? {} : { sessionID }) });
    return result.content.map((entry) => entry.text).join("\n");
  };
  const json = async (name: string, input: Json, sessionID?: string): Promise<Json> => {
    const text = await call(name, input, sessionID);
    if (text.startsWith("ERROR:")) throw new Error(text);
    return JSON.parse(text) as Json;
  };
  return { call, json, commands, conversations, prompts, cleanup, tools };
}

const milestone = (id: string, title: string, dependsOn: string[] = []): Json => ({ id, title, dependsOn });
const track = (trackId: string, milestoneId: string, ownedPaths: string[]): Json => ({ trackId, role: "implementer", milestoneId, ownedPaths });

async function approvedRun(h: ReturnType<typeof host>, plan?: Json) {
  const started = await h.json("start", { goal: "leads", projectWorkspace: workspace, acceptanceCriteria: ["tests pass"] });
  const runId = String(started["runId"]);
  await h.json("interview", { runId, op: "approve" });
  await h.json("plan", {
    runId,
    plan: plan ?? { milestones: [milestone("m1", "one")], workstreams: [track("t1", "m1", ["src/a.ts"])] },
  });
  return { runId, runDir: String(started["runDir"]) };
}

describe("who may lead a /teamwork run (#1436)", () => {
  test("a specialist cannot rewrite the plan, replace the orchestrator or start a run", async () => {
    const h = host();
    const { runId, runDir } = await approvedRun(h);
    const plan = { milestones: [milestone("m1", "mine")], workstreams: [track("t1", "m1", ["src"])] };
    for (const role of ["explorer", "implementer"]) {
      const spawned = await h.json("spawn", { runId, role, ...(role === "implementer" ? { trackId: "t1" } : {}) });
      const session = String(spawned["sessionID"]);
      expect(await h.call("plan", { runId, plan }, session)).toContain(`teamwork_plan refused: a ${role} session`);
      expect(await h.call("rotate", { runId }, session)).toContain(`teamwork_rotate refused: a ${role} session`);
      expect(await h.call("start", { goal: "another" }, session)).toContain(`teamwork_start refused: a ${role} session`);
    }
    expect(loadTeamworkProgress(runDir)?.generation).toBe(1);

    const orchestrator = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
    await h.json("plan", { runId, plan }, orchestrator);
    const other = await approvedRun(h);
    expect(await h.call("plan", { runId: other.runId, plan }, orchestrator)).toContain(`belongs to run ${runId}`);
    h.cleanup();
  });

  test("a replaced orchestrator that the host kept can no longer lead", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    const old = String((await h.json("spawn", { runId, role: "orchestrator" }))["sessionID"]);
    const successor = String((await h.json("rotate", { runId }))["successorSessionID"]);
    expect(await h.call("spawn", { runId, role: "explorer" }, old)).toContain("was retired and replaced");
    expect(await h.call("rotate", { runId }, old)).toContain("was retired and replaced");
    expect(await h.json("spawn", { runId, role: "explorer" }, successor)).toMatchObject({ role: "explorer" });
    h.cleanup();
  });

  test("an agent cannot skip the interview or approve unless the person said so", async () => {
    const h = host();
    h.conversations.set("ses_person", [person("build a parser")]);
    for (const input of [{ goal: "g", skipInterview: true }, { goal: "g", rawRequest: "[skip-interview] g" }]) {
      expect(await h.call("start", input, "ses_person")).toContain("only the person can skip the interview");
    }
    const started = await h.json("start", { goal: "g", projectWorkspace: workspace, acceptanceCriteria: ["tests pass"] }, "ses_person");
    const runId = String(started["runId"]);
    expect(await h.call("interview", { runId, op: "approve" }, "ses_person")).toContain("the person has not written here");
    h.conversations.get("ses_person")?.push(person("yes, go", Date.now() + 1000));
    expect(await h.json("interview", { runId, op: "approve" }, "ses_person")).toMatchObject({ approved: true });

    h.conversations.set("ses_skip", [person("Start teamwork with: [skip-interview] build a parser")]);
    expect(await h.json("start", { goal: "g", skipInterview: true, projectWorkspace: workspace }, "ses_skip")).toMatchObject({ approved: true });
    h.cleanup();
  });
});

describe("what a changed plan keeps (#1436)", () => {
  const two = (second: string, files: string[]): Json => ({
    milestones: [milestone("m1", "one"), milestone("m2", second, ["m1"])],
    workstreams: [track("t1", "m1", ["src/a.ts"]), track("t2", "m2", files)],
  });

  test("verdicts go when the task or its files change, and stay when they do not", async () => {
    const h = host();
    const { runId, runDir } = await approvedRun(h, two("two", ["src/b.ts"]));
    for (const milestoneId of ["m1", "m2"]) {
      const reviewer = String((await h.json("spawn", { runId, role: "reviewer", milestoneId }))["sessionID"]);
      await h.json("gate", { runId, op: "verdict", gate: "reviewer", verdict: "PASS", evidence: "read it" }, reviewer);
    }
    const judged = (): string[] => (loadTeamworkProgress(runDir)?.gateVerdicts ?? []).map((verdict) => verdict.milestoneId);
    await h.json("plan", { runId, plan: two("two", ["src/b.ts"]) });
    expect(judged()).toEqual(["m1", "m2"]);
    await h.json("plan", { runId, plan: two("two", ["src/c.ts"]) });
    expect(judged()).toEqual(["m1"]);
    await h.json("plan", { runId, plan: { ...two("two", ["src/c.ts"]), milestones: [milestone("m1", "something else"), milestone("m2", "two", ["m1"])] } });
    expect(judged()).toEqual([]);
    h.cleanup();
  });

  test("milestones that wait for each other, or a graph that says otherwise, are refused", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    const tracks = [track("t1", "m1", ["src/a.ts"]), track("t2", "m2", ["src/b.ts"]), track("t3", "m3", ["src/c.ts"])];
    const ring = { milestones: [milestone("m1", "one", ["m3"]), milestone("m2", "two", ["m1"]), milestone("m3", "three", ["m2"])], workstreams: tracks };
    expect(await h.call("plan", { runId, plan: ring })).toContain("m1, m2, m3 wait for each other");
    const contradiction = { ...two("two", ["src/b.ts"]), dependencyGraph: { m2: [] } };
    expect(await h.call("plan", { runId, plan: contradiction })).toContain("dependencyGraph.m2 [] contradicts its dependsOn [m1]");
    await h.json("plan", { runId, plan: { ...two("two", ["src/b.ts"]), dependencyGraph: { m1: [], m2: ["m1"] } } });
    h.cleanup();
  });
});

describe("starting a /teamwork run (#1436)", () => {
  test("an existing project is worked on where it is, and same-named folders do not share a workspace", async () => {
    const folder = `twin-${process.pid}`;
    const [first, second] = ["a", "b"].map((parent) => join(root, parent, folder));
    if (first === undefined || second === undefined) throw new Error("unreachable");
    for (const dir of [first, second]) mkdirSync(dir, { recursive: true });
    const one = host(first);
    const two = host(second);
    expect((await one.json("start", { goal: "g", existingProject: true }))["workspace"]).toBe(first);
    const fresh = await one.json("start", { goal: "g" });
    expect(fresh["workspace"]).toBe(join(homedir(), "teamwork_projects", folder.replace("-", "_")));
    expect((await one.json("start", { goal: "again" }))["workspace"]).toBe(String(fresh["workspace"]));
    expect((await two.json("start", { goal: "g" }))["workspace"]).toMatch(/_[0-9a-f]{8}$/);
    const drafted = await one.json("interview", { runId: fresh["runId"], op: "draft", existingProject: true });
    expect((drafted["request"] as Json)["projectWorkspace"]).toBe(first);
    one.cleanup();
    two.cleanup();
  });

  test("a folder that already has files is the project, unless the person says it is a new one", async () => {
    const dir = join(root, `has-files-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const h = host(dir);
    const elsewhere = join(homedir(), "teamwork_projects");
    writeFileSync(join(dir, "opencode.json"), "{}");
    writeFileSync(join(dir, ".gitignore"), "");
    expect(String((await h.json("start", { goal: "g" }))["workspace"])).toStartWith(elsewhere);
    writeFileSync(join(dir, "README.md"), "# here\n");
    const run = await h.json("start", { goal: "Audit the codebase" });
    expect(run["workspace"]).toBe(dir);
    const kept = (await h.json("interview", { runId: run["runId"], op: "draft", scope: "all of it" }))["request"] as Json;
    expect(kept["projectWorkspace"]).toBe(dir);
    const moved = (await h.json("interview", { runId: run["runId"], op: "draft", existingProject: false }))["request"] as Json;
    expect(String(moved["projectWorkspace"])).toStartWith(elsewhere);
    const back = (await h.json("interview", { runId: run["runId"], op: "draft", existingProject: true }))["request"] as Json;
    expect(back["projectWorkspace"]).toBe(dir);
    // A folder that was chosen stays, whatever else is answered.
    const chosen = join(root, `chosen-${process.pid}`);
    const picked = await h.json("start", { goal: "g", existingProject: true, projectWorkspace: chosen });
    const answered = (await h.json("interview", { runId: picked["runId"], op: "draft", existingProject: false }))["request"] as Json;
    expect(answered["projectWorkspace"]).toBe(chosen);
    h.cleanup();
  });

  test("what the person attached to /teamwork and /swarm reaches the agent, with mentions in place", async () => {
    const h = host();
    for (const name of ["teamwork", "swarm"]) {
      const before = h.prompts.length;
      const text = "  read @spec.md first";
      const start = text.indexOf("@spec.md");
      const mention = { start, end: start + 8, text: "@spec.md" };
      const files = [{ uri: "file:///spec.md", mention }, { uri: "file:///other.png" }];
      const prompt = { text, files, agents: [{ name: "explore" }], skills: [{ id: "skill" }] };
      await h.commands.get(name)?.execute({ sessionID: `ses_${name}`, prompt, delivery: "steer" });
      expect(h.prompts.length).toBe(before + 1);
      const sent = h.prompts.at(-1) as { text: string; files: Array<{ uri: string; mention?: { start: number; end: number } }> };
      expect(sent).toMatchObject({ agents: [{ name: "explore" }], skills: [{ id: "skill" }] });
      expect(sent.files.map((file) => file.uri)).toEqual(["file:///spec.md", "file:///other.png"]);
      expect(sent.text.slice(sent.files[0]?.mention?.start, sent.files[0]?.mention?.end)).toBe("@spec.md");
    }
    h.cleanup();
  });

  test("ANSI-prefixed [skip-interview] still requires the person's authorization", async () => {
    const h = host();
    h.conversations.set("ses_ansi", [person("build parser")]);
    const reply = await h.call(
      "start",
      {
        goal: "build parser",
        rawRequest: "\x1b[0m[skip-interview] build parser",
        projectWorkspace: workspace,
      },
      "ses_ansi",
    );
    expect(reply).toContain("ERROR:");
    expect(reply).toContain("[skip-interview]");
    h.cleanup();
  });

  test("the Sentinel's session is stored with the run", async () => {
    const h = host();
    const started = await h.commands.get("teamwork")?.execute({ sessionID: "ses_sentinel", prompt: { text: "goal" } });
    expect(loadTeamworkSessionMap(String(started?.["runDir"]))?.sessions["ses_sentinel"]?.role).toBe("sentinel");
    h.cleanup();
  });
});

describe("declared and enforced limits of the teamwork tools (#1436)", () => {
  test("a caller that skips the schema meets the same limits", async () => {
    const h = host();
    const { runId } = await approvedRun(h);
    expect(await h.call("spawn", { runId, role: "explorer", brief: "x".repeat(65_537) })).toContain("brief must be at most 65536 characters");
    const unplanned = String((await h.json("start", { goal: "g", projectWorkspace: workspace }))["runId"]);
    expect(await h.call("spawn", { runId: unplanned, role: "interviewer", trackId: "t".repeat(41) })).toContain("trackId must be at most 40 characters");
    expect(await h.call("run_create", { goal: "  " })).toContain("goal must not be blank");
    const reviewer = String((await h.json("spawn", { runId, role: "reviewer", milestoneId: "m1" }))["sessionID"]);
    const verdict = { runId, gate: "reviewer", verdict: "PASS" };
    expect(await h.call("gate", { ...verdict, evidence: "e".repeat(65_537) }, reviewer)).toContain("exceeds the 65536-byte cap");
    expect(await h.json("gate", { ...verdict, evidence: "e".repeat(65_536) }, reviewer)).toMatchObject({ ok: true });
    h.cleanup();
  });

  test("the schemas declare what the code accepts", () => {
    const h = host();
    const gate = h.tools.get("gate")!.input;
    expect(gate.required).toEqual(["runId"]);
    expect(gate.properties["evidence"]).toMatchObject({ maxLength: 65_536 });
    const start = h.tools.get("start")!.input;
    expect(start.properties["rawRequest"]).toMatchObject({ maxLength: 256 * 1024 });
    for (const tool of ["start", "interview"]) {
      const { properties } = h.tools.get(tool)!.input;
      expect(properties["scope"]).toMatchObject({ maxLength: 4096 });
      expect(properties["route"]).toMatchObject({ maxLength: 40 });
    }
    h.cleanup();
  });

  test("a request is kept word for word, without terminal control codes", async () => {
    const h = host();
    const started = await h.json("start", {
      goal: "g",
      rawRequest: "\u001b[31mfix\u001b[0m\tthis\u0007\nand \u{1F600} that",
      projectWorkspace: workspace,
    });
    expect((started["request"] as Json)["rawRequest"]).toBe("fix\tthis\nand \u{1F600} that");
    h.cleanup();
  });
});
