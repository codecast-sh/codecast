import { spawn } from "../../proc.js";
import { HOST_PATH_EXPORT } from "../syncSide.js";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFile } from "../../atomicWrite.js";
import { CODECAST_OWNED_HOME_PATHS, CODEX_HOOK_APPROVAL_REL } from "../../codecastOwned.js";
import { readLocalConfig } from "../../config/readLocalConfig.js";
import { defaultConfigDir } from "../../config/configDir.js";

import { isCloudMirrorEnabled, type Config } from "../../config/types.js";
import { deviceId as localDeviceId } from "../../remote/device.js";
import { claudeProjectDirName } from "../../projectPathResolver.js";
import { remoteHome, sshBase, sshDestination, type RemoteHost } from "../../remote/session-move.js";
import { withMirrorLock, type ApplyResult, type MirrorStamp } from "./apply.js";
import { featureSwitches } from "./features.js";
import { pullHostMemory, sshMemoryReader, type PulledMemory } from "./memoryBack.js";
import { buildMirrorBundle, sha256, type BuiltBundle } from "./bundle.js";
import { MIRROR_MANAGED_ROOTS, collectMirrorSources, renderInventoryForHost, type Inventory, type MirrorSources } from "./inventory.js";
import { TouchLedger, ledgerUnchanged, signLedger, type MirrorLedger } from "./ledger.js";
import { projectDestination, projectPathMappings, readProjectRegistrations, unregisterProjectContext, type ProjectRegistration } from "./projectRefresh.js";
import { codecastHookTrustKeys, codexHookApproval } from "../../codexHookTrust.js";
import { goneSourceRoots, noteGone } from "./heldProjects.js";
import { AGENT_RUNTIME_ROOTS, GONE_PROJECT_REASON, collectProjectContextAsync, type ProjectContext } from "./discovery.js";
import { transformByKind, type MirrorKind, type TransformContext } from "./transform.js";
import { versionAtLeast } from "../../agentPreflight.js";
import { CLOUD_START_RUN_MS } from "@codecast/shared/contracts";

const gzipAsync = promisify(gzip);

export const MIRROR_APPLY_COMMAND = `${HOST_PATH_EXPORT}; cast cloud mirror-apply --stdin`;
export const MIRROR_PUSH_TIMEOUT_MS = 5 * 60_000;
export const OLDER_HOST_REASON = "host cast older than this laptop — cast hosts provision";
/** The first release whose receiver never deletes a file git tracks and never overwrites work the host has not committed (ct-117886, ct-117902). */
export const SAFE_RECEIVER_VERSION = "1.1.674";
export const NOT_LOGGED_IN_REASON = "not logged in on this laptop — cast login";

/** Ownership refusals use a longer retry delay. */
export const FINAL_REFUSALS: ReadonlySet<string> = new Set(["other_user", "other_device", "other_home"]);
export const MIRROR_RETRY_MS = 60_000;
export const MIRROR_REFUSAL_RETRY_MS = 5 * 60_000;
export const HOST_EDIT_REASON = "remote edit conflict";

/**
 * How long a fast tick leaves a host alone after a push of this hash failed
 * for this reason. A transport failure or an older host clears on its own,
 * so a minute. Ownership is a human's call, so five. A host edit stays until
 * the human resolves it on the host or the laptop copy changes, so the fast
 * tick never retries it: only the periodic verify tick does (2026-09-22: the
 * retry rebuilt and re-uploaded 170 MiB every other minute to be refused
 * again by the same two edited files).
 */
export function failureRetryDelayMs(reason: string): number {
  if (FINAL_REFUSALS.has(reason)) return MIRROR_REFUSAL_RETRY_MS;
  if (reason.includes(HOST_EDIT_REASON)) return Number.POSITIVE_INFINITY;
  return MIRROR_RETRY_MS;
}

