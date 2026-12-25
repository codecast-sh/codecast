/**
 * Workspace contract validator + state persistence.
 *
 * The contract is the load-bearing concept: when a workspace is in state
 * "ready", agents can assume specific guarantees hold. This module both:
 *   (a) checks those guarantees against a live workspace, and
 *   (b) persists workspace state to disk so it survives daemon restarts.
 *
 * State location:
 *   <repoRoot>/.codecast/workspaces/<name>/state.json
 *
 * The state file is small (< 1KB) and intended to be queryable by both the
 * CLI (`cast workspace status`) and the daemon (for crash recovery).
 */

import { execSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPortFree } from "./ports.js";
import { atomicWriteFile } from "../atomicWrite.js";
import type {
  ChromeBinding,
  ContractCheck,
  ContractResult,
  Workspace,
  WorkspaceManifest,
  WorkspacePurpose,
  WorkspaceState,
} from "./types.js";

/** Convenctional location of per-workspace state files relative to repo root. */
export const WORKSPACES_STATE_DIR = ".codecast/workspaces";

/** Persisted state snapshot. A subset of Workspace minus mutable runtime fields. */
export interface PersistedWorkspaceState {
  noPorts?: boolean;
  name: string;
  path: string;
  branch: string;
  resourceIndex: number;
  state: WorkspaceState;
  manifest: WorkspaceManifest;
  ports: Record<string, number>;
  env: Record<string, string>;
  /** ISO timestamp of last state mutation. */
  updatedAt: string;
  /** Last contract result, if available. */
  contract?: ContractResult;
  /** Chrome process bound to this workspace while one started on demand runs. */
  chrome?: ChromeBinding;
  /** The ref/commit the worktree branch was created at (a cloud seed's hidden ref). */
  startPoint?: string;
  /** The commit HEAD is reset to after setup (the laptop HEAD of a seeded worktree). */
  seedBase?: string;
  /** Session uuids that acquired or attached to this workspace (recordWorkspaceSession). */
  sessions?: string[];
  /** Set only on a workspace a tool made for itself (Workspace.purpose). */
  purpose?: WorkspacePurpose;
  /** When an acquire found this record's worktree or branch gone and took its port slot back: it is named that once. */
  portsReclaimedAt?: string;
}

/** Canonical projection of persisted state back into a Workspace. */
export function stateToWorkspace(s: PersistedWorkspaceState): Workspace {
  return {
    ...(s.noPorts ? { noPorts: true } : {}),
    name: s.name,
    path: s.path,
    branch: s.branch,
    resourceIndex: s.resourceIndex,
    manifest: s.manifest,
    ports: s.ports,
    env: s.env,
    state: s.state,
    contract: s.contract,
    chrome: s.chrome,
    ...(s.startPoint ? { startPoint: s.startPoint } : {}),
    ...(s.seedBase ? { seedBase: s.seedBase } : {}),
    ...(s.purpose ? { purpose: s.purpose } : {}),
  };
}

// ---------------------------------------------------------------------------
// State persistence
// ---------------------------------------------------------------------------

function stateFilePath(repoRoot: string, name: string): string {
  return path.join(repoRoot, WORKSPACES_STATE_DIR, name, "state.json");
}

export function readState(repoRoot: string, name: string): PersistedWorkspaceState | null {
  const p = stateFilePath(repoRoot, name);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as PersistedWorkspaceState;
  } catch {
    return null;
  }
}

/**
 * Where a workspace named `name` lives, looking in each checkout root in order
 * (the cwd's own first, then the repository's other worktrees): a workspace is
 * recorded under the root it was acquired from, so one acquired from a linked
 * worktree is invisible from the main checkout. The tracked path wins over the
 * default layout; a path that no longer exists is skipped.
 */
export function locateWorkspace(roots: string[], name: string): { path: string; root: string } | null {
  for (const root of roots) {
    const candidates = [readState(root, name)?.path, path.join(root, ".codecast/worktrees", name)];
    const hit = candidates.find((p): p is string => !!p && fs.existsSync(p));
    if (hit) return { path: hit, root };
  }
  return null;
}

