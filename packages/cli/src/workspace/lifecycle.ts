/**
 * Workspace lifecycle: acquire, release, heal, validate, list.
 *
 * Glues together resolver + ports + copy + setup + hooks + contract + state.
 *
 * acquire(repoRoot, name):
 *   1. Resolve manifest (detection + file overrides)
 *   2. Check existing state; if "ready" and contract passes, return as-is
 *   3. Allocate ports (find an unused index)
 *   4. Build env (manifest [env] + PORT_<NAME> + CODECAST_*)
 *   5. Persist initial state = "creating"
 *   6. Run before-create hook
 *   7. Create git worktree + branch
 *   8. Copy gitignored files; symlink setup.share directories
 *   9. Run setup (install → generate → migrate)
 *      Steps 7 to 9 hold one place in the machine's materialize slot (materializeSlot.ts).
 *  10. Run after-create hook
 *  11. Validate contract; persist state = "ready" | "broken"
 *  12. Return Workspace
 */

import { execFileAsync } from "../proc.js";
import { execFileSyncToFile, execFileToFile, halfMadeWorktree, ownCheckout } from "../worktreeLegacy.js";
import { makeWorktreesDir } from "./worktreesDir.js";
import { materializing } from "./materializeSlot.js";
import { DiskFullError, worktreeDiskRefusal } from "../diskFull.js";
import { WIP_SNAPSHOT_SUBJECT } from "../wipSnapshot.js";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isPidAlive,
  launchChrome,
  stopChrome,
} from "./chrome.js";
import { copyFiles } from "./copy.js";
import {
  WORKSPACES_STATE_DIR,
  listStates,
  readState,
  setState,
  stateToWorkspace,
  validateContract,
  writeState,
  type PersistedWorkspaceState,
} from "./contract.js";
import { buildHookEnv, runHook } from "./hooks.js";
import { PortAllocationError, allocatePorts, computePorts, isPortFree, portsToEnv } from "./ports.js";
import { judgeStaleReservations, noteReclaimed, partitionReservations, readReservations, withPortReservations, withWorkspaceOperation, type PortReservation, type StaleJudgments } from "./portReservations.js";
import { portExhaustion, withoutPorts } from "./portRelease.js";
import { MANIFEST_REL_PATH, resolveManifest } from "./resolver.js";
import { repairCopyList } from "./repairCopyList.js";
import { linkSharedDirectories, unlinkSharedDirectories } from "./share.js";
import { ROOT_WORKSPACE_NAME, currentBranchOf, isRootState, refreshRootBranch } from "./rootRecord.js";
import { runSetup } from "./setup.js";
import { describeStarters, healStarters, startersAtHand, treeStarters, withStartersAtHand } from "./starter.js";
import { moveToTrash, sweepTrashDetached, trashWhile, worktreeRoots, WORKTREES_DIR, type TrashHooks } from "./trash.js";
import { heldReason, refuseHeld } from "./treePolicy.js";
import { freePort, ownPortBlock } from "../portBlock.js";
import { withWorktreeAdd } from "./worktreeAdd.js";
import { madeTree, type MadeTree } from "./madeTree.js";
import { branchExists, branchTip, clearLeftover, dropRecord, dropSeed, firstStderrLine, gitArgv, gitFailure, leftoverOf, pruneWorktrees, removeMade, resolveCommit } from "./acquireLeftovers.js";
import type {
  AcquireOptions,
  ChromeBinding,
  ContractResult,
  Workspace,
  WorkspaceManifest,
} from "./types.js";

export { ROOT_WORKSPACE_NAME };

/** Default branch prefix for codecast-created branches. */
const BRANCH_PREFIX = "codecast/";

export interface AcquireResult {
  workspace: Workspace;
  /** True if the workspace was created fresh; false if attached to existing. */
  created: boolean;
  /** Set when this very call had git make the worktree; `created` is also true for a checkout without a record that it took over. */
  made?: MadeTree;
  notices?: string[];
}

/**
 * Acquire (create or attach to) a workspace by name.
 *
 * Fast path (if a warm pool slot is available and skipPool is not set):
 *   1. Try to claim a ready slot from .codecast/workspaces/_pool/
 *   2. On success, the worktree is renamed to `name` and returned in ~ms
 *   3. On miss, fall through to the standard fresh-acquire path below
 */
export async function acquireWorkspace(
  repoRoot: string,
  name: string,
  opts: AcquireOptions = {},
): Promise<AcquireResult> {
  return withWorkspaceOperation(repoRoot, name, () => acquireWorkspaceUnlocked(repoRoot, name, opts));
}

