import type { WorldMethod } from "../module/command-contract.mjs";

export type Command<Method extends WorldMethod = WorldMethod> = Readonly<{
  method: Method;
  args: unknown;
}>;

export type CommandError = Readonly<{ code: string; message: string }>;
export type CommandOutcome<T = unknown> = Readonly<{ value: T }> | Readonly<{ error: CommandError }>;

export class WorldError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/**
 * One Foundry world command. Both the Playwright-backed and player-session
 * transports execute through this contract. A transport tries a command at most
 * once: a disconnect throws WorldError and never retries, replays, or falls back.
 */
export interface CommandTransport {
  execute<T>(request: Command): Promise<T>;
}

export function command<Method extends WorldMethod>(method: Method, args: unknown = {}): Command<Method> {
  return Object.freeze({ method, args });
}

export function settle<T>(outcome: CommandOutcome<T>): T {
  if ("error" in outcome) throw new WorldError(outcome.error.code, outcome.error.message);
  return outcome.value;
}
