// The two shapes the daemon keeps for an agent process it found: what a search returned
// (ClaudeSessionInfo) and what its cache holds (CachedProcessInfo). Types only, so the daemon
// imports them with `import type` and nothing loads.

export interface ClaudeSessionInfo {
  pid: number;
  tty: string;
  sessionId: string;
  termProgram?: string;
  // Found by its folder and start time, which is a guess, so nothing proves its conversation (provenLinks.ts).
  byFolder?: boolean;
}

export interface CachedProcessInfo {
  pid: number;
  tty: string;
  tmuxTarget?: string;
  termProgram?: string;
  byFolder?: boolean;
  lastVerified: number;
  // When this mapping was FILLED (not last revalidated): the reference point a
  // newer hook-written registry registration supersedes (see
  // registrySupersedesCachedPid, the stale-pid self-heal).
  filledAt: number;
}