async function acquireWorkspaceUnlocked(repoRoot: string, name: string, opts: AcquireOptions): Promise<AcquireResult> {
  if (name === ROOT_WORKSPACE_NAME) {
    throw new Error(`'${ROOT_WORKSPACE_NAME}' is reserved for the main checkout — use cast ws root`);
  }
  sweepTrashDetached(await worktreeRoots(repoRoot));
  const previous = readState(repoRoot, name);
  const savedInputRoot = previous?.env.CODECAST_WORKSPACE_INPUT_ROOT;
  const inputRoot = savedInputRoot ?? (opts.inputRoot ? fs.realpathSync(opts.inputRoot) : undefined);
  // A saved record's list predates whatever starter table a manifest at hand has now: those paths come out of it too.
  const base = savedInputRoot ? previous!.manifest : resolveManifest(repoRoot, inputRoot);
  const manifest = withStartersAtHand(base, startersAtHand([inputRoot, repoRoot], [base, previous?.manifest]));
  const cloudWorkspace = process.env.CODECAST_CLOUD_WORKSPACE === "1" || previous?.env.CODECAST_CLOUD_WORKSPACE === "1";
  if (cloudWorkspace) manifest.backend = "local";
  const noPorts = opts.noPorts ?? previous?.noPorts === true;
  if (noPorts) manifest.ports = {};

  // Dispatch to non-local backend if the manifest selected one.
  if (manifest.backend && manifest.backend !== "local") {
    const { defaultRegistry } = await import("./backends/registry.js");
    if (!defaultRegistry.has(manifest.backend)) {
      throw new Error(
        `backend '${manifest.backend}' is not registered. Available: [${defaultRegistry.list().join(", ")}]`,
      );
    }
    const backend = defaultRegistry.get(manifest.backend);
    const ws = await backend.acquire(repoRoot, name, opts);
    return { workspace: ws, created: true };
  }

  const branch = opts.branch ?? previous?.branch ?? `${BRANCH_PREFIX}${name}`;
  if (opts.startPoint && !opts.branch) throw new Error("a start point needs an explicit branch name");
  if (opts.altBranch && !opts.startPoint) throw new Error("altBranch only applies with a start point");
  // A start point never reuses a name: the contract is a NEW branch and
  // directory, so an existing record (ready, broken or mid-creation) is an
  // error rather than a silent return of the old worktree.
  if (opts.startPoint) {
    const leftover = readState(repoRoot, name);
    // A retry of the same request takes over what a failed or killed one left: this name's operation lock is ours, so
    // whatever made that record is gone. Any other record keeps the name taken.
    if (leftover && !leftoverOf(leftover, opts.startPoint, [branch, opts.altBranch])) throw new Error(`workspace ${name} already exists; a start point needs a fresh name`);
    if (leftover) await clearLeftover(repoRoot, leftover);
  }
  // A seeded worktree: the state records where it started and the commit the
  // branch is reset to right after creation (seedBase), so the GC can tell
  // "still the laptop's tree" from host-made work and heal can rebuild it.
  const seed = opts.startPoint ? seedFieldsFor(repoRoot, opts.startPoint) : undefined;
  const purpose = opts.purpose ?? previous?.purpose;
  const seedFields = {
    ...(seed ? { startPoint: seed.startPoint, seedBase: seed.seedBase } : { ...(previous?.startPoint ? { startPoint: previous.startPoint } : {}), ...(previous?.seedBase ? { seedBase: previous.seedBase } : {}) }),
    ...(purpose ? { purpose } : {}),
  };

  // Only picking ports happens under the machine's reservation lock, which every worktree on this machine waits on:
  // a contract check, a pool claim (`git worktree move`), stopping a browser and judging which records are stale (git in
  // every repository) all run before it. Held across them on a busy host, the lock timed change runs out (ct-111636).
  const existingBefore = readState(repoRoot, name);
  // One without ports asked for them is rebuilt below, taking them.
  if (existingBefore && existingBefore.state === "ready" && (noPorts || !existingBefore.noPorts)) {
    const ws = stateToWorkspace(existingBefore);
    const contract = await validateContract(ws);
    if (contract.ok) {
      ws.contract = contract;
      // Attaching writes a starter that is missing and leaves a link a hook made in this ready tree, naming it.
      const said = describeStarters(treeStarters(manifest, repoRoot, existingBefore.path, name, "leave"), { fresh: false });
      // Asked for no ports, a ready workspace that holds some gives them up as it stands: nothing in it is rebuilt.
      if (noPorts && !existingBefore.noPorts) {
        const kept = withoutPorts(existingBefore);
        await withPortReservations(repoRoot, async () => writeState(repoRoot, { ...kept, contract }));
        const shown = stateToWorkspace(kept);
        shown.contract = contract;
        return { workspace: shown, created: false, ...(said ? { notices: [said] } : {}) };
      }
      return { workspace: ws, created: false, ...(said ? { notices: [said] } : {}) };
    }
  }

  // The half-made folder a retry takes over below would be moved away and its entry pruned, and so would the entry of
  // every other worktree whose folder is missing: refused where the never-touch list covers something here, before the
  // record or anything else changes.
  const halfMade = path.join(repoRoot, WORKTREES_DIR, name);
  if (existingBefore && existingBefore.state !== "ready" && !opts.startPoint && fs.existsSync(halfMade) && !ownCheckout(halfMade)) {
    const held = heldReason(repoRoot);
    if (held) throw new Error(`${halfMade} is half made (git does not see it as a checkout of its own) and stays: ${held}. Take another name`);
  }

  // Anything past here makes a tree, and a disk short of room takes none (diskFull.ts diskRoomShort): refused before
  // the pool or git writes anything, unless a run already under way needs it to finish. Attaching to a ready tree
  // above writes nothing, so it goes on.
  const full = opts.despiteDiskHold ? null : worktreeDiskRefusal(repoRoot);
  if (full) throw new DiskFullError(full);

  // A branch already named for this workspace is checked out as it stands (an ended run's, released with its
  // work committed): a pool slot is cut from main and its rename onto that branch fails half done (ct-99146).
  if (!noPorts && !opts.skipPool && !opts.branch && !opts.startPoint && !existingBefore && !inputRoot && !branchExists(repoRoot, branch)) {
    // Why record BEFORE claiming: the demand file is what sizes the pool and
    // what the daemon's maintainer watches, so writing it here is what
    // re-arms the slot this create is about to consume — and only when the
    // creates around it look like a burst (ct-49540).
    const { recordWorkspaceCreate } = await import("./pool/demand.js");
    await recordWorkspaceCreate(repoRoot).catch(() => {});
    const { claimFromPool } = await import("./pool/manager.js");
    const claimed = await claimFromPool(repoRoot, name);
    if (claimed) return { workspace: claimed.workspace, created: true, ...(claimed.notices ? { notices: claimed.notices } : {}) };
  }

  // A rebuild starts without a browser: one the old record still ran would
  // be orphaned by the record written below, holding its port and profile.
  const orphan = liveChrome(existingBefore?.chrome);
  if (orphan) await stopChrome(orphan.pid, { timeoutMs: 3000 }).catch(() => {});

  const root = fs.realpathSync(repoRoot);
  const prepare = async () => {
    const judged = judgeBeforeReserving(root, manifest);
    return withPortReservations(repoRoot, async (reservations) => {
      const existing = readState(repoRoot, name);
      const { portAlloc, notices } = await allocateWorkspacePorts(
        name, manifest, reservations, root, opts.resourceIndex ?? existing?.resourceIndex ?? 0, opts.noPortProbe, judged,
      );
      const initialEnv = buildWorkspaceEnv(manifest, portAlloc.ports);
      if (inputRoot) initialEnv.CODECAST_WORKSPACE_INPUT_ROOT = inputRoot;
      if (cloudWorkspace) {
        Object.assign(initialEnv, {
          CODECAST_CLOUD_WORKSPACE: "1",
          BUN_INSTALL_GLOBAL_STORE: "0",
          BUN_INSTALL_CACHE_DIR: path.join(repoRoot, ".codecast", "workspaces", name, "bun-cache"),
        });
      }
      writeState(repoRoot, {
        name,
        path: path.join(repoRoot, WORKTREES_DIR, name),
        branch,
        resourceIndex: portAlloc.resourceIndex,
        state: "creating",
        manifest,
        ports: portAlloc.ports,
        env: initialEnv,
        updatedAt: new Date().toISOString(),
        ...seedFields,
        ...(noPorts ? { noPorts: true } : {}),
      });
      return { existing, portAlloc, initialEnv, notices };
    });
  };
  // Every slot taken: the trees ended runs kept give theirs up, read outside the reservation lock (it reads the
  // server and every process's directory), and the allocation runs once more.
  const prepared = await prepare().catch(async (err) => {
    if (!(err instanceof PortAllocationError)) throw err;
    const freed = await portExhaustion.sweep(repoRoot).catch(() => []);
    if (!freed.length) throw err;
    const again = await prepare();
    again.notices.push(`every port slot was taken: freed those of ${freed.length} tree(s) ended runs kept (${freed.join(", ")})`);
    return again;
  });
  const { existing, portAlloc, initialEnv, notices } = prepared;

  const worktreePath = path.join(repoRoot, WORKTREES_DIR, name);
  // A folder an earlier, killed attempt at this record left half made (no .git link) is its own leftover: taken over,
  // not refused, so the retry goes on (ct-111636). A record that was ready never left one.
  if (existing && existing.state !== "ready" && !opts.startPoint && fs.existsSync(worktreePath) && !ownCheckout(worktreePath)) {
    moveToTrash(worktreePath);
    await execFileAsync("git", ["worktree", "prune"], { cwd: repoRoot }).catch(() => {});
  }
  // What this attempt makes, so a failure removes exactly that and nothing that was there before it.
  const freshWorktree = !fs.existsSync(worktreePath);
  const branchesBefore = new Set([branch, opts.altBranch].filter((b): b is string => !!b && branchExists(repoRoot, b)));

  try {
    // Hook context shared across before/after-create.
    const ctxBase = {
      worktreePath,
      worktreeName: name,
      branch,
      resourceIndex: portAlloc.resourceIndex,
      ports: portAlloc.ports,
      extraEnv: initialEnv,
      hooksRoot: repoRoot,
    };

    if (!opts.skipHooks) {
      await runHook("before-create", ctxBase, opts.onStep);
    }

    // Create git worktree (or attach to existing branch if already present;
    // never with a start point, where a collision falls back to altBranch).
    const created = await materializing(`worktree ${name}`, async () => {
      opts.onStep?.(`adding the git worktree on ${branch}`);
      const made = await createGitWorktree(repoRoot, name, branch, opts.startPoint, opts.altBranch);
      ctxBase.branch = made.branch;
      if (made.branch !== branch) {
        // The alternate name won: record it NOW, so a failure in copy or setup
        // leaves a record naming this worktree's own branch (release and heal
        // act on the branch git created, never on the primary's owner).
        writeState(repoRoot, { ...readState(repoRoot, name)!, branch: made.branch, updatedAt: new Date().toISOString() });
      }
      if (seed?.snapshot) {
        // A snapshot start point: turn it back into uncommitted work at once,
        // so the branch never points at the snapshot commit (which carries the
        // laptop's uncommitted files) even when setup fails a moment later.
        gitArgv(made.path, ["reset", "-q", "--mixed", seed.seedBase]);
      }

      // Copy gitignored files from main worktree.
      if (!opts.skipCopy) copyWorkspaceFiles(manifest, repoRoot, made.path, inputRoot, freshWorktree);
      // The starters, whatever --skip-setup says. A link a checkout hook made is replaced unless the tree was ready once.
      const starterLine = opts.skipCopy ? null : describeStarters(treeStarters(manifest, repoRoot, made.path, name, existing && existing.state !== "creating" ? "leave" : false), { fresh: !existing || existing.state === "creating" });
      if (starterLine) notices.push(starterLine);

      // Borrow the shared dependency directories (ct-49541): the ones the
      // project asks for, and detected ones its setup leaves alone.
      linkSharedDirectories(inputRoot ?? repoRoot, made.path, manifest.setup.share);

      // Run setup commands.
      if (!opts.skipSetup) await runSetup(manifest, made.path, { env: buildHookEnv(ctxBase, "after-create"), stream: null, onStep: opts.onStep });
      return made;
    });

    // No Chrome here: a workspace's browser starts only when something asks
    // for it (`cast ws browser`, startWorkspaceBrowser). Six parked change
    // runs each held one at ~460% CPU on Nov 21 (ct-98941).
    if (!opts.skipHooks) {
      await runHook("after-create", ctxBase, opts.onStep);
    }
    // Without the record the cleanup compares with the main checkout, so a start does not fail over it.
    if (seed && freshWorktree) await import("./agentFiles.js").then((m) => m.recordAgentFiles(repoRoot, name, created.path)).catch(() => {});

    // Validate contract and persist final state.
    const ws: Workspace = {
      name,
      path: created.path,
      branch: created.branch,
      resourceIndex: portAlloc.resourceIndex,
      manifest,
      ports: portAlloc.ports,
      env: initialEnv,
      state: "ready",
      ...seedFields,
      ...(noPorts ? { noPorts: true } : {}),
    };
    const contract = await validateContract(ws);
    ws.contract = contract;
    ws.state = contract.ok ? "ready" : "broken";
    writeState(repoRoot, workspaceToState(ws));
    return { workspace: ws, created: !existing, notices, ...(created.made ? { made: madeTree(created.path) } : {}) };
  } catch (err) {
    // A failed setup removes the worktree and branch it made, so a retry starts clean instead of tripping over them
    // (ct-111636: each failed change run left both behind and blocked the next). What was there before stays.
    const kept = await removeMade(repoRoot, {
      worktree: freshWorktree ? worktreePath : undefined,
      branches: [branch, opts.altBranch].filter((b): b is string => !!b && !branchesBefore.has(b)),
    });
    // A record this attempt made goes with them, and its ports with it; one it found is kept, broken, for heal, and so
    // is one whose tree stays on a held machine.
    if (!existing && !(kept && freshWorktree && fs.existsSync(worktreePath))) await dropRecord(repoRoot, name);
    else setState(repoRoot, name, "broken");
    throw err;
  }
}

