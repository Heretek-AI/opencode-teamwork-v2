/**
 * Server half of the terminal UI: builds run snapshots for a conversation and
 * executes the actions a person takes in the UI. Rendering lives in `src/tui`.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  boundedEcho,
  listRunsDetailed,
  loadMembers,
  loadRun,
  loadRunConversation,
  loadTeamworkPlan,
  loadTeamworkProgress,
  loadTeamworkRequest,
  loadTeamworkSessionMap,
  memberBySession,
  readBoard,
  readBoardTimes,
  teamworkRequestRevision,
  teamworkRunDirsForWorkspace,
} from "../core/index.js";
import type { BoardMessage, MemberRecord, RunHandle } from "../core/index.js";
import { shared } from "./shared.js";
import { isStalled } from "./stall-check.js";
import { specialistName } from "./teamwork-reports.js";
import { UI_MAX_ARTIFACT_CHARS, UI_MAX_POST_CHARS, UI_MAX_POSTS, UI_RPC } from "./ui-contract.js";
import type {
  UiActionInput,
  UiActionResult,
  UiArtifact,
  UiArtifactText,
  UiMember,
  UiPost,
  UiRun,
  UiSnapshot,
  UiSnapshotInput,
  UiTeamwork,
  UiWorker,
} from "./ui-contract.js";

/** Files whose change means the snapshot changed. */
const VERSIONED_FILES = [
  "run.json",
  "conversation.json",
  "board.jsonl",
  "members.json",
  "plan.json",
  "view.json",
  "teamwork/request.json",
  "teamwork/project-plan.json",
  "teamwork/progress.json",
  "teamwork/sessions.json",
  "teamwork/handoff.md",
];

/** The person-readable artifacts of a run, in review order. */
const ARTIFACTS: ReadonlyArray<{ id: string; title: string }> = [
  { id: "teamwork/prompt_draft.md", title: "Request" },
  { id: "teamwork/PROJECT_PLAN.md", title: "Project plan" },
  { id: "teamwork/progress.md", title: "Progress" },
  { id: "teamwork/GATE_RESULT.md", title: "Final audit" },
  { id: "teamwork/handoff.md", title: "Handoff" },
  { id: "teamwork/DEAD_ENDS.md", title: "Dead ends" },
  { id: "plan.json", title: "Swarm plan" },
  { id: "view.json", title: "Narrator view" },
];

const RUN_LIST_TTL_MS = 2_000;
/** Runs the Agent View looks into for worker conversations. */
const WORKER_RUNS = 100;

export interface UiBridgeDeps {
  projectDir: () => string;
  /** Runs a registered `teamwork_*` tool body and returns its text (`ERROR: …` on failure). */
  invokeTool: (name: string, input: Record<string, unknown>, agent: string) => Promise<string>;
  start: (sessionID: string, text: string) => Promise<{ runId: string }>;
  prompt: (sessionID: string, text: string) => Promise<void>;
  /** A /teamwork specialist got a message, so its next reply is a new report. */
  resumed: (runDir: string, sessionID: string) => void;
  warn: (message: string) => void;
}

export interface UiBridge {
  snapshot: (input: UiSnapshotInput) => UiSnapshot;
  workers: () => { workers: UiWorker[] };
  artifact: (input: { sessionID: string; id: string }) => UiArtifactText;
  act: (input: UiActionInput) => Promise<UiActionResult>;
}

function versionOf(runDir: string): string {
  const hash = createHash("sha256").update(runDir);
  for (const file of VERSIONED_FILES) {
    const stats = statSync(join(runDir, file), { throwIfNoEntry: false });
    hash.update(stats === undefined ? "-" : `${stats.ino}:${stats.size}:${stats.mtimeMs}`).update("|");
  }
  return hash.digest("hex").slice(0, 24);
}

function modelLabel(member: MemberRecord): string | null {
  if (member.model === null) return null;
  return member.model.variant === undefined ? member.model.id : `${member.model.id} (${member.model.variant})`;
}

function recipientsOf(message: BoardMessage): string[] {
  const to = message.mentions.map((name) => `@${name}`);
  return [...to, ...message.channels.map((name) => `@#${name}`)];
}

