import { describe, expect, test } from "bun:test";
import type { UiMember, UiPost, UiRun } from "../../src/plugin/ui-contract.ts";
import {
  APPROVAL_ARM_MS, clean, directMessage, initialView, liveState, press, ReadableRequests, render, screenText, selectedPost, statusRow, toLive, truncate, widthOf, wrap,
  type Key, type Live, type View,
} from "../../src/tui/model.ts";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const SIZE = { width: 100, height: 24 };

const member = (name: string, extra: Partial<UiMember> = {}): UiMember => ({
  name, role: "worker", state: "working", sessionID: `ses_${name}`, parent: null, model: null, workspace: null,
  lastPostSeq: null, lastPostAt: null, parked: false, ...extra,
});
const post = (seq: number, from: string, text: string, extra: Partial<UiPost> = {}): UiPost => ({
  id: `post-${seq}`, seq, from, to: [], channel: "main", kind: "message", text, at: "2026-12-30T11:59:00.000Z", ...extra,
});
const run = (extra: Partial<UiRun> = {}): UiRun => ({
  runId: "run-1", mode: "swarm", title: "Speed up the parser", conversationID: "ses_coordinator", finished: false,
  postCount: 3, members: [member("coordinator"), member("parser"), member("bench")],
  posts: [post(1, "coordinator", "Split the work"), post(2, "parser", "On it"), post(3, "bench", "Baseline is 118 ms")],
  artifacts: [], teamwork: null, ...extra,
});
const approval = { id: "per_1", sessionID: "ses_bench", kind: "approval" as const, summary: "read .env" };
const live = (value = run(), pending: Parameters<typeof toLive>[2] = []): Live => toLive(value, () => "idle", pending);
const keys = (state: Live, view: View, ...pressed: Key[]) =>
  pressed.reduce((result, key) => press(state, result.view, key, SIZE), { view } as ReturnType<typeof press>);
const row = (state: Live, width: number): string => statusRow(state, width, NOW).segs.map((seg) => seg.text).join("");

describe("text written by agents", () => {
  test("cannot move the cursor, recolour, or reorder what the person reads", () => {
    expect(clean("\u001b[2J\u001b]0;title\u0007ok\u202egnp\u0008")).toBe("okgnp");
    expect(clean("a\r\nb\tc")).toBe("a\nb  c");
  });

  test("wraps and cuts by columns, not characters", () => {
    expect(widthOf(truncate("日本語のテキスト", 7))).toBeLessThanOrEqual(7);
    for (const line of wrap("- a list item that is long enough to wrap 日本語日本語日本語", 14)) expect(widthOf(line)).toBeLessThanOrEqual(14);
    expect(wrap("- one two three", 9)).toEqual(["- one two", "  three"]);
    expect(wrap("日", 1)).toEqual([""]);
  });
});

describe("live state", () => {
  test("a member parked in board_wait waits even though its session looks busy", () => {
    expect(liveState(member("a", { parked: true }), "running")).toBe("waiting");
    expect(liveState(member("a"), "running")).toBe("active");
    expect(liveState(member("a"), "idle")).toBe("stopped");
    expect(liveState(member("a", { state: "killed" }), "running")).toBe("killed");
  });
});

describe("board of a /teamwork run", () => {
  test("says when the run needs the person", () => {
    const teamwork = { phase: "verifying", route: "general", integrityMode: "development", approved: true, generation: 1, milestones: [], workspace: "/w" };
    const board = (value: UiRun) => screenText(render(live(value), initialView("board"), SIZE, NOW));
    expect(board(run({ mode: "teamwork", teamwork }))).not.toContain("stalled");
    expect(board(run({ mode: "teamwork", teamwork: { ...teamwork, stalled: true } }))).toContain("stalled, needs you · verifying");
  });
});

describe("status row", () => {
  test("a waiting worker beats everything else, and its keys survive a narrow terminal", () => {
    const waiting = live(run(), [approval]);
    expect(row(waiting, 100)).toContain("@bench needs approval: read .env");
    for (const width of [42, 60, 100]) {
      expect(row(waiting, width)).toContain("ctrl+k approve");
      expect(widthOf(row(waiting, width))).toBeLessThanOrEqual(width);
    }
  });

  test("a long title never hides that a request needs review", () => {
    const state = live(run({ title: "x".repeat(300), artifacts: [{ id: "request", title: "Request", updatedAt: "", needsReview: true }] }));
    expect(row(state, 70)).toContain("Request ready for your review");
    expect(row(state, 70)).toContain("ctrl+r review");
  });

  test("otherwise shows the newest post", () => {
    expect(row(live(), 100)).toContain("@bench Baseline is 118 ms");
    expect(row(live(), 100)).toContain("3 posts · alt+s board");
  });
});

