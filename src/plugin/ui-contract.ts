/**
 * Contract between the server plugin and the terminal UI plugin.
 *
 * Both halves import this file and nothing else from each other: the server
 * reads the run store and executes actions; the terminal renders. The host
 * carries it as a typed RPC (JSON Schema only, so no runtime dependency), which
 * keeps the board working when the TUI is attached to a remote server.
 */

export type UiMode = "swarm" | "teamwork";
export type UiMemberState = "working" | "waiting" | "stopped" | "killed" | "error" | "done";

export interface UiMember {
  name: string;
  role: string;
  /** Registry state; the terminal overlays live session activity on it. */
  state: UiMemberState;
  sessionID: string | null;
  parent: string | null;
  model: string | null;
  workspace: string | null;
  lastPostSeq: number | null;
  lastPostAt: string | null;
  /** Asleep in board_wait. The host session is mid-tool-call, so it looks busy. */
  parked: boolean;
  /** A person's own conversation that joined the swarm; removing it keeps the conversation. */
  joined?: true;
}

export interface UiPost {
  /** Stays the same while posts scroll out of the snapshot. */
  id: string;
  /** Board number, the one agents write as `#12`; null for a gate verdict. */
  seq: number | null;
  from: string;
  to: string[];
  channel: string;
  kind: "message" | "done" | "gate";
  text: string;
  at: string | null;
}

export interface UiMilestone {
  id: string;
  title: string;
  state: string;
  attempts: number;
}

export interface UiTeamwork {
  phase: string;
  route: string;
  integrityMode: string;
  approved: boolean;
  /** Waking its agents did not help; only the person can move it. */
  stalled?: true;
  generation: number;
  milestones: UiMilestone[];
  workspace: string;
}

export interface UiArtifact {
  /** File name inside the run; the only accepted `artifact` request keys. */
  id: string;
  title: string;
  updatedAt: string;
  needsReview: boolean;
}

export interface UiRun {
  runId: string;
  mode: UiMode;
  title: string;
  /** Session of the coordinator or Sentinel; null for headless runs. */
  conversationID: string | null;
  finished: boolean;
  /** Total posts on the board; `posts` holds only the newest {@link UI_MAX_POSTS}. */
  postCount: number;
  members: UiMember[];
  posts: UiPost[];
  artifacts: UiArtifact[];
  teamwork: UiTeamwork | null;
}

/** A conversation that works for another one: a swarm member or a specialist. */
export interface UiWorker {
  sessionID: string;
  owner: string;
  name: string;
}

export interface UiSnapshotInput {
  sessionID: string;
  /** Version the caller already holds; a match returns `unchanged`. */
  version?: string;
}

export interface UiSnapshot {
  version: string;
  unchanged: boolean;
  run: UiRun | null;
}

export type UiActionInput =
  | { action: "start"; sessionID: string; text: string }
  | { action: "message"; sessionID: string; member: string; text: string }
  | { action: "kill"; sessionID: string; member: string }
  /** `revision` comes with the artifact the person read, so a newer draft is not approved unseen. */
  | { action: "approve"; sessionID: string; revision: string }
  | { action: "revise"; sessionID: string; text: string };

export interface UiArtifactText {
  text: string;
  /** Request the artifact belonged to when it was read; empty for a swarm. */
  revision: string;
}

export interface UiActionResult {
  ok: boolean;
  message: string;
}

export const UI_MAX_POSTS = 400;
export const UI_MAX_POST_CHARS = 16_000;
export const UI_MAX_ARTIFACT_CHARS = 200_000;

const object = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const;
const text = { type: "string" } as const;

export const UI_RPC = {
  id: "opencode-teamwork",
  methods: {
    snapshot: {
      input: object({ sessionID: text, version: text }, ["sessionID"]),
      output: { type: "object" },
    },
    workers: {
      input: object({}, []),
      output: object({ workers: { type: "array" } }, ["workers"]),
    },
    artifact: {
      input: object({ sessionID: text, id: text }, ["sessionID", "id"]),
      output: object({ text, revision: text }, ["text", "revision"]),
    },
    act: {
      input: object(
        {
          action: { type: "string", enum: ["start", "message", "kill", "approve", "revise"] },
          sessionID: text,
          member: text,
          revision: text,
          text,
        },
        ["action", "sessionID"],
      ),
      output: object({ ok: { type: "boolean" }, message: text }, ["ok", "message"]),
    },
  },
  events: {},
} as const;