export function writeState(repoRoot: string, state: PersistedWorkspaceState): void {
  const p = stateFilePath(repoRoot, state.name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Lifecycle writers rebuild the record from a Workspace, which does not carry
  // the sessions; they are history, so a rewrite keeps them.
  const sessions = state.sessions ?? readState(repoRoot, state.name)?.sessions;
  atomicWriteFile(p, JSON.stringify(sessions ? { ...state, sessions } : state, null, 2));
}

export function deleteState(repoRoot: string, name: string): void {
  const dir = path.dirname(stateFilePath(repoRoot, name));
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function listStates(repoRoot: string): PersistedWorkspaceState[] {
  const dir = path.join(repoRoot, WORKSPACES_STATE_DIR);
  if (!fs.existsSync(dir)) return [];
  const out: PersistedWorkspaceState[] = [];
  for (const entry of fs.readdirSync(dir)) {
    // Skip internal directories (leading underscore) — e.g., _pool/.
    if (entry.startsWith("_")) continue;
    const s = readState(repoRoot, entry);
    // Sanity check: ensure this looks like a workspace state file, not some
    // other JSON we accidentally landed on.
    if (s && typeof s.name === "string" && typeof s.path === "string") {
      out.push(s);
    }
  }
  return out;
}

/**
 * Record that a session acquired or attached to a workspace. The record itself
 * is the only witness: a session that runs `cast ws acquire` halfway through
 * was started in the main checkout, so nothing on its conversation names the
 * worktree it then works in. Published with the worktree (worktreeMirror.ts).
 */
export function recordWorkspaceSession(repoRoot: string, name: string, sessionId: string | null): void {
  const current = sessionId ? readState(repoRoot, name) : null;
  if (!current || current.sessions?.includes(sessionId!)) return;
  writeState(repoRoot, { ...current, sessions: [...(current.sessions ?? []), sessionId!] });
}

/** Transition a workspace's persisted state. No-op if state file is missing. */
export function setState(
  repoRoot: string,
  name: string,
  next: WorkspaceState,
): PersistedWorkspaceState | null {
  const current = readState(repoRoot, name);
  if (!current) return null;
  current.state = next;
  current.updatedAt = new Date().toISOString();
  writeState(repoRoot, current);
  return current;
}

// ---------------------------------------------------------------------------
// Contract validation
// ---------------------------------------------------------------------------

/**
 * Validate that a workspace meets the contract. Performs all checks even if
 * an early one fails so the result lists every problem at once.
 */
export async function validateContract(ws: Workspace): Promise<ContractResult> {
  const checks: ContractCheck[] = [];

  checks.push(check("worktree-exists", () => {
    if (!fs.existsSync(ws.path)) return "worktree directory missing";
    if (!fs.statSync(ws.path).isDirectory()) return "worktree path is not a directory";
    return null;
  }));

  checks.push(check("git-branch", () => {
    if (!fs.existsSync(path.join(ws.path, ".git"))) {
      return "no .git in worktree (not a git working tree)";
    }
    try {
      const actual = execSync("git rev-parse --abbrev-ref HEAD", {
        cwd: ws.path,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      if (actual !== ws.branch) {
        return `branch is '${actual}', expected '${ws.branch}'`;
      }
      return null;
    } catch (e) {
      return `git rev-parse failed: ${(e as Error).message}`;
    }
  }));

  // Dependency directories. We can only check ones we know about — the
  // detected install commands give us hints. The check is light: presence
  // of a directory, not its contents.
  checks.push(check("deps-installed", () => {
    const probes = depsProbes(ws.manifest);
    if (probes.length === 0) return null; // nothing to verify
    for (const probe of probes) {
      const p = path.resolve(ws.path, probe);
      if (fs.existsSync(p)) return null;
    }
    return `none of expected dep dirs found: ${probes.join(", ")}`;
  }));

  // Manifest env vars present in the workspace env.
  checks.push(check("env-vars", () => {
    const missing: string[] = [];
    for (const k of Object.keys(ws.manifest.env)) {
      if (!(k in ws.env)) missing.push(k);
    }
    if (missing.length > 0) return `missing env vars: ${missing.join(", ")}`;
    return null;
  }));

  // Each declared named port should appear in computed ports + env.
  for (const portName of Object.keys(ws.manifest.ports)) {
    checks.push(check(`port:${portName}`, () => {
      if (!(portName in ws.ports)) return "not allocated";
      const expectedEnv = `PORT_${portName.toUpperCase()}`;
      if (ws.env[expectedEnv] !== String(ws.ports[portName])) {
        return `env ${expectedEnv} missing or mismatched`;
      }
      return null;
    }));
  }

  // Run async port-free checks in parallel.
  for (const [portName, portNum] of Object.entries(ws.ports)) {
    const free = await isPortFree(portNum);
    checks.push({
      name: `port-free:${portName}`,
      ok: free,
      // Free is a positive condition for an unstarted workspace; if the
      // service-runner has started something on this port we expect NOT
      // free. For v1 we don't know which case applies, so we mark this
      // as a warning-style check that doesn't fail the contract.
      // (Bias toward "ok unless we're sure otherwise".)
      ...(free ? {} : { reason: `port ${portNum} in use (may be a running service, ok if expected)` }),
    });
  }

  // Aggregate (ignore warning-style port-free results since their meaning
  // depends on service state — see comment above).
  const failures = checks.filter((c) => !c.ok && !c.name.startsWith("port-free:"));
  return { ok: failures.length === 0, checks };
}

function check(name: string, fn: () => string | null): ContractCheck {
  try {
    const reason = fn();
    if (reason === null) return { name, ok: true };
    return { name, ok: false, reason };
  } catch (e) {
    return { name, ok: false, reason: (e as Error).message };
  }
}

/**
 * Probes for "deps installed" — in-worktree markers that an install command
 * is known to produce. Only high-confidence probes are listed. Commands that
 * write to user-global caches (e.g., `cargo fetch` → ~/.cargo, `go mod
 * download` → $GOPATH/pkg/mod) leave no in-worktree marker, so we skip the
 * check rather than fail it. The setup runner already verified the install
 * exited 0 — that's the strong signal.
 */
function depsProbes(m: WorkspaceManifest): string[] {
  const probes = new Set<string>();
  for (const install of m.setup.install) {
    // Each marker sits in the directory the install runs in (`cd outreach && bun install`).
    const { dir, cmd } = installDir(install);
    const markers: string[] = [];
    if (/\b(bun|npm|pnpm|yarn)\b/.test(cmd)) markers.push("node_modules");
    if (/\bcargo\s+build\b/.test(cmd)) markers.push("target");
    if (/\bpoetry\s+install\b/.test(cmd)) markers.push(".venv");
    if (/\buv\s+sync\b/.test(cmd)) markers.push(".venv");
    // Bare pip installs into whichever Python runs it and makes no .venv; one it names, it needs.
    if (/\bpipenv\b/.test(cmd) || (/\bpip\b/.test(cmd) && /\.venv\b/.test(cmd))) markers.push(".venv");
    if (/\bbundle\s+install\b/.test(cmd)) markers.push("vendor/bundle");
    // Intentionally NOT probed:
    //   cargo fetch — writes to ~/.cargo/registry/cache, no worktree marker
    //   go mod download — writes to $GOPATH/pkg/mod, no worktree marker
    for (const marker of markers) probes.add(path.join(dir, marker));
  }
  return [...probes];
}

/** The directory an install command runs in, relative to the workspace, after its leading `cd <dir> &&` (or `;`) steps. */
function installDir(install: string): { dir: string; cmd: string } {
  const step = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*([\s\S]*)$/.exec(install);
  if (!step) return { dir: ".", cmd: install };
  const rest = installDir(step[2]);
  return { dir: path.join(step[1].replace(/^(["'])(.*)\1$/, "$2"), rest.dir), cmd: rest.cmd };
}