describe("board", () => {
  test("every row fits at every size", () => {
    for (const width of [30, 46, 69, 70, 100, 200]) {
      const screen = render(live(run(), [approval]), initialView("board"), { width, height: 20 }, NOW);
      for (const line of [...screen.header, ...screen.footer]) expect(widthOf(line.segs.map((seg) => seg.text).join(""))).toBeLessThanOrEqual(width);
      expect(screen.panes.reduce((sum, pane) => sum + pane.width, 0)).toBeLessThanOrEqual(width);
      expect(screenText(screen)).toContain("Baseline");
    }
  });

  test("following shows the newest post; moving up pauses, shift+g resumes", () => {
    const paused = keys(live(), initialView("board"), "k").view;
    expect(paused).toMatchObject({ follow: false, post: "post-2" });
    const grown = live(run({ posts: [...run().posts, post(4, "parser", "Done")], postCount: 4 }));
    expect(keys(grown, paused, "return").view).toMatchObject({ messageOpen: true, post: "post-2" });
    expect(keys(grown, paused, "shift+g").view).toMatchObject({ follow: true, post: "post-4" });
  });

  test("the chosen post and the New divider survive posts scrolling away and gates without a number", () => {
    const gate = post(0, "reviewer", "PASS on m1", { id: "gate-1", seq: null, kind: "gate", channel: "gates" });
    const before = run({ posts: [post(400, "parser", "old"), post(401, "bench", "chosen"), gate] });
    const view = { ...keys(live(before), initialView("board", "gate-1"), "k").view };
    expect(view.post).toBe("post-401");
    const after = live(run({ posts: [post(401, "bench", "chosen"), gate, post(402, "parser", "fresh")] }));
    expect(selectedPost(after.run, view)?.text).toBe("chosen");
    const text = screenText(render(after, view, SIZE, NOW, null));
    expect(text.indexOf(" New ")).toBeGreaterThan(text.indexOf("PASS on m1"));
    expect(text.indexOf(" New ")).toBeLessThan(text.indexOf("fresh"));
    expect(text).not.toContain("#null");
  });

  test("p shows one author, escape backs out one step at a time, then closes", () => {
    const state = live();
    const filtered = keys(state, initialView("board"), "p").view;
    expect(filtered.filter).toBe("bench");
    const text = screenText(render(state, filtered, SIZE, NOW));
    expect(text).toContain("Baseline");
    expect(text).not.toContain("On it");
    const back = keys(state, filtered, "escape");
    expect(back.view.filter).toBeNull();
    expect(back.effect).toBeUndefined();
    expect(keys(state, back.view, "escape").effect).toEqual({ type: "close" });
  });

  test("o opens the author's conversation and m writes to them", () => {
    expect(keys(live(), initialView("board"), "o").effect).toEqual({ type: "open-session", sessionID: "ses_bench" });
    expect(keys(live(), initialView("board"), "m").effect).toEqual({ type: "message", member: "bench" });
  });

  test("an empty run renders and ignores every movement", () => {
    const empty = live(run({ members: [], posts: [], postCount: 0 }));
    expect(screenText(render(empty, initialView("board"), SIZE, NOW))).toContain("No posts yet");
    expect(keys(empty, initialView("board"), "j", "k", "return", "space", "p", "m").effect).toBeUndefined();
  });
});