export interface RootCheckoutOptions {
  /** A workspace input snapshot (`stageCloudInputs`): the manifest and the secret files to copy INTO the root, overwriting its gitignored copies. */
  inputRoot?: string;
  skipSetup?: boolean;
}

/**
 * Prepare the MAIN checkout as a workspace under the reserved name
 * (ROOT_WORKSPACE_NAME): ports reserved beside every worktree's, the
 * manifest's secret files copied in from the input snapshot (overwriting the
 * root's gitignored copies; the tracked manifest itself is never written
 * into the root), setup run, contract validated. Idempotent: a rerun keeps
 * the resource index and reports `created: false`. `state.branch` is always
 * re-read from the live HEAD — each shared placement checks out a fresh
 * branch, so the record must follow HEAD or `cast ws status` reports the
 * root broken between placements. The backend is forced to "local" and the
 * env carries NO CODECAST_CLOUD_WORKSPACE / BUN_INSTALL_*: the root keeps
 * bun's global store.
 */
export async function acquireRootCheckout(repoRoot: string, opts: RootCheckoutOptions = {}): Promise<AcquireResult> {
  return withWorkspaceOperation(repoRoot, ROOT_WORKSPACE_NAME, () => acquireRootCheckoutUnlocked(repoRoot, opts));
}