export function hostKey(host: RemoteHost): string {
  return sshDestination(host);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export interface HomeMirrorSummary {
  files: Array<{ path: string; kind: MirrorKind; mode: string; size: number }>;
  skipped: Array<{ path: string; reason: string }>;
  scrubbed: string[];
  excludesApplied: string[];
  gitIdentity: Inventory["gitIdentity"];
  totalBytes: number;
  warnings: string[];
  /** Registered project folders gone from this machine, left out of the bundle. */
  goneProjects: string[];
}

export interface HomeMirror extends BuiltBundle {
  summary: HomeMirrorSummary;
  /** Every path the build touched, signed. A later tick reuses the hash while the ledger holds. */
  ledger: MirrorLedger;
}

/**
 * One tick's collection, shared by every host the tick mirrors to. The walk,
 * the read and the credential scan of the home and of each project root are
 * host-independent and are the whole cost of a build; only the path remap and
 * the bundle differ per host.
 */
export class MirrorSourceCache {
  readonly ledger = new TouchLedger();
  /** Keyed by the gone project folders whose references it skips: hosts share one unless their registrations differ there. */
  readonly inventories = new Map<string, Promise<MirrorSources>>();
  readonly discoveries = new Map<string, Promise<ProjectContext>>();
  signed?: Promise<MirrorLedger>;
  /** One stat pass per remembered ledger per tick, however many hosts share it. */
  readonly checks = new Map<MirrorLedger, Promise<boolean>>();
  stillHolds(ledger: MirrorLedger): Promise<boolean> {
    let check = this.checks.get(ledger);
    if (!check) { check = ledgerUnchanged(ledger); this.checks.set(ledger, check); }
    return check;
  }
  /**
   * Forget what was read: the laptop's files changed under this tick (a
   * memory pull wrote some), so the next build reads them again. The touch
   * ledger stays; it only ever names paths to watch.
   */
  invalidate(): void {
    this.inventories.clear();
    this.discoveries.clear();
    this.signed = undefined;
    this.checks.clear();
  }
}

export interface BuildHomeMirrorOptions {
  config: Config | null | undefined;
  hostHome: string;
  home?: string;
  localGitRoot?: string;
  takeOver?: boolean;
  deviceId?: string;
  castVersion?: string;
  gitEnv?: NodeJS.ProcessEnv;
  projects?: ProjectRegistration[];
  /** Shared across the hosts of one tick; a fresh one is used when absent. */
  sources?: MirrorSourceCache;
  /** Inside a repo, carry only untracked agent context (for a host whose receiver keeps tracked files): git and the folder sync carry the rest. */
  narrowProjects?: boolean;
  /** Host-edited memories this push has taken in (memoryBack.ts). */
  reconciled?: Array<{ path: string; sha: string }>;
}

/** Collect + transform + bundle. Throws when the inventory refuses (size cap). */
export async function buildHomeMirror(opts: BuildHomeMirrorOptions): Promise<HomeMirror> {
  const home = opts.home ?? (process.env.HOME || os.homedir());
  const sources = opts.sources ?? new MirrorSourceCache();
  const projects = (opts.projects ?? []).filter((p) => !p.retired);
  // A gone folder has no context to read, so its target is named as held
  // (heldProjects.ts). Its path mapping, memory and MCP scope come from the
  // home and travel as before.
  const goneRoots = await goneSourceRoots(projects, opts.localGitRoot, sources.ledger);
  const present = projects.filter((p) => !goneRoots.includes(p.sourceRoot));
  const goneKey = goneRoots.join("\0");
  let inventory = sources.inventories.get(goneKey);
  if (!inventory) {
    inventory = collectMirrorSources({ home, config: opts.config, localGitRoot: opts.localGitRoot, gitEnv: opts.gitEnv, goneRoots, ledger: sources.ledger });
    sources.inventories.set(goneKey, inventory);
  }
  const inv = renderInventoryForHost(await inventory, opts.hostHome);
  const retired = (opts.projects ?? []).filter((p) => p.retired);
  const canonicalProjects = [...projects].sort((a, b) => a.targetRoot.length - b.targetRoot.length || a.targetRoot.localeCompare(b.targetRoot));
  const discoveries = new Map<string, ProjectContext>();
  for (const project of present) if (!discoveries.has(project.sourceRoot)) {
    const discoveryKey = `${project.sourceRoot}\0${opts.narrowProjects ? "narrow" : "wide"}\0${goneKey}`;
    let discovery = sources.discoveries.get(discoveryKey);
    if (!discovery) {
      discovery = collectProjectContextAsync({ root: project.sourceRoot, home, includeTracked: !opts.narrowProjects, agentContextOnly: opts.narrowProjects, includeAncestors: true, config: opts.config, goneRoots, ledger: sources.ledger });
      sources.discoveries.set(discoveryKey, discovery);
    }
    discoveries.set(project.sourceRoot, await discovery);
  }
  const mappings = (project: ProjectRegistration) => projectPathMappings(project, home, opts.hostHome, discoveries.get(project.sourceRoot)?.files.map((f) => f.sourcePath));
  const ctx: TransformContext = { fromHome: home, toHome: opts.hostHome, pathMappings: canonicalProjects.flatMap(mappings), keptHookTrust: codecastHookTrustKeys(home) };
  const scrubbed: string[] = [];
  const skipped = [...inv.skipped, ...goneRoots.map((root) => ({ path: root, reason: GONE_PROJECT_REASON }))];
  const warnings = [...(inv.warnings ?? [])];
  const entries: Array<{ path: string; kind: MirrorKind; mode: "0600" | "0700"; bytes: Buffer }> = [];
  const byPath = new Map<string, (typeof entries)[number]>();
  const add = (e: { path: string; kind: MirrorKind; mode: "0600" | "0700"; bytes: Buffer }, context = ctx) => {
    let transformed: ReturnType<typeof transformByKind>;
    try {
      transformed = transformByKind(e.kind, e.bytes, context, { prescanned: true });
      if (e.kind === "claude-mcp") {
        const source = JSON.parse(e.bytes.toString("utf8"));
        const projection = JSON.parse(transformed.bytes.toString("utf8"));
        for (const project of projects) {
          const settings = source.projects?.[project.sourceRoot];
          if (!settings) continue;
          const scoped = transformByKind(e.kind, Buffer.from(JSON.stringify({ projects: { [project.sourceRoot]: settings } })), { fromHome: home, toHome: opts.hostHome, pathMappings: mappings(project) }, { prescanned: true });
          Object.assign(projection.projects ??= {}, JSON.parse(scoped.bytes.toString("utf8")).projects);
          transformed.scrubbed.push(...scoped.scrubbed);
        }
        transformed.bytes = Buffer.from(JSON.stringify(projection, null, 2) + "\n");
      }
    }
    catch (err) { throw new Error(`cannot transform required context ${e.path}: ${err instanceof Error ? err.message : String(err)}`); }
    const existing = byPath.get(e.path);
    if (existing) {
      if (!existing.bytes.equals(transformed.bytes) || existing.mode !== e.mode) throw new Error(`conflicting context sources for ${e.path}`);
      return;
    }
    const entry = { ...e, bytes: transformed.bytes };
    entries.push(entry);
    byPath.set(e.path, entry);
    for (const item of transformed.scrubbed) scrubbed.push(`${e.path}: ${item}`);
  };
  for (const e of inv.entries) {
    add(e);
    for (const project of projects) {
      const prefix = `.claude/projects/${claudeProjectDirName(project.sourceRoot)}/memory/`;
      if (e.path.startsWith(prefix)) add({ ...e, path: `.claude/projects/${claudeProjectDirName(project.targetRoot)}/memory/${e.path.slice(prefix.length)}` }, { fromHome: home, toHome: opts.hostHome, pathMappings: mappings(project) });
    }
  }
  const targetRel = (project: ProjectRegistration) => path.posix.relative(opts.hostHome, project.targetRoot);
  const heldTargets = projects.filter((p) => !present.includes(p)).map(targetRel);
  const namedBy: Record<string, string[]> = {};
  for (const project of present) {
    const discovered = discoveries.get(project.sourceRoot)!;
    skipped.push(...discovered.skipped);
    warnings.push(...discovered.warnings);
    const context = { fromHome: home, toHome: opts.hostHome, pathMappings: mappings(project) };
    const strandedLinks = new Set<string>();
    for (const file of discovered.files) {
      const dest = projectDestination(file.sourcePath, project, home, opts.hostHome);
      // The host's checkout recreates a tracked link that leaves the project;
      // its files are of use only where that link, resolved on the host, lands.
      // Its target here may be another link (`.codex -> ../alias`), so the
      // host's landing is compared with this machine's first hop, not the real path.
      if (file.throughLink) {
        const link = file.throughLink;
        const hostLink = path.posix.join(opts.hostHome, projectDestination(link.path, project, home, opts.hostHome));
        const lands = path.posix.resolve(path.posix.dirname(hostLink), link.target);
        const firstHop = path.resolve(path.dirname(link.path), link.target);
        let hostFirstHop: string | null = null;
        try { hostFirstHop = path.posix.join(opts.hostHome, projectDestination(firstHop, project, home, opts.hostHome)); } catch { /* outside home: nowhere the host can match */ }
        if (lands !== hostFirstHop) {
          if (!strandedLinks.has(link.path)) warnings.push(`${hostLink} -> ${link.target} resolves elsewhere on the host; the files behind it stay on this machine`);
          strandedLinks.add(link.path);
          continue;
        }
      }
      const scoped = file.scope === "project" || dest !== path.relative(home, file.sourcePath);
      if (!scoped && dest === ".gitconfig") continue;
      add({ path: dest, kind: file.kind, mode: file.mode, bytes: file.bytes }, scoped ? context : ctx);
      if (!dest.startsWith(`${targetRel(project)}/`)) (namedBy[dest] ??= []).push(targetRel(project));
    }
  }
  const approval = await codexHookApproval(home);
  if (approval) entries.push({ path: CODEX_HOOK_APPROVAL_REL, kind: "verbatim", mode: "0600", bytes: Buffer.from(JSON.stringify(approval) + "\n") });
  const staleCommands = skipped.filter((s) => s.path.startsWith(".local/bin/") && /dangling/i.test(s.reason));
  warnings.push(...staleCommands.map((s) => `omitted unavailable local command ${s.path}`));
  const failures = skipped.filter((s) => !staleCommands.includes(s) && /unparseable|unreadable|read failed|failed to read|missing reference|dangling/i.test(s.reason));
  if (failures.length) throw new Error(`incomplete context inventory: ${failures.map((s) => `${s.path}: ${s.reason}`).join("; ")}`);
  const built = buildMirrorBundle(entries, {
    source: {
      device_id: opts.deviceId ?? localDeviceId(),
      user_id: opts.config?.user_id ?? "",
      home,
      platform: process.platform,
      cast_version: opts.castVersion ?? "",
    },
    target_home: opts.hostHome,
    project_roots: present.map(targetRel),
    held_projects: heldTargets,
    named_by: namedBy,
    // Codecast-owned paths ride along as unmanaged so a host on an older cast
    // releases one it used to manage (the statusline hook) instead of reporting
    // its own rewrite of it as a remote edit on every push. A held target rides
    // along for a host too old to know holds: it releases it instead of pruning.
    unmanaged_roots: [...new Set([...AGENT_RUNTIME_ROOTS, ...CODECAST_OWNED_HOME_PATHS, ...heldTargets, ...retired.flatMap((p) => [path.posix.relative(opts.hostHome, p.targetRoot), `.claude/projects/${claudeProjectDirName(p.targetRoot)}/memory`])])],
    managed_roots: [...new Set([...MIRROR_MANAGED_ROOTS, ...entries.map((e) => e.path)])],
    take_over: opts.takeOver ?? false,
    features: featureSwitches(opts.config as Record<string, unknown> | null | undefined),
    reconciled: opts.reconciled,
    skipped,
    scrubbed,
    excludes_applied: inv.excludesApplied,
  });
  return {
    ...built,
    summary: {
      files: built.header.files.map((f) => ({ path: f.path, kind: f.kind, mode: f.mode, size: f.size })),
      skipped,
      scrubbed,
      excludesApplied: inv.excludesApplied,
      gitIdentity: inv.gitIdentity,
      totalBytes: built.header.files.reduce((n, f) => n + f.size, 0),
      warnings: [...new Set(warnings)],
      goneProjects: goneRoots,
    },
    ledger: await (sources.signed ??= signLedger(sources.ledger.paths)),
  };
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface MirrorPushOutcome {
  pushed: boolean;
  hash?: string;
  result?: ApplyResult;
  /** Why nothing was applied (a refusal, an older host). Transport errors throw. */
  reason?: string;
}

function lastJsonLine(out: string): unknown {
  const line = out.trim().split("\n").reverse().find((l) => l.trimStart().startsWith("{"));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

function isApplyResult(value: unknown): value is ApplyResult {
  const r = value as ApplyResult | null;
  return !!r && typeof r.hash === "string" && Array.isArray(r.applied) && Array.isArray(r.errors)
    && Array.isArray(r.host_edited) && Array.isArray(r.pruned) && typeof r.unchanged === "number";
}

function applyFailure(r: ApplyResult): string {
  return [r.refused, ...r.errors.map((e) => `${e.path}: ${e.error}`), ...r.host_edited.map((p) => `${p}: ${HOST_EDIT_REASON}`)].filter(Boolean).join("; ");
}

/**
 * Stream one bundle to the host's `cast cloud mirror-apply --stdin` and read
 * its one-line JSON reply. Exit 3 is a refusal (reason in the reply); an
 * `unknown command` reply is an older host. Neither the bundle nor the
 * host's stdout ever appears in an error message.
 */
async function mirrorSsh(host: RemoteHost, command: string, opts: { input?: Buffer; timeoutMs: number; signal?: AbortSignal; what?: string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...sshBase(host), hostKey(host), command], { stdio: ["pipe", "pipe", "pipe"] });
    let failure: Error | undefined;
    const cancel = (error: Error) => {
      failure ??= error;
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = () => cancel(new Error("mirror operation aborted"));
    const timer = setTimeout(() => cancel(new Error(`${opts.what ?? "mirror push"} timed out after ${Math.round(opts.timeoutMs / 1000)}s`)), opts.timeoutMs);
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; if (stdout.length > 32 * 1024 * 1024) cancel(new Error("mirror reply exceeds receive limit")); });
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4096); });
    child.on("error", (err) => { failure ??= err; });
    child.on("close", async (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      if (failure && child.pid) {
        const deadline = performance.now() + 1_000;
        for (;;) {
          try { process.kill(child.pid, 0); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
            reject(new Error("mirror SSH cleanup unconfirmed: cannot verify process exit"));
            return;
          }
          if (performance.now() >= deadline) {
            reject(new Error("mirror SSH cleanup unconfirmed: process remains after close"));
            return;
          }
          await new Promise((done) => setTimeout(done, 10));
        }
      }
      if (failure) reject(failure); else resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input);
  });
}

