import { describe, expect, test } from "bun:test";
import {
  digestOf, initialAgentsView, listAgents, pressAgents, pressSearch, renderAgents, seenRequest, shownAgents,
  type Agent, type AgentKey, type AgentRequest, type AgentsInput, type AgentSession, type AgentsView, type SeenRequest,
} from "../../src/tui/agents.ts";
import { APPROVAL_ARM_MS, widthOf } from "../../src/tui/model.ts";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const MINUTE = 60_000;
const DAY = 86_400_000;

const session = (id: string, age: number, extra: Partial<AgentSession> = {}): AgentSession => ({
  id, title: `Title ${id}`, location: { directory: "/work/app" },
  time: { created: NOW - age, updated: NOW - age, idle: NOW - age, viewed: NOW - age }, ...extra,
});
const unread = (id: string, age: number, extra: Partial<AgentSession> = {}): AgentSession =>
  session(id, age, { time: { created: 0, updated: NOW - age, idle: NOW - age, viewed: 0 }, ...extra });
const request = (id: string, sessionID: string, kind: AgentRequest["kind"] = "approval"): AgentRequest => ({
  id, sessionID, kind, summary: `shell ${id}`, at: NOW - MINUTE,
});
const agents = (input: Partial<AgentsInput> & { active?: string[] }): Agent[] =>
  listAgents({ sessions: [], requests: [], workers: [], pinned: [], marked: [], open: null, ...input, running: (id) => input.active?.includes(id) ?? false }, NOW);
const view = (extra: Partial<AgentsView> = {}): AgentsView => ({ ...initialAgentsView(null), ...extra });
const press = (list: Agent[], state: AgentsView, key: AgentKey, now = NOW) => pressAgents(list, state, key, now, { hidden: 0, seen: null });
/** A person who looks at each drawing: `press` answers what was on screen since `since`. */
function reader(size = { width: 60, height: 20 }) {
  let seen: SeenRequest | null = null;
  let hidden = 0;
  return {
    look: (list: Agent[], state: AgentsView, now: number) => {
      const screen = renderAgents(list, state, size, true, null, now);
      seen = seenRequest(seen, screen.request, now);
      hidden = screen.hidden;
      return screen.lines.map((line) => line.segs.map((seg) => seg.text).join("")).join("\n");
    },
    press: (list: Agent[], state: AgentsView, key: AgentKey, now: number) => pressAgents(list, state, key, now, { hidden, seen }),
  };
}
const text = (list: Agent[], state: AgentsView, width = 60, height = 14): string[] =>
  renderAgents(list, state, { width, height }, true, null, NOW).lines.map((line) => line.segs.map((seg) => seg.text).join(""));

describe("which conversations need the person", () => {
  test("sections go from pinned and waiting to old", () => {
    const list = agents({
      sessions: [
        session("old", 9 * DAY), session("recent", DAY), unread("unread", MINUTE), session("busy", MINUTE), session("asks", 2 * DAY),
        unread("broken", MINUTE, { outcome: "failed" }), session("pin", 30 * DAY), session("gone", MINUTE, { time: { created: 0, updated: NOW, archived: NOW } }),
      ],
      active: ["busy", "asks"], requests: [request("r1", "asks")], pinned: ["pin"],
    });
    expect(list.map((agent) => [agent.id, agent.section])).toEqual([
      ["pin", "Pinned"], ["broken", "Needs you"], ["asks", "Needs you"], ["busy", "Working"], ["unread", "Unread"], ["recent", "Recent"], ["old", "Older"],
    ]);
  });

  test("workers and subagents show through the conversation they work for", () => {
    const list = agents({
      sessions: [session("lead", MINUTE), session("parser", MINUTE), session("helper", MINUTE, { parentID: "parser" })],
      workers: [{ sessionID: "parser", owner: "lead", name: "parser" }],
      active: ["parser", "helper"], requests: [request("r1", "parser")],
    });
    expect(list.map((agent) => agent.id)).toEqual(["lead"]);
    expect(list[0]?.requests[0]?.from).toBe("parser");
    expect(press(list, view(), "s").effect).toEqual({ type: "stop", ids: ["parser", "helper"] });
    expect(text(list, view()).join("\n")).toContain("parser: Approve");
  });

  test("two sessions that name each other as owner cannot hang the list", () => {
    const list = agents({ sessions: [session("a", 0, { parentID: "b" }), session("b", 0, { parentID: "a" }), session("c", 0)] });
    expect(list.map((agent) => agent.id)).toContain("c");
  });

  test("the open conversation is read; one marked by hand is not", () => {
    const sessions = [unread("open", MINUTE), session("marked", MINUTE)];
    const list = agents({ sessions, open: "open", marked: ["marked", "open"] });
    expect(list.map((agent) => [agent.id, agent.unread])).toEqual([["marked", true], ["open", false]]);
  });

  test("a request nobody answered for a week no longer claims attention", () => {
    expect(agents({ sessions: [session("a", 8 * DAY)], requests: [request("r1", "a")] })[0]?.section).toBe("Older");
  });
});

