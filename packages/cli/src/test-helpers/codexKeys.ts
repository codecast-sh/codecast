import { afterEach, beforeEach } from "bun:test";

const KEYS = ["CODEX_API_KEY", "OPENAI_API_KEY"] as const;

/** An API key in the runner's own environment runs Codex too (codexCliSignedOut): the tests of this scope see none, and it is put back after each. */
export function withoutCodexKeys(): void {
  let had: (string | undefined)[] = [];
  beforeEach(() => { had = KEYS.map((k) => process.env[k]); for (const k of KEYS) delete process.env[k]; });
  afterEach(() => KEYS.forEach((k, i) => { if (had[i] === undefined) delete process.env[k]; else process.env[k] = had[i]; }));
}