export async function pushMirrorToHostAsync(host: RemoteHost, bundle: Buffer, opts: { timeoutMs?: number; signal?: AbortSignal; command?: string } = {}): Promise<MirrorPushOutcome> {
  const command = `gzip -dc | ( ${opts.command ?? MIRROR_APPLY_COMMAND} )`;
  const { code, stdout, stderr } = await mirrorSsh(host, command, { input: await gzipAsync(bundle), timeoutMs: opts.timeoutMs ?? MIRROR_PUSH_TIMEOUT_MS, signal: opts.signal });
  const reply = lastJsonLine(stdout) as ApplyResult | null;
  // A file the host edited is a conflict (decision sd-216): the rest applied, but the push is not delivered until a human settles it or the laptop copy changes.
  if (isApplyResult(reply) && (reply.errors.length || reply.host_edited.length)) {
    return { pushed: false, hash: reply.hash, result: reply, reason: applyFailure(reply) };
  }
  if (code === 0 && isApplyResult(reply) && !reply.refused) {
    return { pushed: true, hash: reply.hash, result: reply };
  }
  if (code === 3) {
    return { pushed: false, reason: reply?.refused ?? "refused", result: reply ?? undefined };
  }
  if (!reply && stdout.trim().startsWith("{")) throw new Error("host returned an incomplete config mirror reply — update Codecast on the host and retry");
  if (code !== 0 && /unsupported mirror bundle version|not a mirror bundle \(bad magic\)/.test(String((reply as unknown as { error?: string })?.error ?? ""))) return { pushed: false, reason: OLDER_HOST_REASON };
  // An older cast answers `unknown command`; a box with no cast on PATH at all
  // answers `not found` / exit 127. Both are cured by provisioning.
  if (code === 127 || /unknown command|error: unknown|not found/i.test(stderr)) return { pushed: false, reason: OLDER_HOST_REASON };
  const brief = stderr.trim().split("\n").filter(Boolean).pop()?.slice(0, 160);
  throw new Error(`mirror push failed (exit ${code ?? "signal"})${brief ? `: ${brief}` : ""}`);
}

