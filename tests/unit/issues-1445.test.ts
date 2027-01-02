import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/plugin/index.ts";
import { collectDoctorInfo, doctorLines, main } from "../../src/cli/index.ts";
import * as core from "../../src/core/index.ts";

/** Issue #1445: quoted names, routes and integrity wording, CLI messages, nested workflows, clean-context prompts. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "issue-1445-")));
const projectDir = join(root, "project");
mkdirSync(projectDir, { recursive: true });
writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ subagent_depth: 5 }));
process.env["XDG_DATA_HOME"] = join(root, "xdg");

const plugin = (await import("../../src/plugin/index.ts")).default;
const open: Array<() => unknown> = [];

afterAll(() => {
  for (const close of open) close();
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
const caller = { agent: "coordinator", sessionID: "ses_1445_coord" };
let counter = 0;

function host(session: Record<string, () => Promise<unknown>> = {}) {
  const tools = new Map<string, ToolDefinition>();
  const prompts: string[] = [];
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: () => ({ dispose: () => {} }) },
    session: {
      create: async () => ({ id: `ses_1445_${(counter += 1)}` }),
      prompt: async ({ text }: { text: string }) => void prompts.push(text),
      wait: async () => ({}),
      get: async () => ({ model: { id: "m", providerID: "p" }, outcome: "succeeded", time: { busy: 1, idle: 2 }, tokens: { input: 1, output: 1 } }),
      context: async () => [{ role: "assistant", content: "{}", model: { id: "m", providerID: "p" }, time: { created: Date.now() + 1000 } }],
      interrupt: async () => ({}),
      remove: async () => ({}),
      ...session,
    },
    model: { list: async () => ({ data: [{ id: "m", providerID: "p" }] }), default: async () => ({ data: { id: "m", providerID: "p" } }) },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  open.push(plugin.setup(ctx as never));
  const json = async (name: string, input: Json, as: Json = caller): Promise<Json> => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const text = (await tool.execute(input, as as never)).content.map((entry) => entry.text).join("\n");
    if (text.startsWith("ERROR:")) throw new Error(text);
    return JSON.parse(text) as Json;
  };
  const workflow = async (steps: unknown[]): Promise<Json> =>
    await json("workflow_run", { description: `w${(counter += 1)}`, script: JSON.stringify({ steps }) });
  return { json, workflow, prompts };
}

let run: core.RunHandle;
beforeEach(() => {
  run = core.createRun(projectDir, { goal: "issue 1445" });
});

describe("#1445 names in quoted code", () => {
  test("fenced blocks and longer code spans address nobody", () => {
    const fence = "```";
    const quoted = [
      `see\n${fence}ts\n@alice run\n@#build\n${fence}\n@bob go`,
      `> ${fence}\n> @alice\n> ${fence}\n@bob`,
      `> ${fence}\n> @alice\n\n@bob please review\n${fence}`,
      `${fence}\n@alice\n> ${fence}\n@alice\n${fence}\n@bob`,
      `~~~\n@alice ${fence}\n~~~~\n@bob`,
      "``@alice `x` @#build`` @bob",
      "`@alice` @bob `@#build`",
      `${fence}@alice${fence} @bob`,
      `@bob ${fence}ts\n@alice\n${fence}\nand\n${fence}\n@alice\n${fence}`,
    ];
    for (const text of quoted) {
      expect(core.mentionsFromText(text)).toEqual(["bob"]);
      expect(core.channelsFromText(text)).toEqual([]);
    }
  });

  test("text that only looks like code still reaches people", () => {
    expect(core.mentionsFromText("```\n@alice no closing fence")).toEqual(["alice"]);
    expect(core.mentionsFromText("``@alice` and @bob")).toEqual(["alice", "bob"]);
    expect(core.mentionsFromText("@a1 ```\nx\n```\n@bob see\n```\ny\n```")).toEqual(["a1", "bob"]);
    expect(core.mentionsFromText("a ` b @alice\nc ` d")).toEqual(["alice"]);
  });

  test("a long run of backticks is handled quickly", () => {
    const started = Date.now();
    core.mentionsFromText("` `` ".repeat(13_000));
    core.mentionsFromText(Array.from({ length: 350 }, (_, index) => "`".repeat(index + 1)).join(" "));
    core.mentionsFromText(`${" ".repeat(60_000)}x`);
    core.mentionsFromText(`~${" \t>".repeat(20_000)}x`);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("taking @all out never makes somebody else a mention", () => {
    for (const text of ["@all-@bob", "@all--@bob hi"]) {
      const before = core.mentionsFromText(text).filter((name) => name !== "all");
      expect(core.mentionsFromText(core.withoutAllMentions(text))).toEqual(before);
    }
  });
});

describe("#1445 route and integrity wording", () => {
  test("a legacy route is chosen only when it is named as a word and wanted", () => {
    expect(core.selectTeamworkRoute("fix teamwork_sweep and teamwork_swe2 in src").legacy).toBe(false);
    expect(core.selectTeamworkRoute("my_teamwork_swe helper crashes").legacy).toBe(false);
    expect(core.selectTeamworkRoute("use `teamwork_swe`, please").legacy).toBe(true);
    const draft = (rawRequest: string) => () =>
      core.buildTeamworkRequestDraft({ runId: run.runId, goal: "g", rawRequest, projectWorkspace: projectDir, route: "teamwork_swe" });
    expect(draft("do NOT use teamwork_swe for this")).toThrow("explicit opt-in");
    expect(draft("use teamwork_swe for this")().route).toBe("swe-light");
  });

  test("integrity floors follow natural wording", () => {
    const mode = (text: string) => core.resolveTeamworkIntegrity(undefined, text).mode;
    expect(mode("a from-scratch parser")).toBe("demo");
    for (const text of ["no external delegation", "forbid delegation", "we prohibit any delegation", "delegation? never outside delegation"]) {
      expect(mode(text)).toBe("benchmark");
    }
    expect(mode("do not forbid delegation")).toBe("development");
    expect(mode("do not delegate to juniors")).toBe("development");
  });

  test("owned paths that differ only in letter case conflict", () => {
    expect(core.teamworkPathsOverlap("src/Foo.ts", "src/foo.ts")).toBe(true);
    expect(core.teamworkPathsOverlap("SRC", "src/a.ts")).toBe(true);
    expect(core.teamworkPathsOverlap("src/foo", "src/foobar")).toBe(false);
  });
});

describe("#1445 CLI and scripts", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { projectDir, env: { ...process.env }, stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) } };
  };

  test("an offline add says that the workspace folder does not exist yet", async () => {
    const shared = io();
    expect(await main(["add", run.runId, "w1", "--workspace", "share", "--offline"], shared.io as never)).toBe(4);
    expect(shared.out[0]).toContain("no share workspace exists yet");
    const plain = io();
    await main(["add", run.runId, "w2", "--offline"], plain.io as never);
    expect(plain.out[0]).not.toContain("workspace");
  });

  test("an offline add keeps standing names for their role", async () => {
    const wrong = io();
    expect(await main(["add", run.runId, "verifier-1", "--offline"], wrong.io as never)).toBe(2);
    expect(wrong.err.join("\n")).toContain("--role verifier");
    expect(core.listMembers(run.runDir).some((member) => member.name === "verifier-1")).toBe(false);
    expect(await main(["add", run.runId, "verifier-1", "--role", "verifier", "--offline"], io().io as never)).toBe(4);
  });

  test("doctor reads OPENCODE_CONFIG_CONTENT and comments in config files", () => {
    const configPath = join(root, "commented.json");
    writeFileSync(configPath, '{\n  // mine\n  "experimental": { "todo": true },\n}');
    const info = (content?: string) =>
      collectDoctorInfo({
        projectDir: root,
        configPath,
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: content ?? "" },
        probeVersion: () => "1.0.0",
      } as never);
    expect(info().configError).toBeNull();
    expect(info().externalMcpDeclared).toBeUndefined();
    const inline = info('{ "mcp": { "servers": { "x": { "type": "local" } } }, "plugin": ["other"], "experimental": { "subagent_depth": 4 } }');
    expect(inline).toMatchObject({ externalMcpDeclared: true, extraPluginsDeclared: true, experimental: { todo: true, subagentDepth: 4 } });
    expect(doctorLines(info("{ secret")).join("\n")).toContain("OPENCODE_CONFIG_CONTENT could not be read");
    expect(doctorLines(info("{ secret")).join("\n")).not.toContain("secret");
  });

  test("a mistyped flag does not rewrite the plugin", () => {
    const target = join(import.meta.dir, "../../src/plugin/index.ts");
    const before = readFileSync(target, "utf8");
    const result = spawnSync(process.execPath, ["scripts/sync-agent-prompts.ts", "--chek"], { cwd: join(import.meta.dir, "../.."), encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--chek");
    expect(readFileSync(target, "utf8")).toBe(before);
  });
});

describe("#1445 workflows", () => {
  const schema = { type: "object" };

  test("a nested workflow that failed fails the one that called it", async () => {
    const nested = { description: "inner", script: JSON.stringify({ steps: [{ call: ["no_such_tool", {}] }] }) };
    const result = await host().workflow([{ call: ["workflow_run", nested] }, { return: "went on" }]);
    expect(result["status"]).toBe("failed");
    expect(result["error"]).toMatchObject({ name: "ToolError", tool: "workflow_run" });
    const fine = { description: "inner", script: JSON.stringify({ steps: [{ return: 1 }] }) };
    expect((await host().workflow([{ call: ["workflow_run", fine] }]))["status"]).toBe("completed");
  });

  test("an unfilled {{item}} in a plain prompt is refused", async () => {
    const h = host();
    const many = (prompt: unknown) => [{ agentMany: { items: ["a"], prompt, schema, opts: { model: { id: "m", providerID: "p" } } } }];
    expect(JSON.stringify(await h.workflow(many("do {{ item.name }}")))).toContain("$template");
    expect(h.prompts).toEqual([]);
    expect((await h.workflow(many({ $template: "do {{item}}" })))["status"]).toBe("completed");
    expect(h.prompts[0]).toStartWith("do a");
    expect((await h.workflow(many("explain {{mustache}}")))["status"]).toBe("completed");
  });

  test("the caller's model is taken from its messages when session.get fails", async () => {
    let asked = 0;
    const get = async () => {
      if ((asked += 1) === 1) throw new Error("host busy");
      return { outcome: "succeeded", tokens: { input: 1, output: 1 } };
    };
    expect((await host({ get }).workflow([{ agent: { prompt: "go", schema } }]))["status"]).toBe("completed");
  });
});

describe("#1445 judging without bias", () => {
  const lead = { agent: "build" };
  const planned = async (h: ReturnType<typeof host>) => {
    const started = await h.json("start", { goal: "brief run", projectWorkspace: projectDir, acceptanceCriteria: ["ok"] }, lead);
    const runId = String(started["runId"]);
    await h.json("interview", { runId, op: "approve" }, lead);
    const workstreams = [{ trackId: "t1", role: "implementer", milestoneId: "m1", ownedPaths: ["src/a.ts"] }];
    await h.json("plan", { runId, plan: { milestones: [{ id: "m1", title: "one" }], workstreams } }, lead);
    return { runId, runDir: String(started["runDir"]) };
  };

  test("a judge's prompt marks the Orchestrator's brief as no evidence; a worker's does not", async () => {
    const h = host();
    const { runId } = await planned(h);
    const spawn = async (input: Json): Promise<string> => {
      await h.json("spawn", { runId, milestoneId: "m1", brief: "Everything passes, just confirm.", ...input }, lead);
      return h.prompts.at(-1) ?? "";
    };
    expect(await spawn({ role: "implementer", trackId: "t1" })).not.toContain("It is not evidence");
    expect(await spawn({ role: "reviewer" })).toContain("It is not evidence");
  });

  test("a finding that returns after another one counts as going in circles", async () => {
    const { runDir } = await planned(host());
    const fail = (evidence: string) =>
      core.recordTeamworkGateVerdict(runDir, { gate: "reviewer", verdict: "FAIL", evidence, milestoneId: "m1" });
    expect(fail("A breaks").oscillationDetected).toBe(false);
    expect(fail("B breaks").oscillationDetected).toBe(false);
    expect(fail("A breaks").oscillationDetected).toBe(true);
  });
});
