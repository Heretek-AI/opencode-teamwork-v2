import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunErrorCode } from "../../src/core/index.ts";
import type {
  PluginContext,
  ToolDefinition,
  ToolEditor,
  ToolInputSchema,
  ToolResult,
} from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing core and the plugin.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-core-store2-xdg-"));
const tempDirs: string[] = [xdgDir];
process.env["XDG_DATA_HOME"] = xdgDir;

const core = await import("../../src/core/index.ts");
const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;
const {
  RunError,
  addMember,
  appendBoardMessage,
  archiveChannel,
  createChannel,
  createRun,
  getMember,
  listMembers,
  loadMembers,
  loadRun,
  loadView,
  readBoard,
  repairBoard,
  repairRun,
  resolveRunDir,
  setDirectoryFsyncFailureHookForTest,
  updateMember,
  validateView,
  writeView,
} = core;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface TestBase {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
}

function freshBase(label: string): TestBase {
  const root = mkdtempSync(join(tmpdir(), `teamwork-p3-core-store2-${label}-`));
  tempDirs.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function catchThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

function expectRunError(fn: () => unknown, code: RunErrorCode): InstanceType<typeof RunError> {
  const error = catchThrown(fn);
  expect(error).toBeInstanceOf(RunError);
  expect(error).not.toBeInstanceOf(RangeError);
  if (!(error instanceof RunError)) throw new Error("expected a RunError");
  expect(error.code).toBe(code);
  return error;
}

interface MembersDoc {
  version: number;
  members: Array<Record<string, unknown>>;
  channels: Array<Record<string, unknown>>;
}

function readMembersDoc(runDir: string): MembersDoc {
  const raw = JSON.parse(readFileSync(join(runDir, "members.json"), "utf8")) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("members.json is not an object");
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record["members"]) || !Array.isArray(record["channels"])) {
    throw new Error("members.json has an unexpected shape");
  }
  return {
    version: record["version"] as number,
    members: record["members"] as Array<Record<string, unknown>>,
    channels: record["channels"] as Array<Record<string, unknown>>,
  };
}

