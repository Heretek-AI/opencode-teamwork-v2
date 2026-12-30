/**
 * What the Orchestrator has to write in a plan, and what the run already
 * knows. The stored artifact stays exact; asking a model to copy ids, dates
 * and approved settings into it only produced one refused call per field.
 */
import { TEAMWORK_MILESTONE_STATES, TEAMWORK_ROLES } from "../core/index.js";
import type { TeamworkProgressArtifact, TeamworkRequestArtifact } from "../core/index.js";
import type { ToolInputSchema } from "./index.js";

const text = (description: string): ToolInputSchema => ({ type: "string", minLength: 1, description });
const id = (description: string): ToolInputSchema => ({ type: "string", pattern: "^[a-z0-9-]{1,40}$", description });
const ids = (description: string): ToolInputSchema => ({ type: "array", items: { type: "string" }, description });

export const TEAMWORK_PLAN_SCHEMA: ToolInputSchema = {
  type: "object",
  description:
    "Milestones and workstreams of the run. Route, integrity mode, goal, workspace, generation and dates come from the approved request; leave them out.",
  required: ["milestones", "workstreams"],
  properties: {
    milestones: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["id", "title"],
        properties: {
          id: id("Such as m1."),
          title: text("What is done when it passes."),
          description: { type: "string" },
          state: { type: "string", enum: [...TEAMWORK_MILESTONE_STATES], description: "Default pending." },
          workerTracks: ids("trackIds; default: the workstreams that name this milestone."),
          dependsOn: ids("Ids of milestones that must pass first."),
        },
      },
    },
    workstreams: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["trackId", "role", "milestoneId"],
        properties: {
          trackId: id("Such as impl."),
          role: { type: "string", enum: [...TEAMWORK_ROLES], description: "implementer for product files, test_writer for test files." },
          milestoneId: id("The milestone it belongs to."),
          title: { type: "string", description: "Default: the milestone title." },
          active: { type: "boolean", description: "Default true." },
          ownedPaths: ids("Files or folders, relative to the workspace, that only this track may write. Required for tracks that write; no overlap between tracks."),
        },
      },
    },
    ownership: { type: "object", description: "trackId to ownedPaths, instead of ownedPaths on each workstream." },
    dependencyGraph: { type: "object", description: "Milestone id to the ids it depends on; default: dependsOn." },
  },
};

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** Fields the plan leaves out get the approved value; a field it states wrongly is left for the validator to refuse. */
export function completeTeamworkPlan(
  plan: Fields,
  runId: string,
  request: TeamworkRequestArtifact | undefined,
  progress: TeamworkProgressArtifact | undefined,
): Fields {
  const milestones = listOf(plan["milestones"]);
  const workstreams = listOf(plan["workstreams"]);
  return {
    version: 1,
    runId,
    ...(request === undefined
      ? {}
      : {
          route: request.route,
          executionPath: request.route,
          integrityMode: request.integrityMode,
          goal: request.goal,
          workspace: request.projectWorkspace,
        }),
    dependencyGraph: {},
    activeGeneration: progress?.generation ?? 1,
    updatedAt: new Date().toISOString(),
    ...plan,
    ...(milestones === null ? {} : { milestones: milestones.map((milestone) => completeMilestone(milestone, workstreams ?? [])) }),
    ...(workstreams === null ? {} : { workstreams: workstreams.map((ws) => completeWorkstream(ws, milestones ?? [], plan["ownership"])) }),
    ...(workstreams === null || Object.hasOwn(plan, "ownership") ? {} : { ownership: ownershipOf(workstreams) }),
  };
}

const listOf = (value: unknown): unknown[] | null => (Array.isArray(value) ? value : null);

function completeMilestone(milestone: unknown, workstreams: readonly unknown[]): unknown {
  if (!isFields(milestone)) return milestone;
  const tracks = workstreams.filter(isFields).filter((ws) => ws["milestoneId"] === milestone["id"]);
  return { description: "", state: "pending", workerTracks: tracks.map((ws) => ws["trackId"]), dependsOn: [], ...milestone };
}

function completeWorkstream(workstream: unknown, milestones: readonly unknown[], ownership: unknown): unknown {
  if (!isFields(workstream)) return workstream;
  const milestone = milestones.filter(isFields).find((entry) => entry["id"] === workstream["milestoneId"]);
  const { ownedPaths, ...rest } = workstream;
  // Two different answers to who owns what: keep both, and the validator refuses.
  const stated = isFields(ownership) ? ownership[String(workstream["trackId"])] : ownedPaths;
  const kept = JSON.stringify(stated) === JSON.stringify(ownedPaths) ? rest : workstream;
  return { ...(milestone === undefined ? {} : { title: milestone["title"] }), active: true, ...kept };
}

/** A track that writes files but names none is left out, so the validator asks for it. */
function ownershipOf(workstreams: readonly unknown[]): Fields {
  const writes = (ws: Fields): boolean => ["implementer", "worker", "test_writer"].includes(String(ws["role"]));
  return Object.fromEntries(
    workstreams
      .filter(isFields)
      .filter((ws) => ws["ownedPaths"] !== undefined || !writes(ws))
      .map((ws) => [String(ws["trackId"]), ws["ownedPaths"] ?? []]),
  );
}