async function acquireRootCheckoutUnlocked(repoRoot: string, opts: RootCheckoutOptions): Promise<AcquireResult> {
  const name = ROOT_WORKSPACE_NAME;
  const root = fs.realpathSync(repoRoot);
  const inputRoot = opts.inputRoot ? fs.realpathSync(opts.inputRoot) : undefined;
  const manifest = resolveManifest(repoRoot, inputRoot);
  manifest.backend = "local";
  const branch = currentBranchOf(root);

  const judged = judgeBeforeReserving(root, manifest);
  const { existing, portAlloc, initialEnv, notices } = await withPortReservations(repoRoot, async (reservations) => {
    const existing = readState(repoRoot, name);
    const { portAlloc, notices } = await allocateWorkspacePorts(
      name, manifest, reservations, root, existing?.resourceIndex ?? 0, undefined, judged,
    );
    const initialEnv = buildWorkspaceEnv(manifest, portAlloc.ports);
    if (inputRoot) initialEnv.CODECAST_WORKSPACE_INPUT_ROOT = inputRoot;
    writeState(repoRoot, {
      name,
      path: root,
      branch,
      resourceIndex: portAlloc.resourceIndex,
      state: "creating",
      manifest,
      ports: portAlloc.ports,
      env: initialEnv,
      updatedAt: new Date().toISOString(),
      ...(existing?.chrome ? { chrome: existing.chrome } : {}),
    });
    return { existing, portAlloc, initialEnv, notices };
  });

  try {
    if (inputRoot && inputRoot !== root) copyFiles(manifest, inputRoot, root, { log: () => {}, overwrite: true });
    if (!opts.skipSetup) {
      // The setup log goes under the state dir, not `<root>/.codecast/logs`:
      // the root is a real checkout and an untracked log would dirty it.
      await materializing(`the setup of ${root}`, () => runSetup(manifest, root, { env: initialEnv, stream: null, logDir: path.join(root, WORKSPACES_STATE_DIR, name, "logs") }));
    }
    // A browser someone started keeps running across a refresh; none starts here.
    const chrome = liveChrome(existing?.chrome);
    if (chrome) initialEnv.CDP_PORT = String(chrome.cdpPort);
    const ws: Workspace = {
      name,
      path: root,
      branch,
      resourceIndex: portAlloc.resourceIndex,
      manifest,
      ports: portAlloc.ports,
      env: initialEnv,
      state: "ready",
      ...(chrome ? { chrome } : {}),
    };
    const contract = await validateContract(ws);
    ws.contract = contract;
    ws.state = contract.ok ? "ready" : "broken";
    writeState(repoRoot, workspaceToState(ws));
    return { workspace: ws, created: !existing, notices };
  } catch (err) {
    setState(repoRoot, name, "broken");
    throw err;
  }
}

/** Release (tear down) a workspace: stop its Chrome if one runs, run teardown, remove worktree, drop state. Refused while a worktree inside it holds something. */
export async function releaseWorkspace(repoRoot: string, name: string, hooks?: TrashHooks): Promise<void> {
  return withWorkspaceOperation(repoRoot, name, async () => {
    const state = readState(repoRoot, name);
    if (state && !isRootState(repoRoot, state)) await (await import("./nestedTrees.js")).refuseNested(state.path, repoRoot);
    await releaseWorkspaceUnlocked(repoRoot, name, hooks);
  });
}

