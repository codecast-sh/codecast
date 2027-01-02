/**
 * Workspace abstraction: declarative description of how to make a git worktree
 * into a fully prepared environment that meets the workspace contract.
 *
 * Three-layer architecture:
 *   1. Detection      — heuristic inference of common project types
 *   2. Manifest       — declarative .codecast/workspace.toml overrides
 *   3. Hooks          — arbitrary scripts in .codecast/hooks/*.sh
 */

/**
 * A named port allocated per worktree.
 * Actual port = base + (resourceIndex * range).
 * Set range >= 100 so adjacent workspaces don't collide on neighboring ports.
 */
export interface PortSpec {
  base: number;
  range: number;
}

/** How a workspace relates to a background service like postgres or redis. */
export type ServiceMode = "shared" | "isolated";

export interface ServiceSpec {
  /** "shared": use a single instance across workspaces; "isolated": one per worktree. */
  mode: ServiceMode;
  /** Command to start the service. Required when mode=isolated. */
  start?: string;
  /** Command to stop the service. Required when mode=isolated. */
  stop?: string;
  /** URL of the shared instance. Used (and required) when mode=shared. */
  url?: string;
  /** Probe to verify readiness. Examples: "tcp:5432", "http:8080/health". */
  readyCheck?: string;
  /** Reference to a named port (e.g., "$PORT_DB") for isolated services. */
  port?: string;
  /** Max seconds to wait for readyCheck. Default 30. */
  readyTimeoutSec?: number;
}

/** Commands to run during workspace setup. Run in worktree CWD with manifest env. */
export interface SetupSpec {
  /** Gitignored files to copy from main worktree (e.g., ".env", ".env.local"). */
  copy: string[];
  /**
   * Gitignored directories the worktree borrows from the main worktree through
   * a symlink instead of installing its own (e.g., "node_modules", ".venv").
   * See workspace/share.ts for the safety rules.
   */
  share: string[];
  /** Install dependencies (e.g., ["bun install"]). */
  install: string[];
  /** Code generation (e.g., ["prisma generate", "bun run codegen"]). */
  generate: string[];
  /** Migrations / seed data (e.g., ["bun run db:migrate"]). */
  migrate: string[];
  /**
   * Set by the parser alone when the file writes a `copy` key, so a written `copy = []` (copy none) is kept apart
   * from a missing key (detection's list). mergeManifests reads it and never passes it on, so a resolved manifest,
   * and every record saved from one, has the same shape as before it existed.
   */
  copyWritten?: true;
  /**
   * [setup.starter]: private path -> the tracked path a new worktree's copy is
   * written from ("" = a file with one comment line). These paths are never
   * copied from the main checkout (workspace/starter.ts).
   */
  starter?: Record<string, string>;
}

/** Commands to run when workspace is destroyed. */
export interface TeardownSpec {
  run: string[];
}

/**
 * The repo's check command: what `cast workspace check` runs in a worktree
 * (typecheck + tests, whatever "green" means here). The line's verify station
 * runs it between implement and review (docs/architecture/the-line.md L1).
 * Absent = nothing to run; the check says so and passes.
 */
export interface VerifySpec {
  command?: string;
}

/**
 * One line of [vault]: the Vault secret an env var takes its value from
 * (docs/architecture/vault.md, Projects). `cast dev` starts a server without a
 * missing secret unless the line marks it required.
 */
export interface VaultBinding {
  secret: string;
  required: boolean;
}

/**
 * Per-workspace browser configuration. When enabled, the workspace may start
 * a headless Chromium of its own on demand (`cast ws browser`,
 * startWorkspaceBrowser); nothing starts it at acquire, and it stops when the
 * flow station that started it ends, on `cast ws browser --stop` and at
 * release (ct-98941). The CDP port comes from `cdp_port` (default base=9222
 * range=100), so workspaces at resource index 0, 1, 2 get ports 9222, 9322,
 * 9422 by default.
 */
export interface BrowserSpec {
  /** Whether the workspace may start its own Chromium instance on demand. */
  enabled: boolean;
  /** Run Chrome headless? Default true. */
  headless: boolean;
  /** Named port spec for CDP. Defaults to {base:9222, range:100}. */
  cdpPort: PortSpec;
  /**
   * Allowlist of origins `cast browser` may navigate to from this project
   * (see browser/policy.ts for the matching rules). Undefined = no policy;
   * an empty list refuses every site.
   */
  allow?: string[];
}

