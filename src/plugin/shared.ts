/**
 * State shared by every instance of this plugin in the host process. OpenCode
 * loads the plugin once per directory and may give each load its own module
 * copy, so module-level state would not be shared between a project and the
 * workspaces its agents run in.
 */
export function shared<T>(name: string, create: () => T): T {
  const key = Symbol.for(`opencode-teamwork.${name}`);
  const holder = globalThis as unknown as Record<symbol, T | undefined>;
  const value = holder[key] ?? create();
  holder[key] = value;
  return value;
}