/**
 * `cast ws destroy`: a workspace's release, or, when it has no record, the folder at its name under the worktrees root,
 * moved to the trash as a release moves a recorded tree (its branch stays). A folder can outlive its record or never have
 * had one (a hand's own `git worktree add`): a Union line host kept 24, 17 half made, where git reaches this checkout.
 * A name with neither fails, so a destroy never says it removed what it never touched.
 */
export async function destroyWorkspace(repoRoot: string, name: string, opts: import("./destroyGuard.js").DestroyOptions = {}): Promise<"released" | "unrecorded"> {
  return withWorkspaceOperation(repoRoot, name, async (): Promise<"released" | "unrecorded"> => {
    const refusal = opts.despiteRuns ? null : await (await import("./runGuard.js")).runsUsingWorkspace(repoRoot, name);
    if (refusal) throw new Error(refusal);
    const state = readState(repoRoot, name);
    const root = path.join(repoRoot, WORKTREES_DIR);
    const tree = state ? state.path : path.join(root, name);
    if (!state) {
      if (path.dirname(tree) !== root || name.startsWith("_")) throw new Error(`'${name}' is not a workspace name`);
      if (!fs.existsSync(tree)) throw new Error(`no workspace record for '${name}', and no folder at ${tree}`);
    }
    refuseHeld(tree);
    if (path.resolve(tree) !== path.resolve(repoRoot)) await (await import("../launchPaths.js")).requireUnusedLaunchPaths(tree, opts.say);
    // What the tree holds is judged before anything of it stops or moves (destroyGuard.ts); the root record removes no files.
    const hooks = state && (isRootState(repoRoot, state) || !fs.existsSync(tree)) ? undefined : await (await import("./destroyGuard.js")).guardDestroy(repoRoot, name, tree, state?.manifest.setup.share, opts);
    if (state) return releaseWorkspaceUnlocked(repoRoot, name, hooks).then(() => "released" as const);
    await trashWhile(tree, () => pruneWorktrees(repoRoot), hooks);
    sweepTrashDetached(await worktreeRoots(repoRoot));
    return "unrecorded";
  });
}

async function releaseWorkspaceUnlocked(repoRoot: string, name: string, hooks?: TrashHooks): Promise<void> {
  const before = readState(repoRoot, name);
  if (before && !isRootState(repoRoot, before)) {
    refuseHeld(before.path);
    await (await import("../launchPaths.js")).requireUnusedLaunchPaths(before.path);
  }
  const state = setState(repoRoot, name, "destroying");
  if (!state) return; // nothing to release

  // Stop Chrome first so it releases its CDP port + user-data-dir handles.
  if (state.chrome?.pid && isPidAlive(state.chrome.pid)) {
    await stopChrome(state.chrome.pid, { timeoutMs: 3000 });
  }

  // Best-effort teardown commands: a failure never blocks the destroy.
  if (state.manifest.teardown.run.length > 0) {
    try {
      const env = buildWorkspaceEnv(state.manifest, state.ports);
      await runSetup(
        // Reuse runSetup pipeline by mapping teardown into a 1-phase install.
        {
          ...state.manifest,
          setup: {
            ...state.manifest.setup,
            install: state.manifest.teardown.run,
            generate: [],
            migrate: [],
            copy: [],
          },
        },
        state.path,
        { stream: null, env, skipPhases: ["generate", "migrate"] },
      );
    } catch {
      // Teardown errors are logged but don't block destruction.
    }
  }

  // Why first: a shared directory is a symlink git reports as untracked, so
  // removing the worktree while it is there needs --force and a rename into
  // the trash would carry the link along (ct-49541).
  unlinkSharedDirectories(state.path, state.manifest.setup.share);

  if (isRootState(repoRoot, state)) {
    await dropRecord(repoRoot, name);
  } else {
    // The record goes last, so a retry of a destroy that failed or was killed finishes the whole release. The prune runs
    // outside dropRecord's lock, which every repository on the machine waits on.
    const finish = async () => {
      await pruneWorktrees(repoRoot);
      dropSeed(repoRoot, state);
      await dropRecord(repoRoot, name);
    };
    await (fs.existsSync(state.path) ? trashWhile(state.path, finish, hooks) : finish());
  }
  sweepTrashDetached(await worktreeRoots(repoRoot));
}

export interface HealOptions {
  /** Where a line the person should see goes (a manifest that cannot be read); stderr by default. */
  onNotice?: (line: string) => void;
}

/** Idempotent re-run of setup to recover a broken workspace. */
export async function healWorkspace(repoRoot: string, name: string, opts: HealOptions = {}): Promise<Workspace> {
  return withWorkspaceOperation(repoRoot, name, () => healWorkspaceUnlocked(repoRoot, name, opts));
}