function writeMembersDoc(runDir: string, doc: MembersDoc): void {
  writeFileSync(join(runDir, "members.json"), `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

function cloneRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function channelNames(runDir: string, opts: { dataDir: string }): string[] {
  return loadMembers(runDir, opts).channels.map((channel) => channel.name);
}

function fakeContext(projectDir: string): { ctx: PluginContext; tools: ToolDefinition[] } {
  const tools: ToolDefinition[] = [];
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        const editor: ToolEditor = {
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.push(tool);
          },
        };
        fn(editor);
      },
      hook: () => {},
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  return { ctx, tools };
}

function setupPluginTools(projectDir: string): ToolDefinition[] {
  const captured = fakeContext(projectDir);
  plugin.setup(captured.ctx);
  return captured.tools;
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

describe("#751 channel creator validation", () => {
  test("createChannel accepts registered member names with underscore and digit-leading creators and persists them", () => {
    const base = freshBase("751-valid-creators");
    const run = createRun(base.project, { runId: "run-creators", ...base.opts });
    addMember(run.runDir, { name: "parser_2" }, base.opts);
    addMember(run.runDir, { name: "2fa" }, base.opts);

    const ops = createChannel(run.runDir, { name: "ops", creator: "parser_2" }, base.opts);
    expect(ops.creator).toBe("parser_2");
    const qa = createChannel(run.runDir, { name: "qa", creator: "2fa" }, base.opts);
    expect(qa.creator).toBe("2fa");

    const loaded = loadMembers(run.runDir, base.opts);
    expect(loaded.channels.find((channel) => channel.name === "ops")?.creator).toBe("parser_2");
    expect(loaded.channels.find((channel) => channel.name === "qa")?.creator).toBe("2fa");
  });

  test("createChannel rejects non-member channel-shaped creator without persisting the channel", () => {
    const base = freshBase("751-nonmember-creator");
    const run = createRun(base.project, { runId: "run-ghost-creator", ...base.opts });
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");

    expectRunError(
      () => createChannel(run.runDir, { name: "qa", creator: "ghost-not-member" }, base.opts),
      "invalid_member",
    );
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
    expect(readFileSync(membersPath, "utf8")).toBe(before);
  });

  test("stored channel creator uses member-name rules: valid member loads and invalid name fails closed", () => {
    const base = freshBase("751-stored-creator");
    const validRun = createRun(base.project, { runId: "run-stored-valid", ...base.opts });
    addMember(validRun.runDir, { name: "parser_2" }, base.opts);
    const validDoc = readMembersDoc(validRun.runDir);
    validDoc.channels.push({ name: "ops", topic: "", creator: "parser_2", archived: false });
    writeMembersDoc(validRun.runDir, validDoc);
    expect(channelNames(validRun.runDir, base.opts)).toContain("ops");

    const invalidRun = createRun(base.project, { runId: "run-stored-invalid", ...base.opts });
    const invalidDoc = readMembersDoc(invalidRun.runDir);
    invalidDoc.channels.push({ name: "qa", topic: "", creator: "Bad Creator", archived: false });
    writeMembersDoc(invalidRun.runDir, invalidDoc);
    expectRunError(() => loadMembers(invalidRun.runDir, base.opts), "invalid_member");
  });
});

const boardLineOne = JSON.stringify({
  seq: 1,
  from: "coordinator",
  text: "one",
  mentions: [],
  channel: "main",
  channels: [],
  kind: "message",
});

describe("#755 trailing Unicode-whitespace board line", () => {
  test("trailing NBSP board line stays readable after appendBoardMessage without repair drops", () => {
    const base = freshBase("755-nbsp");
    const run = createRun(base.project, { runId: "run-nbsp", ...base.opts });
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(boardPath, `${boardLineOne}\n\u00a0`, "utf8");

    expect(readBoard(run.runDir, 0, base.opts).length).toBe(1);
    const appended = appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts);
    expect(appended.seq).toBe(2);
    expect(readBoard(run.runDir, 0, base.opts).length).toBe(2);
    const repaired = repairBoard(run.runDir, base.opts);
    expect(repaired.dropped).toBe(0);
    expect(repaired.quarantinePath).toBeNull();
  });

  test("other trailing Unicode whitespace lines remain appendable and readable", () => {
    for (const [index, suffix] of ["\u00a0", "\u2028", "\ufeff"].entries()) {
      const base = freshBase(`755-unicode-${index}`);
      const run = createRun(base.project, { runId: `run-unicode-${index}`, ...base.opts });
      const boardPath = join(run.runDir, "board.jsonl");
      writeFileSync(boardPath, `${boardLineOne}\n${suffix}`, "utf8");

      expect(readBoard(run.runDir, 0, base.opts).length).toBe(1);
      expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts).seq).toBe(2);
      expect(readBoard(run.runDir, 0, base.opts).length).toBe(2);
      expect(repairBoard(run.runDir, base.opts).dropped).toBe(0);
      expect(appendBoardMessage(run.runDir, { from: "coordinator", text: "three" }, base.opts).seq).toBe(3);
      expect(readBoard(run.runDir, 0, base.opts).length).toBe(3);
    }
  });
});

describe("#756 resolveCreatedAt Invalid Date", () => {
  test("createRun, addMember, updateMember, and repairRun reject Invalid Date with invalid_input and no mutation", () => {
    const base = freshBase("756-invalid-date");
    const invalidRunId = "run-invalid-date";
    const invalidRunDir = resolveRunDir(base.project, invalidRunId, base.opts);
    expectRunError(
      () => createRun(base.project, { runId: invalidRunId, ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    expect(existsSync(invalidRunDir)).toBe(false);

    const run = createRun(base.project, { runId: "run-valid-date", ...base.opts });
    addMember(run.runDir, { name: "alice" }, base.opts);
    const membersPath = join(run.runDir, "members.json");
    const beforeAdd = readFileSync(membersPath, "utf8");
    expectRunError(
      () => addMember(run.runDir, { name: "bob" }, { ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    expect(listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const aliceBefore = getMember(run.runDir, "alice", base.opts);
    expectRunError(
      () => updateMember(run.runDir, "alice", { state: "working" }, { ...base.opts, now: new Date(NaN) }),
      "invalid_input",
    );
    const aliceAfter = getMember(run.runDir, "alice", base.opts);
    expect(aliceAfter.state).toBe(aliceBefore.state);
    expect(aliceAfter.updatedAt).toBe(aliceBefore.updatedAt);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const runJsonPath = join(run.runDir, "run.json");
    const beforeRepair = readFileSync(runJsonPath, "utf8");
    expectRunError(
      () =>
        repairRun(
          run.runDir,
          { projectDir: base.project, createdAt: new Date(NaN) },
          base.opts,
        ),
      "invalid_input",
    );
    expect(readFileSync(runJsonPath, "utf8")).toBe(beforeRepair);
  });
});

describe("#757 stored channel validation", () => {
  test("createChannel rejects newline and C0 control characters in topic and does not persist", () => {
    const base = freshBase("757-topic-create");
    const run = createRun(base.project, { runId: "run-topic-create", ...base.opts });
    const membersPath = join(run.runDir, "members.json");
    const before = readFileSync(membersPath, "utf8");
    const badTopics = ["line1\nline2", "line1\rline2", "line1\u0000line2", "line1\u007fline2"];
    for (const [index, topic] of badTopics.entries()) {
      expectRunError(
        () => createChannel(run.runDir, { name: `ops-topic-${index}`, topic }, base.opts),
        "invalid_member",
      );
    }
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
    expect(readFileSync(membersPath, "utf8")).toBe(before);
  });

  test("stored channel topic with newline or control characters fails loadMembers", () => {
    const base = freshBase("757-topic-stored");
    const run = createRun(base.project, { runId: "run-topic-stored", ...base.opts });
    const badTopics = ["line1\nline2", "line1\rline2", "line1\u0000line2", "line1\u007fline2"];
    for (const [index, topic] of badTopics.entries()) {
      const fresh = createRun(base.project, { runId: `run-topic-stored-${index}`, ...base.opts });
      const doc = readMembersDoc(fresh.runDir);
      doc.channels.push({
        name: `ops-stored-${index}`,
        topic,
        creator: "coordinator",
        archived: false,
      });
      writeMembersDoc(fresh.runDir, doc);
      expectRunError(() => loadMembers(fresh.runDir, base.opts), "invalid_member");
    }
    expect(channelNames(run.runDir, base.opts)).toEqual(["main"]);
  });

  test("stored reserved channels all/here fail loadMembers while default main remains accepted", () => {
    const base = freshBase("757-reserved-stored");
    const fresh = createRun(base.project, { runId: "run-default-main", ...base.opts });
    const loaded = loadMembers(fresh.runDir, base.opts);
    expect(loaded.channels.map((channel) => channel.name)).toEqual(["main"]);

    for (const reserved of ["all", "here"]) {
      const run = createRun(base.project, { runId: `run-reserved-${reserved}`, ...base.opts });
      const doc = readMembersDoc(run.runDir);
      doc.channels.push({ name: reserved, topic: "", creator: "coordinator", archived: false });
      writeMembersDoc(run.runDir, doc);
      expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
    }

    expect(loadMembers(fresh.runDir, base.opts).channels.map((channel) => channel.name)).toEqual(["main"]);
  });
});

describe("#758 RunError.published on createRun rollback", () => {
  test("intermediate directory fsync failure after rollback reports published=false and removes the run dir", () => {
    const base = freshBase("758-rollback");
    const runId = "run-pub";
    const runDir = resolveRunDir(base.project, runId, base.opts);
    try {
      setDirectoryFsyncFailureHookForTest(
        (dir) => dir === runDir && existsSync(join(dir, "board.jsonl")) && !existsSync(join(dir, "run.json")),
      );
      const error = expectRunError(
        () => createRun(base.project, { runId, ...base.opts }),
        "io",
      );
      expect(error.published).toBe(false);
      expect(existsSync(runDir)).toBe(false);
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
  });

  test("final run.json directory fsync failure reports published=true and preserves the run", () => {
    const base = freshBase("758-published");
    const runId = "run-published";
    const runDir = resolveRunDir(base.project, runId, base.opts);
    try {
      setDirectoryFsyncFailureHookForTest(
        (dir) => dir === runDir && existsSync(join(dir, "run.json")),
      );
      const error = expectRunError(
        () => createRun(base.project, { runId, ...base.opts }),
        "io",
      );
      expect(error.published).toBe(true);
      expect(existsSync(runDir)).toBe(true);
      expect(existsSync(join(runDir, "run.json"))).toBe(true);
      expect(loadRun(runDir, base.opts).runId).toBe(runId);
    } finally {
      setDirectoryFsyncFailureHookForTest(null);
    }
  });
});

function baseView(asOfSeq: number): Record<string, unknown> {
  return {
    version: 1,
    as_of_seq: asOfSeq,
    updated_at: "2026-12-25T00:00:00.000Z",
    headline: "headline",
    phase: { label: "phase", index: 0, total: 1 },
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    goal: "goal",
    running_summary: "summary",
    threads: [{ id: "t1" }],
  };
}

describe("#707 view safe integers", () => {
  test("validateView and writeView reject unsafe-integer as_of_seq and through_seq without writing view.json", () => {
    const base = freshBase("707-invalid-fresh");
    const run = createRun(base.project, { runId: "run-view-invalid", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    const unsafeAsOf = { ...baseView(1), as_of_seq: 1e100 };
    const unsafeAck = {
      ...baseView(1),
      feedback_ack: { through_seq: 1e100, text: "ack" },
    };

    expectRunError(() => validateView(unsafeAsOf), "invalid_view");
    expectRunError(() => writeView(run.runDir, unsafeAsOf, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);
    expectRunError(() => validateView(unsafeAck), "invalid_view");
    expectRunError(() => writeView(run.runDir, unsafeAck, base.opts), "invalid_view");
    expect(existsSync(viewPath)).toBe(false);
    expect(loadView(run.runDir, base.opts)).toBeUndefined();

    expect(writeView(run.runDir, baseView(5), base.opts).as_of_seq).toBe(5);
    expect(loadView(run.runDir, base.opts)?.as_of_seq).toBe(5);
    expect(writeView(run.runDir, baseView(6), base.opts).as_of_seq).toBe(6);
  });

  test("rejected unsafe view does not overwrite a stored normal view or wedge it", () => {
    const base = freshBase("707-no-overwrite");
    const run = createRun(base.project, { runId: "run-view-stored", ...base.opts });
    const viewPath = join(run.runDir, "view.json");
    writeView(run.runDir, baseView(5), base.opts);
    const storedBytes = readFileSync(viewPath, "utf8");

    expectRunError(
      () => writeView(run.runDir, { ...baseView(1), as_of_seq: 1e100 }, base.opts),
      "invalid_view",
    );
    expect(readFileSync(viewPath, "utf8")).toBe(storedBytes);
    expect(loadView(run.runDir, base.opts)?.as_of_seq).toBe(5);

    expectRunError(
      () =>
        writeView(
          run.runDir,
          { ...baseView(1), feedback_ack: { through_seq: 1e100, text: "ack" } },
          base.opts,
        ),
      "invalid_view",
    );
    expect(readFileSync(viewPath, "utf8")).toBe(storedBytes);
    expect(writeView(run.runDir, baseView(6), base.opts).as_of_seq).toBe(6);
  });

  test("plugin view_write schema bounds as_of_seq and feedback_ack.through_seq to MAX_SAFE_INTEGER", () => {
    const base = freshBase("707-schema");
    const tools = setupPluginTools(base.project);
    const viewWrite = toolByName(tools, "view_write");
    const viewSchema = viewWrite.input.properties["view"];
    expect(viewSchema).toBeDefined();
    if (!viewSchema) throw new Error("view schema missing");
    const viewProperties = viewSchema.properties;
    expect(viewProperties).toBeDefined();
    if (!viewProperties) throw new Error("view schema properties missing");
    expect(viewProperties["as_of_seq"]?.maximum).toBe(9007199254740991);
    const feedbackSchema = viewProperties["feedback_ack"] as ToolInputSchema | undefined;
    expect(feedbackSchema?.properties?.["through_seq"]?.maximum).toBe(9007199254740991);
  });

  test("plugin view_write execute rejects unsafe as_of_seq with ERROR content and writes no view.json", async () => {
    const base = freshBase("707-plugin-execute");
    const tools = setupPluginTools(base.project);
    const createdResult = await toolByName(tools, "run_create").execute({ goal: "view guard" });
    const createdText = resultText(createdResult);
    expect(createdText.startsWith("ERROR:")).toBe(false);
    const created = JSON.parse(createdText) as Record<string, unknown>;
    if (typeof created["runId"] !== "string" || typeof created["path"] !== "string") {
      throw new Error("run_create response missing runId/path");
    }
    const runId = created["runId"];
    const runDir = created["path"];
    const viewPath = join(runDir, "view.json");

    const result = await toolByName(tools, "view_write").execute(
      { runId, view: { ...baseView(1), as_of_seq: 1e100 } },
      { agent: "narrator" },
    );
    const text = resultText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    expect(text.includes("invalid_view") || text.includes("as_of_seq")).toBe(true);
    expect(existsSync(viewPath)).toBe(false);
  });
});

describe("#794 members.json parser guards", () => {
  test("stored reserved member name all with worker role fails closed", () => {
    const base = freshBase("794-reserved-all");
    const run = createRun(base.project, { runId: "run-reserved-all", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const coordinator = doc.members.find((member) => member["name"] === "coordinator");
    if (!coordinator) throw new Error("default coordinator member missing");
    const reserved = cloneRecord(coordinator);
    reserved["name"] = "all";
    reserved["role"] = "worker";
    doc.members.push(reserved);
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("stored coordinator with worker role fails closed while trusted coordinator/role coordinator loads", () => {
    const base = freshBase("794-reserved-coordinator");
    const trustedRun = createRun(base.project, { runId: "run-trusted-coordinator", ...base.opts });
    const trusted = loadMembers(trustedRun.runDir, base.opts).members.find(
      (member) => member.name === "coordinator",
    );
    expect(trusted?.role).toBe("coordinator");

    const run = createRun(base.project, { runId: "run-coordinator-worker", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const coordinator = doc.members.find((member) => member["name"] === "coordinator");
    if (!coordinator) throw new Error("default coordinator member missing");
    coordinator["role"] = "worker";
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("duplicate stored member names fail closed", () => {
    const base = freshBase("794-duplicate-member");
    const run = createRun(base.project, { runId: "run-dup-member", ...base.opts });
    addMember(run.runDir, { name: "alice" }, base.opts);
    const doc = readMembersDoc(run.runDir);
    const alice = doc.members.find((member) => member["name"] === "alice");
    if (!alice) throw new Error("alice member missing");
    doc.members.push(cloneRecord(alice));
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });

  test("duplicate stored channel names fail closed", () => {
    const base = freshBase("794-duplicate-channel");
    const run = createRun(base.project, { runId: "run-dup-channel", ...base.opts });
    const doc = readMembersDoc(run.runDir);
    const main = doc.channels.find((channel) => channel["name"] === "main");
    if (!main) throw new Error("default main channel missing");
    doc.channels.push(cloneRecord(main));
    writeMembersDoc(run.runDir, doc);
    expectRunError(() => loadMembers(run.runDir, base.opts), "invalid_member");
  });
});

describe("#796 archived-channel refusal on addMember/updateMember", () => {
  test("addMember and updateMember refuse archived channels without partial mutation", () => {
    const base = freshBase("796-archived");
    const run = createRun(base.project, { runId: "run-archived", ...base.opts });
    createChannel(run.runDir, { name: "ops" }, base.opts);
    addMember(run.runDir, { name: "alice" }, base.opts);
    archiveChannel(run.runDir, "ops", base.opts);
    const membersPath = join(run.runDir, "members.json");

    const beforeAdd = readFileSync(membersPath, "utf8");
    expectRunError(
      () => addMember(run.runDir, { name: "bob", channels: ["ops"] }, base.opts),
      "invalid_member",
    );
    expect(listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeAdd);

    const aliceBefore = getMember(run.runDir, "alice", base.opts);
    const beforeUpdate = readFileSync(membersPath, "utf8");
    expectRunError(
      () => updateMember(run.runDir, "alice", { channels: ["ops"] }, base.opts),
      "invalid_member",
    );
    const aliceAfter = getMember(run.runDir, "alice", base.opts);
    expect(aliceAfter.channels).toEqual([]);
    expect(aliceAfter.channels).toEqual(aliceBefore.channels);
    expect(aliceAfter.updatedAt).toBe(aliceBefore.updatedAt);
    expect(readFileSync(membersPath, "utf8")).toBe(beforeUpdate);
  });
});