describe("workers", () => {
  const state = live(run(), [approval]);
  const view = { ...initialView("workers"), member: "bench" };

  test("shows who needs approval and approves or denies only them", () => {
    expect(screenText(render(state, view, SIZE, NOW))).toContain("bench");
    expect(keys(state, view, "shift+a").effect).toEqual({ type: "approve", pending: { ...approval, member: "bench" } });
    expect(keys(state, view, "shift+d").effect).toEqual({ type: "deny", pending: { ...approval, member: "bench" } });
    expect(keys(state, { ...view, member: "parser" }, "shift+a").effect?.type).toBe("notice");
  });

  test("approves one request at a time, the one shown first", () => {
    const two = live(run(), [approval, { ...approval, id: "per_2", summary: "shell rm -rf build" }]);
    expect(keys(two, view, "shift+a").effect).toEqual({ type: "approve", pending: { ...approval, member: "bench" } });
  });

  test("a request can be approved only once all of it could be read", () => {
    const long = live(run(), [{ ...approval, summary: `shell ${"echo harmless && ".repeat(8)}rm -rf build` }]);
    const [ask] = long.pending;
    if (ask === undefined) throw new Error("nothing pending");
    const readable = new ReadableRequests();
    const draw = (width: number, at: number): void => readable.drew("status", [statusRow(long, width, NOW)], long.pending, at);
    draw(100, NOW);
    expect(readable.state(ask.id, NOW + 60_000)).toBe("unread");
    draw(300, NOW);
    draw(300, NOW + 100);
    expect(readable.state(ask.id, NOW + APPROVAL_ARM_MS - 1)).toBe("just shown");
    expect(readable.state(ask.id, NOW + APPROVAL_ARM_MS)).toBe("readable");
    draw(100, NOW + 1_000);
    expect(readable.state(ask.id, NOW + 60_000)).toBe("unread");
    // The details beside the worker list wrap it, so there it is whole.
    const { panes } = render(long, view, { width: 120, height: 30 }, NOW);
    readable.drew("panel", panes.flatMap((pane) => pane.lines), long.pending, NOW);
    expect(readable.state(ask.id, NOW + 60_000)).toBe("readable");
    readable.gone("panel");
    expect(readable.state(ask.id, NOW + 60_000)).toBe("unread");
  });

  test("a request hidden behind a longer one that contains its words still counts as unread", () => {
    const first = { ...approval, sessionID: "ses_parser", summary: "shell rm -rf /safe" };
    const both = live(run(), [first, { ...approval, id: "per_2", summary: "shell rm -rf /" }]);
    const readable = new ReadableRequests();
    readable.drew("status", [statusRow(both, 200, NOW)], both.pending, NOW);
    const narrow = render(both, { ...view, member: "parser" }, { width: 90, height: 24 }, NOW);
    readable.drew("panel", [...narrow.panes.flatMap((pane) => pane.lines), ...narrow.footer], both.pending, NOW);
    expect(both.pending.map((ask) => [ask.id, readable.state(ask.id, NOW + 60_000)])).toEqual([["per_1", "readable"], ["per_2", "unread"]]);
  });

  test("a joined conversation that left no longer asks through the swarm", () => {
    const joined = (state: UiMember["state"]) => live(run({ members: [member("bench", { joined: true, state })] }), [approval]);
    expect(joined("working").pending).toHaveLength(1);
    expect(joined("killed").pending).toEqual([]);
  });

  test("shift+k asks to remove the selected worker", () => {
    expect(keys(state, view, "shift+k").effect).toEqual({ type: "kill", member: "bench", joined: false });
  });
});

describe("artifacts", () => {
  const files = [
    { id: "request", title: "Request", updatedAt: "", needsReview: true },
    { id: "plan", title: "Plan", updatedAt: "", needsReview: false },
  ];
  const state = live(run({ mode: "teamwork", artifacts: files }));

  test("only the artifact that needs review can be approved or sent back", () => {
    const view = { ...initialView("artifacts"), artifact: "request" };
    expect(keys(state, view, "shift+a").effect).toEqual({ type: "approve-request" });
    expect(keys(state, view, "c").effect).toEqual({ type: "revise-request" });
    expect(keys(state, { ...view, artifact: "plan" }, "shift+a").effect?.type).toBe("notice");
  });

  test("shows the document's text", () => {
    const view = { ...initialView("artifacts"), artifact: "request" };
    expect(screenText(render(state, view, SIZE, NOW, "# Build notes\nR1. Create notes"))).toContain("R1. Create notes");
  });
});

describe("@worker prompts", () => {
  test("go to that worker alone, and only when it exists", () => {
    expect(directMessage(run(), "@parser use the fixture\nplease ")).toEqual({ member: "parser", text: "use the fixture\nplease" });
    for (const prompt of ["@nobody hi", "@parser", "ask @parser hi", "@src/parser.ts explain"]) expect(directMessage(run(), prompt)).toBeNull();
  });
});