async function healWorkspaceUnlocked(repoRoot: string, name: string, opts: HealOptions): Promise<Workspace> {
  let state = readState(repoRoot, name);
  if (!state) {
    throw new Error(`workspace '${name}' not found; nothing to heal`);
  }
  state = refreshRootBranch(repoRoot, state, { persist: true });
  // Setup commands, ports, env and teardown stay as saved; only the copy list is read again, and the record keeps its
  // own. Worked out before the record changes, so an error nobody expected leaves it as it was.
  const savedInput = state.env.CODECAST_WORKSPACE_INPUT_ROOT;
  const notice = opts.onNotice ?? ((line: string) => console.error(`  ${line}`));
  // The main checkout's record copies only from a saved input; with none there is no list to read.
  let copyNow = name === ROOT_WORKSPACE_NAME && !savedInput ? [] : repairCopyList(repoRoot, savedInput, notice);
  // Also before the record changes: a link at a starter path in a tree that was ready refuses the heal.
  if (name !== ROOT_WORKSPACE_NAME && !healStarters(repoRoot, state, notice)) copyNow = [];
  setState(repoRoot, name, "creating");
  const healing = state;
  const forCopy: WorkspaceManifest = { ...healing.manifest, setup: { ...healing.manifest.setup, copy: copyNow } };
  await materializing(name === ROOT_WORKSPACE_NAME ? `the setup of ${state.path}` : `worktree ${name}`, async () => {
    if (!fs.existsSync(healing.path) && healing.startPoint && healing.seedBase && name !== ROOT_WORKSPACE_NAME) {
      await recreateSeededWorktree(repoRoot, name, healing.branch, healing.startPoint, healing.seedBase);
      treeStarters(healing.manifest, repoRoot, healing.path, name, false, healing.env.CODECAST_WORKSPACE_INPUT_ROOT);
    }
    // Re-copy gitignored files (idempotent) then re-run setup. The root record
    // copies only from a recorded input snapshot (overwriting), never from
    // itself.
    if (name === ROOT_WORKSPACE_NAME) {
      const inputRoot = healing.env.CODECAST_WORKSPACE_INPUT_ROOT;
      if (inputRoot && fs.existsSync(inputRoot)) copyFiles(forCopy, inputRoot, healing.path, { log: () => {}, overwrite: true });
    } else {
      copyWorkspaceFiles(forCopy, repoRoot, healing.path, healing.env.CODECAST_WORKSPACE_INPUT_ROOT);
    }
    await runSetup(healing.manifest, healing.path, { env: healing.env, stream: null });
  });

  // Heal never starts a browser; a dead one's record is dropped.
  const chrome = liveChrome(state.chrome);
  if (!chrome) state = withoutChrome(state);

  const ws: Workspace = stateToWorkspace(state);
  const contract = await validateContract(ws);
  ws.contract = contract;
  ws.state = contract.ok ? "ready" : "broken";
  writeState(repoRoot, workspaceToState(ws));
  return ws;
}

/**
 * One workspace's record as it stands now: the shared-checkout record's
 * branch is read from the live HEAD (never persisted here), every other
 * record is the file as written. Every read path (status, ls, validate)
 * goes through this so none of them prints a branch the root has left.
 */
export function readWorkspaceState(repoRoot: string, name: string): PersistedWorkspaceState | null {
  const state = readState(repoRoot, name);
  return state && refreshRootBranch(repoRoot, state);
}

/** Validate an existing workspace without mutating it. */
export async function validateWorkspace(
  repoRoot: string,
  name: string,
): Promise<ContractResult> {
  const state = readWorkspaceState(repoRoot, name);
  if (!state) throw new Error(`workspace '${name}' not found`);
  return validateContract(stateToWorkspace(state));
}

/** List all tracked workspaces (including broken ones). */
export function listWorkspaces(repoRoot: string): Workspace[] {
  return listStates(repoRoot).map((state) => stateToWorkspace(refreshRootBranch(repoRoot, state)));
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function copyWorkspaceFiles(
  manifest: WorkspaceManifest,
  repoRoot: string,
  worktreePath: string,
  inputRoot?: string,
  freshWorktree = false,
): void {
  copyFiles(manifest, inputRoot ?? repoRoot, worktreePath, { log: () => {} });
  if (!inputRoot) return;
  const source = path.join(inputRoot, MANIFEST_REL_PATH);
  const dest = path.join(worktreePath, MANIFEST_REL_PATH);
  if (fs.existsSync(source) && (freshWorktree || !fs.existsSync(dest))) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest);
  }
}

function workspaceToState(ws: Workspace): PersistedWorkspaceState {
  return {
    name: ws.name,
    path: ws.path,
    branch: ws.branch,
    resourceIndex: ws.resourceIndex,
    state: ws.state,
    manifest: ws.manifest,
    ports: ws.ports,
    env: ws.env,
    updatedAt: new Date().toISOString(),
    contract: ws.contract,
    chrome: ws.chrome,
    ...(ws.noPorts ? { noPorts: true } : {}),
    ...(ws.startPoint ? { startPoint: ws.startPoint } : {}),
    ...(ws.seedBase ? { seedBase: ws.seedBase } : {}),
    ...(ws.purpose ? { purpose: ws.purpose } : {}),
  };
}

/** Which reservations are stale, judged before the reservation lock is taken (judgeStaleReservations); none for a
 *  workspace that takes no port, which reclaims nothing. */
function judgeBeforeReserving(root: string, manifest: WorkspaceManifest): StaleJudgments | undefined {
  if (!Object.keys(manifest.ports).length) return undefined;
  // Unreadable records judge nothing: every reservation then holds its ports, and the lock reports what it cannot read.
  try { return judgeStaleReservations(readReservations(root)); } catch { return undefined; }
}

async function allocateWorkspacePorts(
  name: string,
  manifest: WorkspaceManifest,
  reservations: PortReservation[],
  root: string,
  startIndex: number,
  noProbe?: boolean,
  judged?: StaleJudgments,
) {
  const notices: string[] = [];
  // A workspace that takes no port reclaims none, so it says nothing of the slots others left behind.
  if (Object.keys(manifest.ports).length === 0) return { portAlloc: await allocatePorts(manifest, { startIndex }), notices };
  const { live: holders, stale } = partitionReservations(reservations.filter(
    (reservation) => reservation.repoRoot !== root || reservation.workspace.name !== name,
  ), judged);
  const reclaimed = noteReclaimed(stale);
  if (reclaimed) notices.push(reclaimed);
  const reservedPorts = new Set(holders.flatMap(({ workspace }) => Object.values(workspace.ports)));
  const portAlloc = await allocatePorts(manifest, { startIndex, reservedPorts, noProbe }).catch((error) => {
    if (error instanceof PortAllocationError) error.message = describePortExhaustion(name, manifest, error, holders, root);
    throw error;
  });
  const extended = portAlloc.extendedRange;
  if (extended) notices.push(
    `port pool of ${extended.poolSize} indices exhausted; extended the range to indices ` +
    `${extended.from}-${extended.to} and took index ${portAlloc.resourceIndex} ` +
    `(${Object.entries(portAlloc.ports).map(([n, p]) => `${n}=${p}`).join(" ")})`,
  );
  return { portAlloc, notices };
}