/**
 * Full workspace manifest: the complete declarative description of how to
 * prepare a worktree. Produced by detection, optionally overridden by a
 * .codecast/workspace.toml file, optionally overridden again by env vars.
 */
/**
 * Machine-level setup for a cloud host, declared beside the workspace setup:
 * system packages, the services to keep running, and idempotent commands.
 * A host applies it once per change, before any worktree is acquired there
 * (cloud/hostSetup.ts).
 */
export interface HostSpec {
  /** apt packages. */
  packages: string[];
  /** systemd units enabled and started. */
  services: string[];
  /** Shell commands run in order from the repo checkout; each must be safe to run again. */
  run: string[];
  /** Simulator platforms a cloud Mac gets (Xcode, the runtime, axe), e.g. ["iOS"]. Ignored on Linux hosts. */
  simulators?: string[];
  /**
   * Folders under $HOME, written `~/...`, that this repo's code keeps outside
   * the checkout and needs on every machine: a tool's local data dir. Every
   * machine of the person syncs them through codecast (dataSync/), so data
   * made on one is there on the others.
   */
  data?: string[];
  /**
   * The memory a host needs, in GB, for a session in this repo to do its real
   * work there: its typecheck, its dev server and a browser beside a few
   * agents. New hosts are sized to it and placements prefer hosts that have it.
   */
  memory_gb?: number;
}

/**
 * [sync]: adjustments to what travels between a laptop and a cloud host
 * (cloud/syncSide.ts). Everything travels by default, gitignored files too,
 * except dependency and build folders, oversized files and process files.
 */
/**
 * [run]: commands `cast run` sends to a cloud host while the session stays
 * here (run/cli.ts). `install` builds the warm dependency tree a run starts
 * with, keyed by the content of `deps_key` files; each [[run.jobs]] entry
 * matches an argv prefix and says what comes back and how big it is.
 */
export interface RunSpec {
  /** Commands that install dependencies in a fresh tree. Default: [setup] install. */
  install?: string[];
  /** Repo-relative paths or globs whose content keys the warm dependency tree. Default: the lockfiles found. */
  depsKey?: string[];
  /** Warm dependency trees a host keeps per repo before the least recently used goes. */
  keepDeps: number;
  /** Refuse a snapshot that would upload more than this beyond what origin has. */
  maxUploadMb: number;
  jobs: RunJob[];
}

export interface RunJob {
  name: string;
  /** Leading argv words a command must start with to be this job. */
  argv: string[];
  /** Repo-relative paths or globs copied back after the run. */
  outputs: string[];
  /** Memory the run needs on the host; admission waits for it. */
  memoryGb?: number;
  /** The host kills a run that takes longer. */
  timeoutMin?: number;
  /** The command starts helpers meant to outlive it (cast check's typecheck watchers): no memory scope, so they stay warm between runs. */
  keepDaemons?: boolean;
}

export interface SyncSpec {
  /** Paths or globs that travel even where a default rule would leave them. */
  always: string[];
  /** Paths or globs that stay on their own machine. */
  never: string[];
}

/**
 * [ship]: how `cast ship checkout` lands everything uncommitted in a shared
 * checkout (land/shipCheckout.ts).
 */
export interface ShipSpec {
  /** "pr" opens a pull request from a branch (the default); "direct" pushes to the default branch. */
  mode: "pr" | "direct";
  /** Command run in the checkout after levelling and before anything leaves; empty to skip. */
  check: string;
  /** Run the test files the shipped commits change. */
  tests: boolean;
  /** Let the daemon keep this checkout level with its upstream (land/level.ts). */
  level: boolean;
  /** Deploy steps, each run when the shipped commits touch one of its paths. */
  deploy: ShipDeployStep[];
  /**
   * The flow a pass runs through (`cast flow run <flow> --checkout`), always named: shipping never takes a default flow.
   * Set, `cast ship checkout` pushes nothing itself: the flow's stages check, land and deploy the pass.
   */
  flow?: string;
  /** Roles told about each landed commit that touches paths they guard ([[ship.notify]], land/guardNotify.ts). */
  notify?: ShipNotifyRule[];
  /** Keys of [ship] this cast does not know (a newer cast's), read past and named rather than refused. */
  ignored?: string[];
}

