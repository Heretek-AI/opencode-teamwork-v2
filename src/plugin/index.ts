/**
 * OpenCode plugin entry — proven shape from GROUND_TRUTH §9:
 * default export is a plain object `{ id, setup(ctx) }` (never a callable),
 * tools register via `ctx.tool.transform(editor => …)` with
 * `editor.add({ name, description, input, options, execute })`.
 * Effective tool id = `<namespace>_<name>` (`teamwork_ping` here).
 * M2 registers exactly one no-op tool; real swarm tools arrive in M4.
 * Types are local/minimal on purpose: zero runtime deps, no `@opencode/*` import.
 * The exact `content` item shape is verified against the live host in M4.
 */
export interface PingInput {
  message?: string;
}

export interface ToolContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: ToolContent[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: {
    type: "object";
    properties: Record<string, { type: string; description?: string }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  options: { namespace: string; codemode: boolean };
  execute: (input: PingInput) => Promise<ToolResult>;
}

export interface ToolEditor {
  namespace: (ns: { name: string; description: string }) => void;
  add: (tool: ToolDefinition) => void;
}

export interface PluginContext {
  tool: {
    transform: (fn: (editor: ToolEditor) => void) => void;
  };
}

const plugin = {
  id: "opencode-teamwork",
  setup(ctx: PluginContext): void {
    ctx.tool.transform((editor) => {
      editor.namespace({
        name: "teamwork",
        description: "Greenfield teamwork swarm tools (M2 scaffold).",
      });
      editor.add({
        name: "ping",
        description: "No-op scaffold tool: replies pong. Replaced by real tools in M4.",
        input: {
          type: "object",
          properties: {
            message: { type: "string", description: "Optional message to echo after pong." },
          },
          additionalProperties: false,
        },
        options: { namespace: "teamwork", codemode: false },
        execute: async (input: PingInput): Promise<ToolResult> => ({
          content: [{ type: "text", text: input.message ? `pong:${input.message}` : "pong" }],
        }),
      });
    });
  },
};

export default plugin;