/** How long the stamp read may take: its reply lists every mirrored file (6.4 MB for 13,759 on 2026-10-05), and 20s ran out on a loaded laptop. */
export const MIRROR_STAMP_TIMEOUT_MS = 120_000;

const MIRROR_VERIFY_COMMAND = `${HOST_PATH_EXPORT}; cast --version; cast cloud mirror-apply --verify`;

/** The host stamp after verification against actual bytes and modes, with the version of the cast that answered. */
export async function readRemoteMirrorStamp(host: RemoteHost, timeoutMs = MIRROR_STAMP_TIMEOUT_MS, signal?: AbortSignal, command = MIRROR_VERIFY_COMMAND, strict = false): Promise<MirrorStamp | null> {
  const response = await mirrorSsh(host, command, { timeoutMs, signal, what: "reading the host's mirror stamp" });
  if (strict && response.code !== 0) throw new Error(response.stderr.trim() || `mirror verification failed (exit ${response.code})`);
  const out = response.code === 0 ? response.stdout : null;
  if (!out) return null;
  try {
    const parsed = lastJsonLine(out) as MirrorStamp | null;
    if (parsed === null) return null;
    if (parsed && typeof parsed === "object" && typeof parsed.hash === "string") {
      // The line that is a version and nothing else: a login banner names versions too.
      const version = out.split("\n").map((l) => l.trim()).reverse().find((l) => /^\d+\.\d+\.\d+$/.test(l));
      return version ? { ...parsed, cast_version: version } : parsed;
    }
    if (strict) throw new Error("receiver returned an invalid mirror stamp");
    return null;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Laptop stamps
// ---------------------------------------------------------------------------

export interface LocalMirrorStamp {
  hash: string;
  at: string;
  last_failure?: { reason: string; at: string; hash: string };
  /**
   * The host's receiver last said it releases, never deletes, a tracked
   * project file the bundle stops carrying (apply.ts). A hint for which bundle
   * the fast tick hashes; a push narrows only on the --verify read it makes
   * just before sending.
   */
  keeps_tracked?: boolean;
}

export type LocalMirrorStamps = Record<string, LocalMirrorStamp>;

export function localStampsFile(): string {
  return path.join(defaultConfigDir(), "browser", "mirror-pushes.json");
}

export function readLocalStamps(file = localStampsFile()): LocalMirrorStamps {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLocalStamps(stamps: LocalMirrorStamps, file = localStampsFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFile(file, JSON.stringify(stamps, null, 2) + "\n", { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// One host, now (prepare / move / provision / `cast hosts sync`)
// ---------------------------------------------------------------------------

export interface MirrorHomeOptions {
  onProgress?: (m: string) => void;
  /** Push even when the local stamp says the host is in step. */
  force?: boolean;
  takeOver?: boolean;
  config?: Config | null;
  localGitRoot?: string;
  onlyIfChanged?: boolean;
  signal?: AbortSignal;
  /** Injection for tests. */
  deps?: Partial<MirrorDeps>;
  /** The tick's shared collection (see MirrorSourceCache). */
  sources?: MirrorSourceCache;
}

export interface MirrorHomeOutcome extends MirrorPushOutcome {
  /** Set when verification succeeds or a failed fast tick is backing off. */
  skipped?: "in step" | "refused earlier";
  changed: number;
}

const localQueues = new Map<string, Promise<unknown>>();

async function queued<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = localQueues.get(key) ?? Promise.resolve();
  const run = prior.catch(() => {}).then(fn);
  localQueues.set(key, run);
  try { return await run; } finally { if (localQueues.get(key) === run) localQueues.delete(key); }
}

function resolveDeps(partial: Partial<MirrorDeps> = {}, signal?: AbortSignal): MirrorDeps {
  const defaults = defaultDeps(signal);
  return {
    ...defaults, ...partial, lock: partial.lock ?? (partial.readLocalStamps ? queued : defaults.lock),
    retireProjects: partial.retireProjects ?? (partial.readLocalStamps ? async () => {} : defaults.retireProjects),
    pullMemory: partial.pullMemory ?? (partial.readLocalStamps ? async () => ({ written: 0, reconciled: [] }) : defaults.pullMemory),
  };
}

/** Whether a receiver's answer (a --verify read or an apply result) says it keeps tracked files. */
function receiverKeepsTracked(answer: { capabilities?: string[] } | null | undefined): boolean {
  return !!answer?.capabilities?.includes("keeps-tracked");
}

/**
 * Why nothing may be sent to this host, or null. The receiver is what protects
 * the host's files, so a host on an older cast, or one that does not answer,
 * gets no push. 1.1.674 has the protection but not yet the capability that
 * names it, so its version speaks for it; a cast run from source has the
 * capability, whatever version it reports.
 */
export function unsafeReceiver(answer: MirrorStamp | null): string | null {
  if (answer?.capabilities?.includes("keeps-host-work")) return null;
  const version = answer?.cast_version;
  if (version && versionAtLeast(version, SAFE_RECEIVER_VERSION)) return null;
  return `host cast older than ${SAFE_RECEIVER_VERSION} (${version ?? "it did not say its version"}) can delete or overwrite work there, so nothing was sent — cast hosts provision`;
}

/**
 * `keepsTracked` is what the receiver said this time; undefined when nothing
 * answered (a build or transport failure), which keeps the last answer.
 */
async function saveHostStamp(deps: MirrorDeps, key: string, stamp: LocalMirrorStamp, keepsTracked?: boolean): Promise<void> {
  await deps.lock("stamps", async () => {
    const latest = deps.readLocalStamps();
    const keeps = keepsTracked ?? latest[key]?.keeps_tracked;
    deps.writeLocalStamps({ ...latest, [key]: { ...stamp, ...(keeps ? { keeps_tracked: true } : {}) } });
  });
}

/**
 * The last build per host, remembered by its hash and its change ledger.
 * While every path in the ledger still stats the same, a tick answers "is the
 * host in step" from the hash alone; the bundle is built again only when a
 * push needs its bytes. So the minute tick costs a stat pass, not a collect,
 * a transform and a credential scan of every file (2026-09-22: 139s and 32s of
 * CPU per host per minute, freezing the daemon).
 */
interface RememberedBuild { hash: string; ledger: MirrorLedger; files: Map<string, string>; warnings: Set<string>; gone: string[] }
const buildCache = new Map<string, RememberedBuild>();
/**
 * The key carries the host's project set and the mirror config, so each change
 * to either leaves the old entry (a manifest of every file) behind for the
 * daemon's life. Past this many, the least recently built go.
 */
export const BUILD_CACHE_CAP = 32;
function rememberBuild(key: string, entry: RememberedBuild): void {
  buildCache.delete(key);
  buildCache.set(key, entry);
  while (buildCache.size > BUILD_CACHE_CAP) buildCache.delete(buildCache.keys().next().value!);
}
/** For tests: how many builds are remembered. */
export function buildCacheSize(): number {
  return buildCache.size;
}

/** The paths whose content differs between two bundle manifests, for the log. */
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [p, sha] of after) if (before.get(p) !== sha) changed.push(p);
  for (const p of before.keys()) if (!after.has(p)) changed.push(p);
  return changed;
}

/** For tests: forget every remembered build. */
export function resetBuildCache(): void {
  buildCache.clear();
}

export async function mirrorHomeToHost(host: RemoteHost, opts: MirrorHomeOptions = {}): Promise<MirrorHomeOutcome> {
  const deps = resolveDeps(opts.deps, opts.signal);
  return deps.lock(hostKey(host), async () => {
    const first = await mirrorUnderLock(host, opts, deps);
    // A cloud worktree removed on the host (a killed session's cleanup) is
    // retired by the push that found it gone; the push again, now, applies
    // without it, so the placement that found it does not fail on it.
    if (!first.retiredTargets) return first;
    const { retiredTargets: _, ...second } = await mirrorUnderLock(host, opts, deps);
    return second;
  });
}

async function mirrorUnderLock(host: RemoteHost, opts: MirrorHomeOptions, deps: MirrorDeps): Promise<MirrorHomeOutcome & { retiredTargets?: boolean }> {
  {
    const config = opts.config === undefined ? deps.readConfig() : opts.config;
    if (!isCloudMirrorEnabled(config)) return { pushed: false, reason: "config mirror disabled", changed: 0 };
    if (!config?.user_id) return { pushed: false, reason: NOT_LOGGED_IN_REASON, changed: 0 };
    opts.signal?.throwIfAborted();
    const key = hostKey(host);
    const say = opts.onProgress ?? deps.log;
    const projects = deps.readProjects(host);
    // Inside a repo, carry only agent context when the host's receiver
    // releases tracked files instead of deleting them; an older receiver gets
    // the wider bundle. The last answer picks the bundle the fast tick hashes;
    // the --verify read below decides what is sent.
    const buildOpts: BuildHomeMirrorOptions & { hostHome: string } = { config, hostHome: remoteHome(host), takeOver: opts.takeOver, localGitRoot: opts.localGitRoot, projects, sources: opts.sources, narrowProjects: !!deps.readLocalStamps()[key]?.keeps_tracked };
    const cacheKeyFor = () => JSON.stringify([key, buildOpts.hostHome, opts.takeOver ?? false, opts.localGitRoot ?? "", projects, config.cloud_mirror_include ?? "", config.cloud_mirror_exclude ?? "", buildOpts.narrowProjects]);
    let cacheKey = cacheKeyFor();
    const build = async (): Promise<BuiltBundle> => {
      let built: BuiltBundle;
      try {
        opts.onProgress?.("collecting agent configuration and referenced files…");
        built = await deps.build(buildOpts);
      } catch (err) {
        buildCache.delete(cacheKey);
        const at = deps.now().toISOString();
        await saveHostStamp(deps, key, { hash: "", at, last_failure: { reason: err instanceof Error ? err.message : String(err), at, hash: "" } });
        throw err;
      }
      const { summary, ledger } = built as Partial<HomeMirror>;
      const previous = buildCache.get(cacheKey);
      const files = new Map(built.header.files.map((f) => [f.path, f.sha256]));
      if (previous && previous.hash !== built.hash) {
        const changed = changedPaths(previous.files, files);
        deps.log(`bundle for ${key} changed (${changed.length} file(s)): ${changed.slice(0, 6).join(", ")}${changed.length > 6 ? ", …" : ""}`);
      }
      const warnings = summary?.warnings ?? [];
      const gone = summary?.goneProjects ?? [];
      noteGone(say, key, gone);
      if (ledger) rememberBuild(cacheKey, { hash: built.hash, ledger, files, warnings: new Set(warnings), gone }); else buildCache.delete(cacheKey);
      // Compatibility warnings are worth a line when they are new. Any edit in a mirrored
      // file (memory notes change all day) rebuilds the bundle, and logging every warning
      // on each rebuild wrote ~10k lines a minute (2026-10-14).
      // A wake shows one line for them (dozens of docs name a macOS path); the dry run keeps each.
      if (opts.onProgress && warnings.length) opts.onProgress(`context compatibility: ${warnings.length} file(s) name macOS-only commands or paths; cast hosts sync --dry-run lists them`);
      else for (const warning of warnings) if (!previous?.warnings.has(warning)) deps.log(`context compatibility: ${warning}`);
      return built;
    };
    let built: BuiltBundle | undefined;
    let hash = "";
    // The hash for the current build options: the remembered build's while its ledger holds, else a fresh build.
    const settle = async () => {
      const cached = opts.force ? undefined : buildCache.get(cacheKey);
      built = undefined;
      if (cached && await (opts.sources?.stillHolds(cached.ledger) ?? ledgerUnchanged(cached.ledger))) { hash = cached.hash; noteGone(say, key, cached.gone); }
      else { built = await build(); hash = built.hash; }
    };
    await settle();
    // The bytes, only when a push needs them. A change the ledger missed
    // surfaces here as a different hash; the push carries the fresh bundle
    // and the stamps record it.
    const bundle = async (): Promise<BuiltBundle> => {
      if (!built) { built = await build(); hash = built.hash; }
      return built;
    };
    const mine = deps.readLocalStamps()[key];
    const at = deps.now().toISOString();
    if (opts.onlyIfChanged && !opts.force) {
      if (mine?.hash === hash && !mine.last_failure) return { pushed: false, hash, skipped: "in step", changed: 0 };
      if (mine?.last_failure?.hash === hash) {
        if (deps.now().getTime() - Date.parse(mine.last_failure.at) < failureRetryDelayMs(mine.last_failure.reason)) return { pushed: false, reason: mine.last_failure.reason, skipped: "refused earlier", changed: 0 };
      }
    }
    try {
      const remote = await deps.readStamp(host);
      const unsafe = unsafeReceiver(remote);
      if (unsafe) {
        await saveHostStamp(deps, key, { hash: "", at, last_failure: { reason: unsafe, at, hash } }, receiverKeepsTracked(remote));
        return { pushed: false, reason: unsafe, changed: 0 };
      }
      // The receiver installed now decides the bundle, not one an earlier
      // push talked to: a host back on an older cast keeps the stamp a newer
      // receiver wrote, and a narrow bundle would have it delete the tracked
      // files that stamp still owns.
      const keepsTracked = receiverKeepsTracked(remote);
      if (keepsTracked !== buildOpts.narrowProjects) {
        buildOpts.narrowProjects = keepsTracked;
        cacheKey = cacheKeyFor();
        await settle();
      }
      // Memories the host's sessions wrote come home first, so this push carries them back instead of reporting a conflict.
      try {
        const pulled = await deps.pullMemory(host, projects, remote);
        if (pulled.written > 0 || pulled.reconciled.length) {
          buildOpts.reconciled = pulled.reconciled;
          // The pull just wrote laptop files this tick's shared collection read earlier; a bundle from those bytes would put the old memory back over the host's.
          opts.sources?.invalidate();
          buildCache.delete(cacheKey); built = await build(); hash = built.hash;
        }
      } catch (err) {
        deps.log(`memory from ${key} not read: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      }
      if (!opts.force && remote?.complete === true && remote.hash === hash) {
        await saveHostStamp(deps, key, { hash, at }, keepsTracked);
        return { pushed: false, hash, skipped: "in step", changed: 0 };
      }
      opts.signal?.throwIfAborted();
      const wire = await bundle();
      opts.onProgress?.(`syncing ${wire.header.files.length} configuration files (${(wire.bytes.length / 1024 / 1024).toFixed(1)} MiB)…`);
      let r = await deps.push(host, wire.bytes);
      if (r.result?.restored?.length) say(`${r.result.restored.length} tracked file(s) no longer sent went back to their committed version on ${key}: ${r.result.restored.slice(0, 3).join(", ")}${r.result.restored.length > 3 ? ", …" : ""}`);
      for (const k of r.result?.kept?.slice(0, 3) ?? []) say(`${key} kept ${k.path}, no longer sent (${r.result!.kept!.length} such): ${k.error}`);
      if (r.result?.linked?.length) say(`${key} did not get ${r.result.linked.length} file(s) that are links there to a file with other text: ${r.result.linked.slice(0, 3).map((l) => `${l.path} (link to ${l.to})`).join(", ")}${r.result.linked.length > 3 ? ", …" : ""}. Give both the same text here, or make them separate files there`);
      if (r.result?.left?.length) say(`${key} has uncommitted work in ${r.result.left.length} file(s) this machine also sends, and keeps its own: ${r.result.left.slice(0, 3).join(", ")}${r.result.left.length > 3 ? ", …" : ""}. To take this machine's version, commit or discard the change there`);
      const keeps = r.result ? receiverKeepsTracked(r.result) : keepsTracked;
      let retiredTargets = false;
      if (r.result?.retired_projects?.length) {
        await deps.retireProjects(host, r.result.retired_projects.map((root) => path.posix.join(remoteHome(host), root)));
        retiredTargets = r.result.errors.every((e) => r.result!.retired_projects!.includes(e.path));
      }
      if (r.pushed && (!isApplyResult(r.result) || r.result.hash !== hash || r.hash !== hash || r.result.refused || r.result.errors.length || r.result.host_edited.length)) {
        r = { ...r, pushed: false, reason: isApplyResult(r.result) ? applyFailure(r.result) || "receiver returned a different bundle hash" : "receiver returned an incomplete apply result" };
      }
      if (r.pushed) {
        await saveHostStamp(deps, key, { hash, at }, keeps);
        return { ...r, changed: (r.result?.applied.length ?? 0) + (r.result?.pruned.length ?? 0) };
      }
      await saveHostStamp(deps, key, { hash: "", at, last_failure: { reason: r.reason ?? "refused", at, hash } }, keeps);
      return { ...r, changed: 0, ...(retiredTargets ? { retiredTargets } : {}) };
    } catch (err) {
      await saveHostStamp(deps, key, { hash: "", at, last_failure: { reason: err instanceof Error ? err.message : String(err), at, hash } });
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// The daemon tick
// ---------------------------------------------------------------------------

export interface MirrorDeps {
  listHosts: () => Promise<RemoteHost[]>;
  readStamp: (host: RemoteHost) => Promise<MirrorStamp | null>;
  push: (host: RemoteHost, bundle: Buffer) => Promise<MirrorPushOutcome>;
  build: (opts: Omit<BuildHomeMirrorOptions, "hostHome"> & { hostHome: string }) => Promise<BuiltBundle>;
  readLocalStamps: () => LocalMirrorStamps;
  writeLocalStamps: (s: LocalMirrorStamps) => void;
  readConfig: () => Config | null;
  log: (m: string) => void;
  now: () => Date;
  /** Failure reasons already logged, per host — one line per distinct reason. */
  loggedFailures: Set<string>;
  lock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  readProjects: (host: RemoteHost) => ProjectRegistration[];
  retireProjects: (host: RemoteHost, roots: string[]) => Promise<void>;
  /** Bring the host's new and edited agent memories home before a push (memoryBack.ts). */
  pullMemory: (host: RemoteHost, projects: ProjectRegistration[], stamp: MirrorStamp | null) => Promise<PulledMemory>;
}

export interface MirrorTickOptions {
  reason: string;
  /** Fast tick: no ssh unless the local hash differs from what a host last got. */
  onlyIfChanged?: boolean;
  /** Periodic tick: verify destination contents and push on mismatch. */
  verifyRemote?: boolean;
  signal?: AbortSignal;
}

const moduleLoggedFailures = new Set<string>();

export function defaultDeps(signal?: AbortSignal): MirrorDeps {
  return {
    listHosts: async () => [],
    readStamp: (host) => readRemoteMirrorStamp(host, MIRROR_STAMP_TIMEOUT_MS, signal),
    pullMemory: (host, projects, stamp) => pullHostMemory({ laptopHome: process.env.HOME || os.homedir(), hostHome: remoteHome(host), projects, stamp, read: sshMemoryReader(host) }),
    push: (host, bundle) => pushMirrorToHostAsync(host, bundle, { signal }),
    build: buildHomeMirror,
    readLocalStamps: () => readLocalStamps(),
    writeLocalStamps: (s) => writeLocalStamps(s),
    readConfig: readLocalConfig,
    log: () => {},
    now: () => new Date(),
    loggedFailures: moduleLoggedFailures,
    // The holder is another push to the same host (the background runner, a
    // placement): wait out a whole placement rather than fail one that needed
    // exactly the work the holder is doing. A loaded laptop runs a holder's
    // walk and push past any shorter guess (two launches, 2026-10-04).
    lock: (key, fn) => withMirrorLock(path.join(defaultConfigDir(), "mirror-locks", sha256(key)), fn, signal, CLOUD_START_RUN_MS),
    readProjects: (host) => readProjectRegistrations(host),
    retireProjects: async (host, roots) => { for (const root of roots) await unregisterProjectContext(host, root); },
  };
}

export interface MirrorTickReport {
  pushed: string[];
  skipped: string[];
  failed: string[];
}

/** One pass over the caller's reachable hosts; failed fast ticks use bounded backoff. */
export async function runMirrorTick(opts: MirrorTickOptions, partial: Partial<MirrorDeps> = {}): Promise<MirrorTickReport> {
  const deps = resolveDeps(partial, opts.signal);
  const report: MirrorTickReport = { pushed: [], skipped: [], failed: [] };
  const config = deps.readConfig();
  if (!isCloudMirrorEnabled(config)) return report;
  const sources = new MirrorSourceCache();
  for (const host of await deps.listHosts()) {
    opts.signal?.throwIfAborted();
    const key = hostKey(host);
    try {
      const r = await mirrorHomeToHost(host, { config, deps, sources, signal: opts.signal, onlyIfChanged: opts.onlyIfChanged && !opts.verifyRemote });
      if (r.pushed) {
        report.pushed.push(key);
        deps.log(`mirrored ${r.changed} changed config file(s) to ${key} (${opts.reason}, ${(r.hash ?? "").slice(0, 8)})`);
        for (const failure of deps.loggedFailures) if (failure.startsWith(`${key}|`)) deps.loggedFailures.delete(failure);
      } else if (r.skipped === "in step" || r.skipped === "refused earlier" || r.reason === NOT_LOGGED_IN_REASON) {
        report.skipped.push(key);
        if (r.reason) logFailureOnce(deps, key, r.reason, opts.reason);
      } else {
        report.failed.push(key);
        logFailureOnce(deps, key, r.reason ?? "incomplete mirror", opts.reason);
      }
    } catch (err) {
      report.failed.push(key);
      logFailureOnce(deps, key, err instanceof Error ? err.message : String(err), opts.reason);
    }
  }
  return report;
}

function logFailureOnce(deps: MirrorDeps, key: string, reason: string, tick: string): void {
  const stampKey = `${key}|${reason}`;
  if (deps.loggedFailures.has(stampKey)) return;
  deps.loggedFailures.add(stampKey);
  const hint = reason === "unprovisioned" ? " — cast hosts provision <id>"
    : reason === "other_device" ? " — another laptop owns this host's config; cast hosts sync --take-over to take it"
    : reason === "other_user" ? " — the host belongs to another codecast user"
    : reason === "other_home" ? " — the bundle was built for a different home directory than the host's"
    : "";
  deps.log(`mirror to ${key} skipped (${tick}): ${reason}${hint}`);
}

/** For `cast hosts sync --bundle-out`: the bundle on disk, 0600. */
export function writeBundleFile(file: string, bundle: Buffer): void {
  fs.writeFileSync(file, bundle, { mode: 0o600 });
}