describe("workers", () => {
  const workers = [{ sessionID: "parser", owner: "lead", name: "parser" }];

  test("one whose owner is not listed shows by itself while it runs", () => {
    const sessions = [session("parser", MINUTE), session("idle", MINUTE, { parentID: "older" })];
    const list = agents({ sessions, workers, active: ["parser"], requests: [request("r1", "parser")] });
    expect(list.map((agent) => [agent.id, agent.section])).toEqual([["parser", "Needs you"]]);
  });

  test("one that asks now needs the person, however long its owner has been quiet", () => {
    const list = agents({ sessions: [session("lead", 9 * DAY), session("parser", MINUTE)], workers, active: ["parser"], requests: [request("r1", "parser")] });
    expect(list.map((agent) => [agent.id, agent.section])).toEqual([["lead", "Needs you"]]);
  });
});

describe("requests of unlisted workers", () => {
  test("still claim attention for their owner", () => {
    const list = agents({ sessions: [session("lead", DAY)], workers: [{ sessionID: "gone", owner: "lead", name: "gone" }], requests: [request("r1", "gone")] });
    expect(list.map((agent) => [agent.id, agent.section])).toEqual([["lead", "Needs you"]]);
  });
});

describe("keys", () => {
  test("a key answers only the request on screen", () => {
    const requests = [{ ...request("later", "a"), at: NOW - 1 }, { ...request("first", "a", "question"), at: NOW - MINUTE }];
    const list = agents({ sessions: [session("a", MINUTE)], requests, active: ["a"] });
    const person = reader();
    const open = view({ selected: "a", dock: "open" });
    person.look(list, open, NOW - MINUTE);
    expect(person.press(list, open, "1", NOW).effect).toMatchObject({ type: "notice" });
  });

  test("a held key does not approve the request that takes the place of an answered one", () => {
    const both = agents({ sessions: [session("a", MINUTE)], requests: [request("r1", "a"), request("r2", "a")], active: ["a"] });
    const next = agents({ sessions: [session("a", MINUTE)], requests: [request("r2", "a")], active: ["a"] });
    const person = reader();
    const open = view({ selected: "a", dock: "open" });
    person.look(both, open, NOW - MINUTE);
    expect(person.press(both, open, "1", NOW).effect).toMatchObject({ type: "reply", request: { id: "r1" } });
    expect(person.press(next, open, "1", NOW).effect).toBeUndefined();
    person.look(next, open, NOW);
    expect(person.press(next, open, "1", NOW + APPROVAL_ARM_MS - 1).effect).toBeUndefined();
    expect(person.press(next, open, "1", NOW + APPROVAL_ARM_MS).effect).toMatchObject({ type: "reply", request: { id: "r2" } });
  });

  test("a command is approved only after its whole text was on screen", () => {
    const list = agents({ sessions: [session("a", MINUTE)], requests: [request("r1", "a")], active: ["a"] });
    const person = reader();
    const closed = view({ selected: "a" });
    expect(person.look(list, closed, NOW - MINUTE)).not.toContain("shell r1");
    const opened = person.press(list, closed, "1", NOW);
    expect(opened.effect).toBeUndefined();
    expect(person.look(list, opened.view, NOW)).toContain("shell r1");
    expect(person.press(list, opened.view, "1", NOW + 1).effect).toBeUndefined();
    const help = { ...opened.view, help: true };
    expect(person.look(list, help, NOW + 5_000)).not.toContain("shell r1");
    person.look(list, opened.view, NOW + 9_000);
    expect(person.press(list, opened.view, "1", NOW + 9_001).effect).toBeUndefined();
    expect(person.press(list, opened.view, "1", NOW + 9_000 + APPROVAL_ARM_MS).effect).toMatchObject({ type: "reply", decision: "once" });
  });

  test("a command that never fits the panel is answered in the chat", () => {
    const long = { ...request("r1", "a"), summary: `shell ${"echo harmless && ".repeat(30)}DANGER` };
    const list = agents({ sessions: [session("a", MINUTE)], requests: [long], active: ["a"] });
    const person = reader({ width: 40, height: 12 });
    let state = view({ selected: "a" });
    for (const dock of ["open", "tall"]) {
      expect(person.look(list, state, NOW - MINUTE)).not.toContain("DANGER");
      state = person.press(list, state, "1", NOW).view;
      expect(state.dock).toBe(dock as AgentsView["dock"]);
    }
    person.look(list, state, NOW - MINUTE);
    expect(person.press(list, state, "1", NOW).effect).toMatchObject({ type: "open", id: "a" });
    const roomy = reader({ width: 40, height: 60 });
    expect(roomy.look(list, state, NOW - MINUTE)).toContain("DANGER");
    expect(roomy.press(list, state, "1", NOW).effect).toMatchObject({ type: "reply" });
  });

  test("a worker's command that never fits opens the worker's chat, not its owner's", () => {
    const long = { ...request("r1", "child"), summary: `shell ${"echo harmless && ".repeat(30)}DANGER` };
    const list = agents({ sessions: [session("lead", MINUTE), session("child", MINUTE, { parentID: "lead" })], requests: [long], active: ["child"] });
    const person = reader({ width: 40, height: 12 });
    const state = view({ selected: "lead", dock: "tall" });
    person.look(list, state, NOW - MINUTE);
    expect(person.press(list, state, "1", NOW).effect).toMatchObject({ type: "open", id: "child" });
    expect(press(list, view(), "return").effect).toEqual({ type: "open", id: "lead" });
  });

  test("a list that could not be refreshed says so", () => {
    const list = agents({ sessions: [session("a", MINUTE)] });
    const { lines } = renderAgents(list, view(), { width: 60, height: 14 }, true, null, NOW, "connection refused");
    expect(lines).toHaveLength(14);
    expect(lines.at(-1)?.segs.map((seg) => seg.text).join("")).toContain("Not up to date: connection refused");
  });

  const asking = agents({ sessions: [session("a", MINUTE), session("b", 2 * MINUTE)], requests: [request("r1", "a")], active: ["a"] });

  test("the same rule holds for denying, and for a row nobody chose yet", () => {
    const person = reader();
    const first = person.press(asking, view(), "2", NOW - MINUTE);
    expect(first.effect).toBeUndefined();
    expect(first.view).toMatchObject({ selected: "a", dock: "open" });
    person.look(asking, first.view, NOW);
    expect(person.press(asking, first.view, "2", NOW + APPROVAL_ARM_MS - 1).effect).toBeUndefined();
    expect(person.press(asking, first.view, "2", NOW + APPROVAL_ARM_MS).effect).toMatchObject({ type: "reply", decision: "reject" });
  });

  test("a question opens where it was asked", () => {
    const list = agents({ sessions: [session("lead", MINUTE), session("child", MINUTE, { parentID: "lead" })], requests: [request("q", "child", "question")] });
    expect(press(list, view(), "return").effect).toEqual({ type: "open", id: "child" });
    expect(press(list, view(), "1").effect).toMatchObject({ type: "notice" });
  });

  test("moving stops at the ends, and the end of Older loads more", () => {
    const many = agents({ sessions: Array.from({ length: 50 }, (_, index) => session(`s${index}`, 10 * DAY + index)) });
    expect(shownAgents(many, view())).toHaveLength(20);
    const end = press(many, view(), "shift+g").view;
    expect(end.selected).toBe("s19");
    expect(shownAgents(many, end)).toHaveLength(40);
    expect(press(many, view(), "k").view.selected).toBe("s0");
  });

  test("search filters by title and workspace, past the section limits", () => {
    const list = agents({ sessions: [...Array.from({ length: 30 }, (_, index) => session(`s${index}`, index)), session("api", 40, { location: { directory: "/work/api" } })] });
    expect(shownAgents(list, view())).toHaveLength(10);
    let state = press(list, view(), "/").view;
    for (const key of ["w", ":", "a", "p", "i"]) state = pressSearch(list, state, key).view;
    expect(shownAgents(list, state).map((agent) => agent.id)).toEqual(["api"]);
    expect(pressSearch(list, state, "backspace").view.search).toBe("w:ap");
    state = pressSearch(list, state, "return").view;
    expect(state.searching).toBe(false);
    expect(press(list, state, "escape").view.search).toBe("");
    expect(press(list, view(), "escape").effect).toEqual({ type: "focus-chat" });
  });

  test("space opens the digest, grows it only when something is cut, then closes it", () => {
    const open = pressAgents(asking, view(), "space", NOW, { hidden: 0, seen: null }).view;
    expect(open.dock).toBe("open");
    expect(pressAgents(asking, open, "space", NOW, { hidden: 0, seen: null }).view.dock).toBe("closed");
    const tall = pressAgents(asking, open, "space", NOW, { hidden: 5, seen: null }).view;
    expect(tall.dock).toBe("tall");
    expect(pressAgents(asking, tall, "space", NOW, { hidden: 5, seen: null }).view.dock).toBe("closed");
  });

  test("nothing listed, nothing done", () => {
    for (const key of ["return", "1", "p", "u", "s", "f2", "f3", "f4", "j"] as const) expect(press([], view(), key).effect).toBeUndefined();
    expect(press([], view(), "n").effect).toEqual({ type: "new" });
  });
});

