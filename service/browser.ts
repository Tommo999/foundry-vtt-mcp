export type BrowserIdentity = { worldId: string; userId: string; accessKey: string };

export type BrowserSessionOptions = {
  endpoint: URL;
  profileDirectory: string;
  environmentIdentity: boolean;
  worldReadyTimeout: number;
};

/** A logged-in Foundry page for one identity. The adapter owns login and browser lifecycle. */
export interface BrowserSession {
  /** Open and authenticate the page. Callers time the command, not login, separately. */
  open(): Promise<void>;
  evaluate<Input, Output>(script: (input: Input) => Output | Promise<Output>, input: Input): Promise<Output>;
  logout(): Promise<void>;
  close(): Promise<void>;
}

/** One live browser process. Its sessions use separate contexts. */
export interface BrowserConnection {
  open(identity: BrowserIdentity, options: BrowserSessionOptions): BrowserSession;
  onDisconnect(listener: () => void): void;
  close(): Promise<void>;
}

/** Replaceable browser lifecycle. The default adapter loads Playwright only when connecting. */
export interface BrowserAdapter {
  connect(): Promise<BrowserConnection>;
}