/**
 * A role that hears about every commit a ship lands on paths it guards: one message per commit naming the sha, the
 * guarded files and the sessions whose edits they were. It never holds a ship back.
 */
export interface ShipNotifyRule {
  /** The role's handle in the workspace the checkout's folder maps to (`prompting` or `@prompting`). */
  role: string;
  /** Repo paths: a file, a directory with a trailing slash, or a glob. */
  paths: string[];
  /** A command run at the repository root that prints more such paths, one per line (a list the repo already keeps). */
  command?: string;
}

export interface ShipDeployStep {
  name: string;
  /** Globs over repo paths; the step runs when any shipped path matches. Empty means always. */
  when: string[];
  run: string;
  /** "before_push" runs ahead of the push (a backend the pushed client will call); "after_push" after it. */
  stage: "before_push" | "after_push";
  /**
   * The deploy target this step sends, when a `[[target]]` of .codecast/deploy.toml names the step
   * (`ship = "<name>"`, deploys.md DP10). Filled in by shipSpec, never written in workspace.toml.
   */
  target?: string;
}

export interface WorkspaceManifest {
  /** [ship]: how the checkout's uncommitted work lands. */
  ship?: ShipSpec;
  /** [host]: what a cloud host needs installed and running for this repo. */
  host?: HostSpec;
  /** [sync]: what travels between a laptop and a cloud host beyond the defaults. */
  sync?: SyncSpec;
  /** [run]: commands sent to a cloud host with `cast run`. */
  run?: RunSpec;
  setup: SetupSpec;
  /** Named ports keyed by short name (e.g., "web", "api", "db"). */
  ports: Record<string, PortSpec>;
  /** Background services keyed by short name. */
  services: Record<string, ServiceSpec>;
  /** Static env vars exported into every command and hook. */
  env: Record<string, string>;
  teardown: TeardownSpec;
  verify?: VerifySpec;
  /** [vault]: env var name → the secret that fills it under `cast vault run` and `cast dev`. */
  vault?: Record<string, VaultBinding>;
  /** Per-workspace browser configuration (off by default). */
  browser: BrowserSpec;
  /**
   * Sandbox backend name. Defaults to "local" (git worktree on this machine).
   * Other values map to entries in the BackendRegistry (e.g., "modal",
   * "e2b", "daytona"); unknown values throw with a clear error.
   */
  backend: string;
  /** Detected project-type label (e.g., "bun", "uv", "cargo"). For diagnostics. */
  detected?: string;
}

/** Lifecycle hook names; resolved to .codecast/hooks/<name>.sh on disk. */
export type HookName =
  | "before-create"
  | "after-create"
  | "before-agent"
  | "after-agent"
  | "before-merge"
  | "after-merge";

/** Possible states of a workspace, persisted in .codecast/workspaces/<name>/state.json. */
export type WorkspaceState =
  | "creating"
  | "ready"
  | "broken"
  | "destroying";

/** Outcome of a single contract check. */
export interface ContractCheck {
  /** Short identifier (e.g., "worktree-exists", "node_modules", "port:web"). */
  name: string;
  ok: boolean;
  /** Human-readable reason, present when ok=false. */
  reason?: string;
}

/** Result of validating the full workspace contract. */
export interface ContractResult {
  ok: boolean;
  checks: ContractCheck[];
}

/**
 * A workspace: a fully prepared git worktree that meets the workspace contract.
 *
 * Contract guarantees when state="ready":
 *   - CWD at `path` resolves to the worktree root
 *   - Git branch is checked out at `branch`
 *   - manifest.setup.install/generate/migrate commands ran successfully
 *   - All named ports allocated, free, and present in env as PORT_<NAME>
 *   - All declared env vars present in env
 *   - All required services running and reachable
 */
/** Browser process bound to a workspace while one started on demand runs. */
export interface ChromeBinding {
  /** OS process id of the spawned Chromium. */
  pid: number;
  /** CDP port the instance listens on. */
  cdpPort: number;
  /** Per-workspace user-data-dir. */
  userDataDir: string;
  /** Whether --headless=new was used. */
  headless: boolean;
}