function boundedText(text: string): string {
  return text.length <= UI_MAX_POST_CHARS ? text : `${text.slice(0, UI_MAX_POST_CHARS)}\n… (post truncated)`;
}

function boardPosts(runDir: string): { posts: UiPost[]; count: number; finished: boolean } {
  const board = readBoard(runDir);
  const times = readBoardTimes(runDir);
  const lastReal = board.findLast((message) => message.from !== "monitor");
  return {
    count: board.length,
    finished: lastReal?.from === "coordinator" && lastReal.kind === "done",
    posts: board.slice(-UI_MAX_POSTS).map((message) => ({
      id: `post-${message.seq}`,
      seq: message.seq,
      from: message.from,
      to: recipientsOf(message),
      channel: message.channel,
      kind: message.kind,
      text: boundedText(message.text),
      at: times.get(message.seq) ?? null,
    })),
  };
}

function swarmMembers(runDir: string, conversationID: string | null, posts: UiPost[]): UiMember[] {
  const lastPost = new Map(posts.map((post) => [post.from, post]));
  const members: UiMember[] = loadMembers(runDir).members.map((member) => ({
    name: member.name,
    role: member.role,
    state: member.state,
    sessionID: member.name === "coordinator" ? (member.sessionID ?? conversationID) : member.sessionID,
    parent: member.parentMember,
    model: modelLabel(member),
    workspace: member.workspace.mode === "inherit" ? null : `${member.workspace.mode} ${member.workspace.path ?? ""}`.trim(),
    lastPostSeq: member.lastPostSeq,
    lastPostAt: lastPost.get(member.name)?.at ?? null,
    parked: member.state === "waiting",
    ...(member.joinedFrom === undefined ? {} : { joined: true as const }),
  }));
  if (!members.some((member) => member.name === "coordinator")) {
    const last = lastPost.get("coordinator");
    members.unshift({
      name: "coordinator",
      role: "coordinator",
      state: "working",
      sessionID: conversationID,
      parent: null,
      model: null,
      workspace: null,
      lastPostSeq: last?.seq ?? null,
      lastPostAt: last?.at ?? null,
      parked: false,
    });
  }
  return members;
}

/** agy names the final gate "Success Auditor"; the stored role keeps the pinned TypeName. */
function roleLabel(role: string): string {
  return role === "victory_auditor" ? "success auditor" : role.replaceAll("_", " ");
}

function teamworkMembers(runDir: string, finished: boolean, posts: UiPost[]): UiMember[] {
  const lastPost = new Map(posts.map((post) => [post.from, post]));
  const registry = new Map(loadMembers(runDir).members.map((member) => [member.name, member]));
  const sessions = Object.values(loadTeamworkSessionMap(runDir)?.sessions ?? {});
  return sessions
    .toSorted((a, b) => a.depth - b.depth || a.createdAt.localeCompare(b.createdAt))
    .map((session) => ({ session, name: specialistName(session) }))
    .map(({ session, name }) => ({
      name,
      role: roleLabel(session.role),
      state: session.retired || finished ? "done" : "working",
      sessionID: session.sessionID,
      parent: session.depth <= 1 ? null : (registry.get(name)?.parentMember ?? "sentinel-1"),
      model: null,
      workspace: session.ownedPaths.length === 0 ? null : session.ownedPaths.join(", "),
      lastPostSeq: lastPost.get(name)?.seq ?? null,
      lastPostAt: lastPost.get(name)?.at ?? null,
      // Its turn ended, but it is due to resume when a specialist reports.
      parked: !finished && registry.get(name)?.state === "waiting",
    }));
}

