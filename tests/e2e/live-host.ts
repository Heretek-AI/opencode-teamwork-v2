/**
 * Runs the real OpenCode background service with the built plugin and a scripted model.
 * Only the model's words are fake: sessions, agents, tools, permissions and
 * hooks are the host's own. Every model request is recorded with the agent
 * that made it, so a test can tell an agent that worked from one that was
 * merely created.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");

export interface PastCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
}

/** What one agent sees when it is asked for its next step. */
export interface Turn {
  agent: string;
  /** Everything said to the agent so far, without its system prompt. */
  text: string;
  /** The newest message, or "" when the newest thing is a tool result. */
  incoming: string;
  calls: PastCall[];
  replies: number;
}

export type Step = { tool: string; args: Record<string, unknown> } | { text: string };
/** A pending step keeps the agent's turn running. */
export type Script = (turn: Turn) => Step | Promise<Step>;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (isObject(part) && typeof part["text"] === "string" ? part["text"] : "")).join("\n");
}

function readTurn(messages: Json[]): Turn {
  const system = messages.filter((m) => m["role"] === "system").map((m) => plainText(m["content"])).join("\n");
  const results = new Map(
    messages.filter((m) => m["role"] === "tool").map((m) => [String(m["tool_call_id"]), plainText(m["content"])]),
  );
  const calls: PastCall[] = [];
  for (const message of messages) {
    for (const call of Array.isArray(message["tool_calls"]) ? message["tool_calls"] : []) {
      const fn = isObject(call) && isObject(call["function"]) ? call["function"] : {};
      calls.push({
        name: String(fn["name"]),
        args: JSON.parse(String(fn["arguments"] ?? "{}")) as Json,
        result: results.get(String((call as Json)["id"])) ?? "",
      });
    }
  }
  const heard = messages.filter((m) => m["role"] === "user");
  const newest = messages.at(-1);
  return {
    agent: /You are (?:the \/teamwork|a swarm|the swarm) \*\*([^*]+)\*\*/.exec(system)?.[1]?.toLowerCase() ?? "",
    text: heard.map((m) => plainText(m["content"])).join("\n"),
    incoming: newest?.["role"] === "user" ? plainText(newest["content"]) : "",
    calls,
    replies: messages.filter((m) => m["role"] === "assistant").length,
  };
}