function describePortExhaustion(
  name: string,
  manifest: WorkspaceManifest,
  error: PortAllocationError,
  holders: PortReservation[],
  root: string,
): string {
  const searched = error.searched ?? { from: 0, to: 0 };
  const candidates = new Set<number>();
  for (let i = searched.from; i <= searched.to; i++) {
    for (const port of Object.values(computePorts(manifest, i))) candidates.add(port);
  }
  const named = holders
    .map((holder) => {
      const ports = Object.entries(holder.workspace.ports).filter(([, port]) => candidates.has(port));
      if (ports.length === 0) return null;
      const where = holder.repoRoot === root ? "" : ` [${holder.repoRoot}]`;
      return `${holder.workspace.name} (${ports.map(([n, p]) => `${n}=${p}`).join(" ")})${where}`;
    })
    .filter((line): line is string => line !== null)
    .sort();
  const shown = named.slice(0, 10);
  const rest = named.length - shown.length;
  const heldBy = named.length > 0
    ? `held by: ${shown.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`
    : `no workspace holds them, so another process on this machine is listening on them`;
  return (
    `no free port for workspace '${name}': every port for indices ${searched.from}-${searched.to} is taken. ` +
    `${heldBy}. ` +
    `Free one with \`cast ws destroy <name>\`, or run \`cast ws acquire ${name} --no-ports\` ` +
    `if this workspace needs no dev server.`
  );
}

/** A recorded browser that is still running, else undefined. */
function liveChrome(chrome: ChromeBinding | undefined): ChromeBinding | undefined {
  return chrome && isPidAlive(chrome.pid) ? chrome : undefined;
}

/** The record with no browser: no binding, and no CDP_PORT in its env. */
function withoutChrome(state: PersistedWorkspaceState): PersistedWorkspaceState {
  const { chrome: _gone, ...rest } = state;
  const { CDP_PORT: _port, CODECAST_CDP_PORT: _legacy, ...env } = state.env;
  return { ...rest, env };
}

/**
 * The workspace's own headless Chrome, started now if it is not running.
 *
 * Nothing starts it implicitly: acquire, heal, a pool claim and a root
 * refresh all leave it off, because `cast browser` drives the machine's one
 * managed Chrome (browser/managedBrowser.ts) and never this one. It exists
 * for a project's own tooling that wants a CDP port of its own (Playwright, a
 * hook), which asks for it here (`cast ws browser <name>`) and gets the port
 * as CDP_PORT. It stops when the flow station that started it ends
 * (stopRunBrowser in workflow/runWorktree.ts), on `cast ws browser --stop`,
 * and on release. Six parked change runs each held one at ~460% CPU on a
 * laptop, Nov 21 (ct-98941).
 */
export async function startWorkspaceBrowser(repoRoot: string, name: string): Promise<ChromeBinding> {
  return withWorkspaceOperation(repoRoot, name, async () => {
    const state = readState(repoRoot, name);
    if (!state) throw new Error(`workspace '${name}' not found`);
    const running = liveChrome(state.chrome);
    if (running) return running;
    if (!state.manifest.browser.enabled) {
      throw new Error(`workspace '${name}' has no browser of its own: set \`[browser] enabled = true\` in ${MANIFEST_REL_PATH} if this project's tooling needs one (\`cast browser\` does not; it drives the machine's managed Chrome)`);
    }
    const chrome = await launchWorkspaceChrome(repoRoot, name, state.manifest, state.resourceIndex);
    const base = withoutChrome(state);
    writeState(repoRoot, { ...base, chrome, env: { ...base.env, CDP_PORT: String(chrome.cdpPort) }, updatedAt: new Date().toISOString() });
    return chrome;
  });
}

/** Stop the workspace's Chrome if one runs and drop its record. True when one was running. */
export async function stopWorkspaceBrowser(repoRoot: string, name: string): Promise<boolean> {
  return withWorkspaceOperation(repoRoot, name, async () => {
    const state = readState(repoRoot, name);
    if (!state?.chrome && !state?.env.CDP_PORT && !state?.env.CODECAST_CDP_PORT) return false;
    const running = liveChrome(state.chrome);
    if (running) await stopChrome(running.pid, { timeoutMs: 3000 });
    writeState(repoRoot, { ...withoutChrome(state), updatedAt: new Date().toISOString() });
    return !!running;
  });
}

/** Stop every workspace Chrome in this repo; the names of the ones that were running. */
export async function stopAllWorkspaceBrowsers(repoRoot: string): Promise<string[]> {
  const stopped: string[] = [];
  for (const state of listStates(repoRoot)) {
    if (state.chrome && await stopWorkspaceBrowser(repoRoot, state.name)) stopped.push(state.name);
  }
  return stopped;
}

/**
 * Launch Chrome for a workspace on a free CDP port from
 * manifest.browser.cdpPort.{base,range}, starting at resourceIndex and bumping
 * up if the computed port is occupied. The user-data-dir lives in the
 * workspace's state directory.
 */
async function launchWorkspaceChrome(
  repoRoot: string,
  workspaceName: string,
  manifest: WorkspaceManifest,
  resourceIndex: number,
): Promise<ChromeBinding> {
  const { base, range } = manifest.browser.cdpPort;
  const own = ownPortBlock();
  // Try indices resourceIndex..resourceIndex+9 to find a free CDP port.
  // A shared machine's users keep to their own ports, which no other user can reach.
  let chosenPort = own ? await freePort(own) : -1;
  for (let i = resourceIndex; chosenPort < 0 && i < resourceIndex + 10; i++) {
    const candidate = base + i * range;
    if (await isPortFree(candidate)) {
      chosenPort = candidate;
      break;
    }
  }
  if (chosenPort < 0) {
    throw new Error(
      `Could not find a free CDP port near ${base + resourceIndex * range}; workspace cannot launch Chrome.`,
    );
  }

  const userDataDir = path.join(
    repoRoot,
    ".codecast/workspaces",
    workspaceName,
    "chrome-profile",
  );
  const inst = await launchChrome({
    cdpPort: chosenPort,
    userDataDir,
    headless: manifest.browser.headless,
    readyTimeoutSec: 60,
  });
  return {
    pid: inst.pid,
    cdpPort: inst.cdpPort,
    userDataDir: inst.userDataDir,
    headless: inst.headless,
  };
}