function teamworkDetails(runDir: string): { teamwork: UiTeamwork; gates: UiPost[] } | null {
  const request = loadTeamworkRequest(runDir);
  const progress = loadTeamworkProgress(runDir);
  if (request === undefined || progress === undefined) return null;
  const plan = loadTeamworkPlan(runDir);
  const gates: UiPost[] = progress.gateVerdicts.map((record) => ({
    id: `gate-${record.at}-${record.gate}-${record.milestoneId}`,
    seq: null,
    from: roleLabel(record.gate),
    to: [record.milestoneId],
    channel: "gates",
    kind: "gate",
    text: boundedText(`${record.verdict} on ${record.milestoneId}\n\n${record.evidence}`),
    at: record.at,
  }));
  if (progress.finalAudit !== null) {
    const audit = progress.finalAudit;
    gates.push({
      id: `audit-${audit.at}`,
      seq: null,
      from: roleLabel(audit.gate),
      to: ["final audit"],
      channel: "gates",
      kind: "gate",
      text: boundedText(`${audit.verdict} on the final audit\n\n${audit.evidence}`),
      at: audit.at,
    });
  }
  return {
    gates,
    teamwork: {
      phase: progress.phase,
      route: request.route,
      integrityMode: request.integrityMode,
      approved: request.approved,
      ...(isStalled(runDir) ? { stalled: true as const } : {}),
      generation: progress.generation,
      workspace: request.projectWorkspace,
      milestones: (plan?.milestones ?? []).map((milestone) => ({
        id: milestone.id,
        title: milestone.title,
        state: progress.milestones[milestone.id]?.state ?? milestone.state,
        attempts: progress.milestones[milestone.id]?.attempts ?? 0,
      })),
    },
  };
}

function artifactsOf(runDir: string, awaitingApproval: boolean): UiArtifact[] {
  const found: UiArtifact[] = [];
  for (const { id, title } of ARTIFACTS) {
    const stats = statSync(join(runDir, id), { throwIfNoEntry: false });
    if (stats === undefined || !stats.isFile() || stats.size === 0) continue;
    found.push({
      id,
      title,
      updatedAt: stats.mtime.toISOString(),
      needsReview: awaitingApproval && id === "teamwork/prompt_draft.md",
    });
  }
  return found;
}

function mergeFeed(posts: UiPost[], gates: UiPost[]): UiPost[] {
  return gates.length === 0 ? posts : [...posts, ...gates].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
}

/** Approved runs whose conversation has not been told to start yet. */
function unannounced(): Set<string> {
  return shared("unannouncedApprovals", () => new Set<string>());
}

export function buildUiRun(run: RunHandle): UiRun {
  const conversation = loadRunConversation(run.runDir);
  const details = teamworkDetails(run.runDir);
  const board = boardPosts(run.runDir);
  const conversationID = conversation?.sessionID ?? null;
  const phase = details?.teamwork.phase;
  const finished =
    details === null ? board.finished : phase === "completed" || phase === "failed" || phase === "aborted";
  // Reports carry the board's fixed @coordinator address, which /teamwork has nobody for.
  const boardFeed = details === null ? board.posts : board.posts.map((post) => ({ ...post, to: post.to.filter((name) => name !== "@coordinator") }));
  const posts = mergeFeed(boardFeed, details?.gates ?? []);
  return {
    runId: run.runId,
    mode: details === null ? "swarm" : "teamwork",
    title: run.title ?? run.goal ?? run.runId,
    conversationID,
    finished,
    postCount: board.count + (details?.gates.length ?? 0),
    members: details === null ? swarmMembers(run.runDir, conversationID, board.posts) : teamworkMembers(run.runDir, finished, posts),
    posts,
    artifacts: artifactsOf(run.runDir, phase === "awaiting_approval" || unannounced().has(run.runId)),
    teamwork: details?.teamwork ?? null,
  };
}

function runInvolves(run: RunHandle, sessionID: string): boolean {
  if (loadRunConversation(run.runDir)?.sessionID === sessionID) return true;
  if (memberBySession(run.runDir, sessionID) !== null) return true;
  return loadTeamworkSessionMap(run.runDir)?.sessions[sessionID] !== undefined;
}

function readArtifact(runDir: string, id: string): string {
  if (!ARTIFACTS.some((artifact) => artifact.id === id)) throw new Error(`unknown artifact: ${boundedEcho(id)}`);
  const fd = openSync(join(runDir, id), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`artifact is not a regular file: ${id}`);
    const text = readFileSync(fd, "utf8");
    return text.length <= UI_MAX_ARTIFACT_CHARS ? text : `${text.slice(0, UI_MAX_ARTIFACT_CHARS)}\n… (truncated)`;
  } finally {
    closeSync(fd);
  }
}