export interface Workspace {
  noPorts?: boolean;
  /** Workspace name (e.g., "fix-auth-bug"). Unique within a repo. */
  name: string;
  /** Absolute path to the worktree root. */
  path: string;
  /** Git branch checked out in the worktree. */
  branch: string;
  /** Index used for port allocation. */
  resourceIndex: number;
  /** Resolved manifest snapshot used during creation. */
  manifest: WorkspaceManifest;
  /** Computed named ports: name → actual port number. */
  ports: Record<string, number>;
  /** Computed env vars including CODECAST_* and PORT_<NAME>. */
  env: Record<string, string>;
  /** Current state. */
  state: WorkspaceState;
  /** Last contract validation, when available. */
  contract?: ContractResult;
  /** Chrome instance bound to this workspace while one runs (started on demand). */
  chrome?: ChromeBinding;
  /** The ref/commit the branch was created at (a cloud seed: refs/codecast/cloud/<name>). */
  startPoint?: string;
  /** The commit HEAD is reset to after setup (the laptop's HEAD for a seeded worktree). */
  seedBase?: string;
  /** Set only on a workspace a tool made for itself: what its own sweep may remove. */
  purpose?: WorkspacePurpose;
}

/** A tool's own workspace (a landing's place, and the Merge station's scratch trees and deploy targets' kept trees
 *  made before it): the process that made it and when. A workspace without one is a person's, whatever its name. */
export interface WorkspacePurpose {
  kind: "land-place" | "merge-scratch" | "deploy-tree";
  pid: number;
  started_at: number;
}

/** Options accepted by acquire(). */
export interface AcquireOptions {
  /** True takes no port; false takes them, also for a record made without; unset keeps what the record chose. */
  noPorts?: boolean;
  inputRoot?: string;
  /** Override branch name (default: `codecast/<name>`). */
  branch?: string;
  /**
   * Create the branch at this commit-ish instead of the checkout's HEAD
   * (requires `branch`). With a start point the worktree is never attached to
   * an existing branch or directory: a name collision is an error unless
   * `altBranch` names the fallback.
   */
  startPoint?: string;
  /** Second branch name, tried once only when `branch` already exists (only with `startPoint`). */
  altBranch?: string;
  /** Marks the workspace as a tool's own (Workspace.purpose). */
  purpose?: WorkspacePurpose;
  /** Made even while the disk is short of room (diskFull.ts): a tree a run already under way needs to finish (its
   *  Merge station's rebase tree, a deploy's tree, its own tree put back). Every other new tree is refused then. */
  despiteDiskHold?: boolean;
  /** Override resource index (default: auto-allocated). */
  resourceIndex?: number;
  /** Skip install/generate/migrate (assume already done). */
  skipSetup?: boolean;
  /** Copy no env files in and write no starters ([setup.starter]): the caller puts them there itself (a land place, workflow/landCopies.ts). */
  skipCopy?: boolean;
  /** Skip running hooks. */
  skipHooks?: boolean;
  /**
   * Skip the warm-pool fast path entirely. Used internally by the pool
   * itself during pre-warm (to avoid infinite recursion) and by callers that
   * want to force fresh setup for whatever reason.
   */
  skipPool?: boolean;
  /**
   * Allocate from reservations alone, without checking which ports are bound on
   * this machine. For tests, whose expected ports must not move with whatever
   * else the host happens to be running.
   */
  noPortProbe?: boolean;
  /**
   * Told what acquire starts next, at each part that can take long (a hook, the git worktree add, each setup command
   * with its log). `cast ws acquire` prints these on stderr, so a caller bounding its wait can say what it waited on.
   */
  onStep?: (step: string) => void;
}

/**
 * Backwards-compatible shape matching daemon.ts WorktreeResult.
 * A Workspace can be projected to this for legacy callers.
 */
export interface WorktreeResultCompat {
  worktreePath: string;
  worktreeName: string;
  worktreeBranch: string;
  portIndex: number;
}

/** Project a Workspace to the legacy WorktreeResult shape. */
export function toWorktreeResult(ws: Workspace): WorktreeResultCompat {
  return {
    worktreePath: ws.path,
    worktreeName: ws.name,
    worktreeBranch: ws.branch,
    portIndex: ws.resourceIndex,
  };
}