function sse(step: Step, id: number): string {
  const delta =
    "text" in step
      ? { role: "assistant", content: step.text }
      : {
          role: "assistant",
          tool_calls: [
            { index: 0, id: `call_${id}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } },
          ],
        };
  const chunk = (body: Json, finish: string | null): string =>
    `data: ${JSON.stringify({ id: `c${id}`, object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta: body, finish_reason: finish }] })}\n\n`;
  return `${chunk(delta, null)}${chunk({}, "text" in step ? "stop" : "tool_calls")}data: [DONE]\n\n`;
}

export interface LiveHost {
  readonly project: string;
  readonly dataHome: string;
  /** Every model request, in order. */
  readonly turns: Turn[];
  createSession(): Promise<string>;
  command(sessionID: string, name: string, text: string): Promise<void>;
  say(sessionID: string, text: string): Promise<void>;
  sessions(): Promise<Json[]>;
  /** Delete a conversation, as a person can. */
  remove(sessionID: string): Promise<void>;
  /** What the host answers on a GET path. */
  read(path: string): Promise<unknown>;
  until(what: string, ready: () => boolean | Promise<boolean>, timeoutMs?: number): Promise<void>;
  /** Stop the server and start it again on the same data, as after a crash or an update. */
  restart(signal?: NodeJS.Signals): Promise<void>;
  /** What the server printed, plugin warnings included. */
  log(): string;
  stop(): Promise<void>;
}

/** The service keeps its port across restarts, so it cannot pick a free one itself. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
  const address = probe.address();
  await new Promise((closed) => probe.close(closed));
  if (address === null || typeof address === "string") throw new Error("no free port");
  return address.port;
}

async function listeningAt(server: ChildProcess, output: () => string): Promise<string> {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const url = /listening on (http:\S+)/.exec(output())?.[1];
    if (url !== undefined) return url;
    if (server.exitCode !== null) break;
    await Bun.sleep(100);
  }
  throw new Error(`opencode serve did not start:\n${output()}`);
}

/** The permissions a person gets without any setting, except that shell commands matching `ask` ask; `settings` are environment variables of the host. */
export async function startLiveHost(script: Script, ask: readonly string[] = [], settings: Record<string, string> = {}): Promise<LiveHost> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-live-")));
  const project = join(root, "project");
  const plugin = join(project, ".opencode/plugins/teamwork");
  mkdirSync(plugin, { recursive: true });
  mkdirSync(join(root, "tmp"));
  copyFileSync(join(repoRoot, "dist/plugin/index.js"), join(plugin, "index.js"));

  const turns: Turn[] = [];
  const model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body: unknown = await request.json().catch(() => ({}));
      const messages = isObject(body) && Array.isArray(body["messages"]) ? body["messages"].filter(isObject) : [];
      const turn = readTurn(messages);
      turns.push(turn);
      const step: Step = turn.agent === "" ? { text: "Title" } : await script(turn);
      return new Response(sse(step, turns.length), { headers: { "content-type": "text/event-stream" } });
    },
  });
  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify({
      model: "scripted/scripted",
      experimental: { subagent_depth: 2 },
      permissions: [...ask.map((resource) => ({ action: "shell", resource, effect: "ask" }))],
      providers: {
        scripted: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${model.port}/v1`, apiKey: "none" },
          models: { scripted: { name: "Scripted" } },
        },
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: root,
    TMPDIR: join(root, "tmp"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    NO_PROXY: "127.0.0.1,localhost",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...settings,
  };
  // The model is a machine-wide setting; the person's own machine has one too.
  mkdirSync(join(root, "config/opencode"), { recursive: true });
  copyFileSync(join(project, "opencode.json"), join(root, "config/opencode/opencode.json"));
  Bun.spawnSync(["git", "init", "-q", project], { env });

  let output = "";
  let server: ChildProcess;
  let url = "";
  const password = "live-test";
  writeFileSync(join(root, "config/opencode/service.json"), JSON.stringify({ password, port: await freePort() }));
  const start = async (): Promise<void> => {
    let printed = "";
    const keep = (chunk: Buffer): void => {
      printed += chunk.toString();
      output += chunk.toString();
    };
    server = spawn(process.env["OPENCODE_BIN"] ?? "opencode", ["serve", "--service"], { cwd: project, env });
    server.stdout?.on("data", keep);
    server.stderr?.on("data", keep);
    url = await listeningAt(server, () => printed);
  };
  const kill = async (signal: NodeJS.Signals): Promise<void> => {
    const gone = new Promise((done) => server.once("exit", done));
    server.kill(signal);
    await Promise.race([gone, Bun.sleep(5_000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  };
  await start();

  const call = async (method: string, path: string, body?: Json): Promise<unknown> => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text === "" ? null : JSON.parse(text);
  };
  const data = (answer: unknown): unknown => (isObject(answer) && "data" in answer ? answer["data"] : answer);

  return {
    project,
    dataHome: join(root, "data"),
    turns,
    createSession: async () => {
      const created = data(await call("POST", "/api/session", { location: { directory: project } }));
      return String((created as Json)["id"]);
    },
    command: async (sessionID, name, text) => {
      await call("POST", `/api/session/${sessionID}/command`, { name, text });
    },
    say: async (sessionID, text) => {
      await call("POST", `/api/session/${sessionID}/prompt`, { text });
    },
    remove: async (sessionID) => {
      await call("DELETE", `/api/session/${sessionID}`);
    },
    sessions: async () => (data(await call("GET", "/api/session?limit=200")) as unknown[]).filter(isObject),
    read: async (path) => data(await call("GET", path)),
    until: async (what, ready, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!(await ready())) {
        if (Date.now() > deadline) {
          const trail = turns.slice(-12).map((t) => `${t.agent}: ${t.incoming.slice(0, 200)} | ${t.calls.at(-1)?.name ?? "-"} -> ${t.calls.at(-1)?.result.slice(0, 300) ?? ""}`);
          throw new Error(`timed out waiting until ${what}\n${trail.join("\n")}\n${output.slice(-1500)}`);
        }
        await Bun.sleep(100);
      }
    },
    restart: async (signal = "SIGTERM") => {
      await kill(signal);
      await start();
    },
    log: () => output,
    stop: async () => {
      await kill("SIGTERM");
      await model.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, "utf8")) as Json;
}