describe("drawing", () => {
  test("fills its box exactly, at every size and state", () => {
    const list = agents({
      sessions: [session("日本語".repeat(20), MINUTE), ...Array.from({ length: 40 }, (_, index) => unread(`s${index}`, index * DAY))],
      requests: [request("r1", "s3")], active: ["s3"],
    });
    const digest = { prompt: "Fix the parser ".repeat(20), latest: "Done.\n".repeat(30), steps: 4 };
    for (const state of [view(), view({ dock: "open" }), view({ dock: "tall" }), view({ help: true }), view({ searching: true, search: "title" })])
      for (const width of [20, 38, 70, 140])
        for (const height of [6, 14, 40]) {
          const { lines } = renderAgents(list, state, { width, height }, true, digest, NOW);
          expect(lines).toHaveLength(height);
          for (const line of lines) expect(line.segs.reduce((sum, seg) => sum + widthOf(seg.text), 0)).toBeLessThanOrEqual(width);
        }
  });

  test("the selected row stays in view", () => {
    const list = agents({ sessions: Array.from({ length: 60 }, (_, index) => unread(`s${index}`, index)) });
    expect(text(list, view({ selected: "s45" }), 40, 10).join("\n")).toContain("Title s45");
  });

  test("the digest shows the last prompt and what came of it", () => {
    const messages = [
      { type: "user", text: "first" }, { type: "assistant", content: [{ type: "text", text: "old" }] },
      { type: "user", text: "Fix \u001b[31mit" }, { type: "synthetic", text: "x" },
      { type: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool", name: "shell", state: { status: "running", input: { command: "bun test" } } }] },
    ];
    expect(digestOf(messages)).toEqual({ prompt: "Fix it", latest: "shell bun test", steps: 1 });
    expect(digestOf([])).toEqual({ prompt: null, latest: null, steps: 0 });
  });
});