function buildWorkspaceEnv(
  manifest: WorkspaceManifest,
  ports: Record<string, number>,
): Record<string, string> {
  return { ...manifest.env, ...portsToEnv(ports) };
}

/**
 * The seed fields for a start point. A WIP snapshot commit (its subject is
 * the snapshot marker) seeds the worktree at its PARENT with the snapshot's
 * tree as uncommitted work, so the base is the parent; any other commit-ish
 * is the base itself (the branch is simply created there).
 */
function seedFieldsFor(repoRoot: string, startPoint: string): { startPoint: string; seedBase: string; snapshot: boolean } {
  const commit = resolveCommit(repoRoot, startPoint);
  const snapshot = gitArgv(repoRoot, ["log", "-1", "--format=%s", commit]) === WIP_SNAPSHOT_SUBJECT;
  return { startPoint, seedBase: snapshot ? resolveCommit(repoRoot, `${commit}^`) : commit, snapshot };
}

/**
 * Rebuild a seeded worktree whose directory is gone (heal). Its branch may
 * still exist (a pruned worktree keeps its branch): then the worktree is
 * attached to THAT branch — its own — and, when the tip is still the seed
 * base, the laptop's uncommitted work is materialised again from the seed
 * ref; a branch that advanced keeps its tree as committed. Without the
 * branch it is created afresh at the start point and reset to the base.
 */
async function recreateSeededWorktree(repoRoot: string, name: string, branch: string, startPoint: string, seedBase: string): Promise<void> {
  const worktreePath = path.join(repoRoot, WORKTREES_DIR, name);
  try { gitArgv(repoRoot, ["worktree", "prune"]); } catch { /* nothing to prune */ }
  const tip = branchTip(repoRoot, branch);
  if (tip === null) {
    await createGitWorktree(repoRoot, name, branch, startPoint);
    gitArgv(worktreePath, ["reset", "-q", "--mixed", seedBase]);
    return;
  }
  await withWorktreeAdd(repoRoot, () => execFileSyncToFile("git", ["worktree", "add", worktreePath, branch], { cwd: repoRoot }));
  if (tip === seedBase) {
    gitArgv(worktreePath, ["read-tree", "-u", "--reset", startPoint]);
    gitArgv(worktreePath, ["reset", "-q", "--mixed", seedBase]);
  }
}

/**
 * Create a git worktree at the conventional location. Argv-only: branch
 * names are cross-machine user data (a laptop's branch seeds the host's).
 *
 * With a start point the worktree is created at that commit on a NEW branch,
 * never attached to an existing branch or directory: an existing directory is
 * an error, and when git itself reports the branch already exists the
 * alternate name is tried once (git's ref creation is atomic, so two
 * concurrent preparers cannot both win the primary name). Any other failure,
 * or a second collision, rethrows with git's first stderr line.
 *
 * Without a start point: today's behaviour — an existing directory is
 * assumed to be a previous creation, and an existing branch is attached to.
 *
 * Branches are made with --no-track: from a remote-tracking start point
 * (origin/main, where every line run starts) git would otherwise write the
 * branch's upstream into .git/config, and concurrent adds on one repo collide
 * on .git/config.lock after the branch ref exists, stranding it without a
 * worktree. Nothing reads these branches' upstream; pushes name their refs.
 *
 * Async because the warm pool warms slots through acquireWorkspace on the
 * daemon's timer: a synchronous `git worktree add` on a repo this size freezes
 * delivery, injection and the heartbeat for the seconds it runs (ct-49540).
 */
async function createGitWorktree(repoRoot: string, name: string, branch: string, startPoint?: string, altBranch?: string): Promise<{ path: string; branch: string; made: boolean }> {
  const worktreePath = path.join(repoRoot, WORKTREES_DIR, name);
  makeWorktreesDir(repoRoot);

  if (startPoint) {
    if (fs.existsSync(worktreePath)) throw new Error(`worktree directory ${worktreePath} already exists`);
    const add = (b: string) => withWorktreeAdd(repoRoot, () => execFileToFile("git", ["worktree", "add", "--no-track", "-b", b, worktreePath, startPoint], { cwd: repoRoot }));
    try {
      await add(branch);
      return { path: worktreePath, branch, made: true };
    } catch (err) {
      const { all, line } = gitFailure(err);
      if (!altBranch || !/already exists|cannot lock ref/i.test(all)) throw new Error(`git worktree add -b ${branch}: ${line}`);
      try {
        await add(altBranch);
        return { path: worktreePath, branch: altBranch, made: true };
      } catch (err2) {
        throw new Error(`git worktree add -b ${altBranch}: ${firstStderrLine(err2)}`);
      }
    }
  }

  if (fs.existsSync(worktreePath)) {
    // Made before, unless a killed `git worktree add` left the folder without its .git link (worktreeLegacy.ts ownCheckout).
    if (!ownCheckout(worktreePath)) throw new Error(halfMadeWorktree(worktreePath, name));
    return { path: worktreePath, branch, made: false };
  }

  // Try create-new-branch path first; fall back to attaching to existing branch.
  try {
    await withWorktreeAdd(repoRoot, () => execFileToFile("git", ["worktree", "add", "--no-track", "-b", branch, worktreePath], { cwd: repoRoot }));
  } catch {
    // Branch may already exist (e.g., from a previous broken attempt).
    await withWorktreeAdd(repoRoot, () => execFileToFile("git", ["worktree", "add", worktreePath, branch], { cwd: repoRoot }));
  }
  return { path: worktreePath, branch, made: true };
}