export function createUiBridge(deps: UiBridgeDeps): UiBridge {
  let listing: { at: number; runs: RunHandle[] } | null = null;
  const warnedRuns = new Set<string>();

  const runsNewestFirst = (): RunHandle[] => {
    if (listing === null || Date.now() - listing.at > RUN_LIST_TTL_MS) {
      const projectDir = deps.projectDir();
      const runs = listRunsDetailed(projectDir).runs;
      // A specialist's conversation lives in the workspace, another project.
      const workspaceRuns = teamworkRunDirsForWorkspace(projectDir)
        .filter((runDir) => !runs.some((run) => run.runDir === runDir))
        .map((runDir) => loadRun(runDir));
      listing = { at: Date.now(), runs: [...runs, ...workspaceRuns].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
    }
    return listing.runs;
  };

  const warnOnce = (run: RunHandle, error: unknown): void => {
    if (warnedRuns.has(run.runId)) return;
    warnedRuns.add(run.runId);
    deps.warn(`live board skipped run ${run.runId}: ${error instanceof Error ? error.message : String(error)}`);
  };

  const findRun = (sessionID: string): RunHandle | null => {
    for (const run of runsNewestFirst()) {
      try {
        if (runInvolves(run, sessionID)) return run;
      } catch (error) {
        // One damaged run must not blind the UI to the others.
        warnOnce(run, error);
      }
    }
    return null;
  };

  const requireRun = (sessionID: string): UiRun & { runDir: string } => {
    const run = findRun(sessionID);
    if (run === null) throw new Error("No swarm in this conversation.");
    return { ...buildUiRun(run), runDir: run.runDir };
  };

  const callTool = async (name: string, input: Record<string, unknown>, agent: string, done: string): Promise<UiActionResult> => {
    const output = await deps.invokeTool(name, input, agent);
    return output.startsWith("ERROR:") ? { ok: false, message: output.slice(6).trim() } : { ok: true, message: done };
  };

  const memberOf = (run: UiRun, name: string): UiMember => {
    const member = run.members.find((entry) => entry.name === name);
    if (member === undefined) throw new Error(`No @${name} in this ${run.mode}.`);
    return member;
  };

  const message = async (sessionID: string, name: string, text: string): Promise<UiActionResult> => {
    const run = requireRun(sessionID);
    const member = memberOf(run, name);
    if (run.mode === "swarm" && name !== "coordinator") {
      return await callTool("swarm_prompt", { runId: run.runId, name, text }, "coordinator", `Sent to @${name}`);
    }
    if (member.sessionID === null || member.state === "done") throw new Error(`@${name} has no running conversation.`);
    await deps.prompt(member.sessionID, text);
    if (run.mode === "teamwork") deps.resumed(run.runDir, member.sessionID);
    return { ok: true, message: `Sent to @${name}` };
  };

  const kill = async (sessionID: string, name: string): Promise<UiActionResult> => {
    const run = requireRun(sessionID);
    memberOf(run, name);
    if (run.mode !== "swarm") throw new Error("Only swarm workers can be removed.");
    if (name === "coordinator") throw new Error("The coordinator cannot be removed.");
    return await callTool("swarm_kill", { runId: run.runId, name }, "coordinator", `Removed @${name}`);
  };

  const reviewed = (sessionID: string): { runId: string; approved: boolean; conversationID: string } => {
    const run = requireRun(sessionID);
    if (run.teamwork === null) throw new Error("Nothing in this conversation needs review.");
    if (run.conversationID === null) throw new Error("This run has no conversation to notify; approve it with teamwork_interview.");
    return { runId: run.runId, approved: run.teamwork.approved, conversationID: run.conversationID };
  };

  const revise = async (sessionID: string, feedback: string): Promise<UiActionResult> => {
    const { approved, conversationID } = reviewed(sessionID);
    if (approved) throw new Error("The request is already approved.");
    await deps.prompt(conversationID, `Please revise the request before I approve it: ${feedback}`);
    return { ok: true, message: "Sent your changes" };
  };

  const approve = async (sessionID: string, revision: string): Promise<UiActionResult> => {
    const { runId, approved, conversationID } = reviewed(sessionID);
    if (!approved) {
      const result = await callTool("interview", { runId, op: "approve", revision }, "teamwork", "Request approved");
      if (!result.ok) return result;
      unannounced().add(runId);
    } else if (!unannounced().has(runId)) {
      throw new Error("The request is already approved.");
    }
    try {
      await deps.prompt(conversationID, "I approved the request artifact. Start Phase 2 and work through the milestones without asking me again.");
    } catch (error) {
      throw new Error(`Approved, but the conversation did not get the message to start. Approve again to resend it. (${error instanceof Error ? error.message : String(error)})`);
    }
    unannounced().delete(runId);
    return { ok: true, message: "Request approved" };
  };

  const act = async (input: UiActionInput): Promise<UiActionResult> => {
    switch (input.action) {
      case "start": {
        const started = await deps.start(input.sessionID, input.text);
        listing = null;
        return { ok: true, message: input.text === "leave" ? "This conversation left the swarm" : started.runId };
      }
      case "message":
        return await message(input.sessionID, input.member, input.text);
      case "kill":
        return await kill(input.sessionID, input.member);
      case "approve":
        return await approve(input.sessionID, input.revision);
      case "revise":
        return await revise(input.sessionID, input.text);
    }
  };

  const workersOf = (run: RunHandle): UiWorker[] => {
    const owner = loadRunConversation(run.runDir)?.sessionID;
    if (owner === undefined) return [];
    // A joined conversation is the person's own, so it keeps its own row.
    return loadMembers(run.runDir).members.flatMap((member) =>
      member.sessionID === null || member.sessionID === owner || member.joinedFrom !== undefined
        ? []
        : [{ sessionID: member.sessionID, owner, name: member.name }],
    );
  };

  return {
    workers: () => ({
      workers: runsNewestFirst()
        .slice(0, WORKER_RUNS)
        .flatMap((run) => {
          try {
            return workersOf(run);
          } catch (error) {
            warnOnce(run, error);
            return [];
          }
        }),
    }),
    snapshot: (input) => {
      const run = findRun(input.sessionID);
      if (run === null) return { version: "none", unchanged: input.version === "none", run: null };
      const version = unannounced().has(run.runId) ? `${versionOf(run.runDir)}+` : versionOf(run.runDir);
      if (version === input.version) return { version, unchanged: true, run: null };
      // `title` lives in run.json, which the cached listing may predate.
      listing = null;
      const fresh = findRun(input.sessionID) ?? run;
      return { version, unchanged: false, run: buildUiRun(fresh) };
    },
    artifact: (input) => {
      const { runDir } = requireRun(input.sessionID);
      const request = loadTeamworkRequest(runDir);
      return { text: readArtifact(runDir, input.id), revision: request === undefined ? "" : teamworkRequestRevision(request) };
    },
    act: async (input) => {
      try {
        return await act(input);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/** Register the RPC on hosts that have one; older hosts simply run without the terminal UI. */
export async function registerUiRpc(
  hostCtx: unknown,
  bridge: UiBridge,
  retainDispose: (label: string, dispose: () => unknown) => void,
): Promise<boolean> {
  const rpc = (hostCtx as { rpc?: { register?: unknown } } | null)?.rpc;
  if (typeof rpc?.register !== "function") return false;
  const register = rpc.register as (definition: unknown, handlers: unknown) => Promise<{ dispose?: () => unknown } | undefined>;
  const registration = await register.call(rpc, UI_RPC, {
    // `try` turns a thrown error into the rejected promise the host expects.
    snapshot: (input: UiSnapshotInput) => Promise.try(bridge.snapshot, input),
    workers: () => Promise.try(bridge.workers),
    artifact: (input: { sessionID: string; id: string }) => Promise.try(bridge.artifact, input),
    act: (input: UiActionInput) => bridge.act(input),
  });
  if (typeof registration?.dispose === "function") {
    retainDispose("ui rpc registration", () => registration.dispose?.());
  }
  return true;
}
