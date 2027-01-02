// `.codecast/ci.toml`: what a repo's ci.yml cannot tell codecast's own CI runner (`cast ci run`). The job list,
// steps, matrices and conditions come from ci.yml itself (ciWorkflow.ts); this file says the rest: the services a
// job needs (a fresh Postgres role per run), which secrets each job gets and from where, which jobs count toward the
// verdict, the OS a job needs when runs-on does not say, how many runs a host takes and when a host shared with agent
// sessions may take one ([host]: admission, the CI slot shared with Union's own-ci), and the jobs the runner
// mirrors by hand (each pinned to a hash of its ci.yml definition, so a changed job is flagged, never run stale).
// Pure: the caller parses the TOML (Bun.TOML) and passes the object in.

import type { JobOs } from "./ciWorkflow";

/** A hand-mirrored step: ci.yml's step shape (a `run:` or a `uses:` this runner knows), always named. */
export type CiStepOverride = {
  name: string;
  /** The name of the ci.yml step this one stands in for: when the commit's ci.yml job has no step so named, the runner leaves this one out. */
  ci?: string; run?: string; uses?: string; with?: Record<string, string>; id?: string; if?: string; env?: Record<string, string>; "working-directory"?: string; "timeout-minutes"?: number; "continue-on-error"?: boolean };

export type CiJobConfig = {
  /** The OS the job needs, when runs-on names a label this runner does not know. */
  os?: JobOs;
  /** Whether a failure fails the run. Default: not when ci.yml marks it continue-on-error. */
  counts?: boolean;
  /** Services (keys of [services]) the job's steps reach. */
  services?: string[];
  /** Set GITHUB_RUN_ID for this job (stable for the run). No other job gets one. */
  run_id?: boolean;
  /** Values `${{ secrets.X }}` takes in this job when X is not granted to it (GitHub's empty string otherwise). */
  placeholders?: Record<string, string>;
  /** Extra environment for every step of the job, over ci.yml's. */
  env?: Record<string, string>;
  /** Files a step leaves (absolute globs, or under $RUNNER_TEMP/ or $GITHUB_WORKSPACE/) kept beside the job's log. */
  keep?: string[];
  /** Why the runner does not run this job (it is listed as skipped with this note). */
  skip?: string;
  /**
   * For a hand-mirrored job: the hashes of the ci.yml definitions the steps below were written against (a string is
   * one). Steps tied to a ci.yml step by `ci` follow it, so a definition that only dropped such a step can be added here.
   */
  mirrors?: string | string[];
  /** For a hand-mirrored job: the steps the runner runs instead of ci.yml's. */
  steps?: CiStepOverride[];
  /** ci.yml steps of this job the runner leaves out, by step name, with why (see CiConfig.skip_steps). */
  skip_steps?: Record<string, string>;
};

export type CiSecretConfig = {
  /** The codecast vault secret to read it from (`cast vault`); else the host's env file holds it. */
  vault?: string;
  /**
   * A GitHub App installation token minted per job from the app's key (which itself never reaches a job). It reaches
   * the run's own repository unless `repositories` names others in the installation, with the app's permissions
   * unless `permissions` narrows them (GitHub's names: `{ contents = "write" }`). `given` names a variable: when an
   * unsandboxed run is started with a token in it, the job gets that one, and the key is not read.
   */
  github_app?: { id: number; installation: number; key_secret: string; repositories?: string[]; permissions?: Record<string, string>; given?: string };
  /** The jobs that get its real value. */
  jobs: string[];
  /** Not a secret (a region, a client id): never masked. */
  public?: boolean;
};

export type CiServiceConfig = {
  kind: "postgres";
  /** The CI cluster's port on the host, forwarded into each slot's network namespace. */
  port: number;
  /** The variable a job's steps get the connection URL in. */
  env: string;
};

export type CiHostLayout = {
  /** The bare mirror runs clone from. */
  mirror: string;
  /** Root-owned tools: <opt>/git (pinned git), <opt>/bun/<version>, <opt>/node/<major>. */
  opt: string;
  /** Slot users are `<slot_user><n>`, their namespaces the same name, their Postgres groups `<pg_group><n>`. */
  slot_user: string;
  pg_group: string;
  pg_admin: string;
  pg_socket: string;
  /** systemd slice every CI unit sits in (its MemoryMax caps all CI on the host). */
  slice: string;
  /** Root-only env file holding the host's secrets. */
  env_file: string;
  /** The host's role marker (its `host` field names the host in verdicts). */
  pool_file: string;
  /** Root-only directory of run state. */
  state: string;
  /** The read-only git config every CI git reads, and the namespace's resolv.conf. */
  gitconfig: string;
  resolv: string;
};

/**
 * How a run shares its host, for hosts that also carry agent sessions (Union's line hosts). The defaults admit every
 * host and share nothing, as codecast's dedicated pool always has; Union's runner uses 26 GiB, 5% and 20%.
 */
export type CiHostRules = {
  /** The host's CI slot is shared with Union's own-ci (`<state>/ci-slot`, one holder): one CI run on the host, whoever's. Needs runs_per_host 1. */
  shared_ci_slot: boolean;
  /** A run starts only while /proc/meminfo's MemAvailable is at least this (GiB). 0: not read. */
  min_mem_available_gib: number;
  /**
   * ... and /proc/pressure/memory `full` avg60 is at most this (%). 100: not read. Only on a host whose
   * memory-limits.json sets a soft limit for sessions (agentSoftGiB) does it refuse nothing while at least 4 GiB or a
   * tenth of its memory is available, whichever is more: one session slowed at that limit raises the whole host's reading.
   */
  max_memory_full_avg60: number;
  /** ... and /proc/pressure/cpu `some` avg60 is at most this (%). 100: not read. */
  max_cpu_some_avg60: number;
  /** How long one setup command (a checkout, reading a job's files, the CI Postgres) may take on a loaded host. */
  setup_timeout_minutes: number;
  /** A lease run that ends infra on its first attempt goes back on the queue, for another host, before infra is recorded. */
  requeue_infra: boolean;
};

export const DEFAULT_HOST_RULES: CiHostRules = {
  shared_ci_slot: false,
  min_mem_available_gib: 0,
  max_memory_full_avg60: 100,
  max_cpu_some_avg60: 100,
  setup_timeout_minutes: 10,
  requeue_infra: true,
};

export type CiConfig = {
  repository: string | null;
  workflow: string;
  /** The verdict's name (one commit_ci row per repository, sha and name). */
  name: string;
  /** CI runs one host takes at once. A test script that sizes itself to every core needs 1. */
  runs_per_host: number;
  /** Job runners started at once within one run. */
  parallel_jobs: number;
  /** The branch pushes are watched on. */
  branch: string;
  host: CiHostLayout & CiHostRules;
  services: Record<string, CiServiceConfig>;
  secrets: Record<string, CiSecretConfig>;
  jobs: Record<string, CiJobConfig>;
  /**
   * ci.yml steps, by name, the runner leaves out in every job, with why: runner setup that needs root (a
   * `sudo apt-get install` of a tool the host image already has). A job's step still runs if its name is not here.
   */
  skip_steps: Record<string, string>;
  /** `uses:` actions the runner does not know, by owner/name (no @ref): skipped with a reason, or run as a script. */
  uses: Record<string, { skip?: string; run?: string }>;
  /**
   * What `${{ vars.X }}` reads, as a repository variable does on GitHub (where an unset one reads ""). A ci.yml that
   * sizes its matrices for GitHub's job cap can widen them for a runner that sets one (`vars.CI_WIDE`).
   */
  vars: Record<string, string>;
};

/** The sandbox layout Union's runner proved (own-ci-hosts.sh), which codecast's CI pool hosts reuse. */
export const DEFAULT_HOST_LAYOUT: CiHostLayout = {
  mirror: "/srv/ownci/mirror.git",
  opt: "/opt/ownci",
  slot_user: "ownci-s",
  pg_group: "ownci_slot",
  pg_admin: "owncipg",
  pg_socket: "/run/ownci-pg",
  slice: "ownci.slice",
  env_file: "/etc/codecast-ci/env",
  pool_file: "/etc/codecast-ci/pool.json",
  state: "/run/ownci",
  gitconfig: "/etc/ownci/gitconfig",
  resolv: "/etc/ownci/resolv.conf",
};

const JOB_KEYS = new Set(["os", "counts", "services", "run_id", "placeholders", "env", "keep", "skip", "mirrors", "steps", "skip_steps"]);
const TOP_KEYS = new Set(["repository", "workflow", "name", "runs_per_host", "parallel_jobs", "branch", "host", "services", "secrets", "jobs", "uses", "skip_steps", "vars"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const strMap = (v: unknown): v is Record<string, string> => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

/** ci.toml as a config, or every way it is wrong. An absent file is `{}`: ci.yml alone, on the default layout. */
export function parseCiConfig(raw: unknown): { config: CiConfig } | { problems: string[] } {
  const r = (raw ?? {}) as Record<string, any>;
  const problems: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) problems.push(what); };
  for (const k of Object.keys(r)) need(TOP_KEYS.has(k), `unknown key ${k}`);
  need(r.repository === undefined || (typeof r.repository === "string" && /^[^/\s]+\/[^/\s]+$/.test(r.repository)), "repository must be owner/name");
  for (const k of ["workflow", "name", "branch"]) need(r[k] === undefined || (typeof r[k] === "string" && r[k].length > 0), `${k} must be a string`);
  for (const k of ["runs_per_host", "parallel_jobs"]) need(r[k] === undefined || (Number.isInteger(r[k]) && r[k] >= 1), `${k} must be a whole number of at least 1`);
  const host = { ...DEFAULT_HOST_LAYOUT, ...DEFAULT_HOST_RULES, ...(r.host ?? {}) } as CiHostLayout & CiHostRules;
  for (const [k, v] of Object.entries(r.host ?? {})) {
    if (k in DEFAULT_HOST_LAYOUT) need(typeof v === "string" && v.length > 0, `host.${k} must be a non-empty string`);
    else if (k in DEFAULT_HOST_RULES) need(typeof v === typeof DEFAULT_HOST_RULES[k as keyof CiHostRules], `host.${k} must be ${typeof DEFAULT_HOST_RULES[k as keyof CiHostRules] === "boolean" ? "true or false" : "a number"}`);
    else need(false, `host.${k} is not a host key`);
  }
  need(host.min_mem_available_gib >= 0, "host.min_mem_available_gib must be 0 or more");
  for (const k of ["max_memory_full_avg60", "max_cpu_some_avg60"] as const) need(host[k] >= 0 && host[k] <= 100, `host.${k} must be a percentage (0 to 100)`);
  need(host.setup_timeout_minutes > 0, "host.setup_timeout_minutes must be more than 0");
  need(!host.shared_ci_slot || (r.runs_per_host ?? 1) === 1, "host.shared_ci_slot holds one CI run per host: runs_per_host must be 1");

  const services: Record<string, CiServiceConfig> = {};
  for (const [name, s] of Object.entries<any>(r.services ?? {})) {
    need(s?.kind === "postgres", `services.${name}.kind must be "postgres" (the one service this runner provides)`);
    need(Number.isInteger(s?.port ?? 5440), `services.${name}.port must be a port number`);
    need(s?.env === undefined || ENV_NAME.test(s.env), `services.${name}.env must be a variable name`);
    services[name] = { kind: "postgres", port: s?.port ?? 5440, env: s?.env ?? "DATABASE_URL" };
  }

  const secrets: Record<string, CiSecretConfig> = {};
  for (const [name, s] of Object.entries<any>(r.secrets ?? {})) {
    need(ENV_NAME.test(name), `secrets.${name}: not a variable name`);
    need(Array.isArray(s?.jobs) && s.jobs.every((j: unknown) => typeof j === "string"), `secrets.${name}.jobs must list job ids`);
    need(s?.vault === undefined || typeof s.vault === "string", `secrets.${name}.vault must be a vault secret name`);
    const app = s?.github_app;
    need(app === undefined || (Number.isInteger(app.id) && Number.isInteger(app.installation) && typeof app.key_secret === "string"), `secrets.${name}.github_app needs id, installation and key_secret`);
    need(app?.repositories === undefined || (Array.isArray(app.repositories) && app.repositories.length > 0 && app.repositories.every((r: unknown) => typeof r === "string" && /^[\w.-]+$/.test(r))), `secrets.${name}.github_app.repositories lists repository names in the installation, without the owner`);
    need(app?.permissions === undefined || (app.permissions && typeof app.permissions === "object" && Object.values(app.permissions).every((p) => p === "read" || p === "write" || p === "admin")), `secrets.${name}.github_app.permissions maps GitHub permission names to read, write or admin`);
    need(app?.given === undefined || ENV_NAME.test(app.given), `secrets.${name}.github_app.given must be a variable name`);
    need(!(app && s?.vault), `secrets.${name}: vault and github_app are two sources; pick one`);
    secrets[name] = { jobs: s?.jobs ?? [], ...(s?.vault ? { vault: s.vault } : {}), ...(app ? { github_app: app } : {}), ...(s?.public ? { public: true } : {}) };
  }

  const jobs: Record<string, CiJobConfig> = {};
  for (const [id, j] of Object.entries<any>(r.jobs ?? {})) {
    for (const k of Object.keys(j ?? {})) need(JOB_KEYS.has(k), `jobs.${id}: unknown key ${k}`);
    need(j?.os === undefined || ["linux", "darwin"].includes(j.os), `jobs.${id}.os must be linux or darwin`);
    need(j?.counts === undefined || typeof j.counts === "boolean", `jobs.${id}.counts must be true or false`);
    need(j?.services === undefined || (Array.isArray(j.services) && j.services.every((s: string) => s in services)), `jobs.${id}.services must name entries of [services]`);
    for (const k of ["placeholders", "env", "skip_steps"]) need(j?.[k] === undefined || strMap(j[k]), `jobs.${id}.${k} must map names to strings`);
    need(j?.keep === undefined || (Array.isArray(j.keep) && j.keep.every((g: unknown) => typeof g === "string" && /^(\/|\$(RUNNER_TEMP|GITHUB_WORKSPACE)\/)/.test(String(g)))), `jobs.${id}.keep must list absolute globs, or globs under $RUNNER_TEMP/ or $GITHUB_WORKSPACE/`);
    const hashes = j?.mirrors === undefined ? [] : [j.mirrors].flat();
    need(hashes.every((h: unknown) => typeof h === "string" && /^[0-9a-f]{12}$/.test(h)) && (j?.mirrors === undefined || hashes.length > 0), `jobs.${id}.mirrors must be the 12-hex hash, or a list of them, of the job's ci.yml definition`);
    need((j?.steps === undefined) === (j?.mirrors === undefined), `jobs.${id}: hand-written steps and their mirrors hash go together`);
    for (const [i, st] of (Array.isArray(j?.steps) ? j.steps : []).entries()) {
      need(typeof st?.name === "string" && (typeof st?.run === "string") !== (typeof st?.uses === "string"), `jobs.${id}.steps[${i}] needs a name and one of run or uses`);
      need(st?.env === undefined || strMap(st.env), `jobs.${id}.steps[${i}].env must map names to strings`);
      need(st?.ci === undefined || typeof st.ci === "string", `jobs.${id}.steps[${i}].ci must name a ci.yml step`);
    }
    jobs[id] = j ?? {};
  }

  need(r.skip_steps === undefined || strMap(r.skip_steps), "skip_steps must map step names to reasons");
  need(r.vars === undefined || (strMap(r.vars) && Object.keys(r.vars).every((k) => ENV_NAME.test(k))), "vars must map variable names to strings");
  const uses: CiConfig["uses"] = {};
  for (const [name, u] of Object.entries<any>(r.uses ?? {})) {
    need(!name.includes("@"), `uses.${name}: name the action without its @ref`);
    need((typeof u?.skip === "string") !== (typeof u?.run === "string"), `uses.${name} needs exactly one of skip or run`);
    uses[name] = u;
  }
  if (problems.length) return { problems };
  return {
    config: {
      repository: r.repository ?? null,
      workflow: r.workflow ?? ".github/workflows/ci.yml",
      name: r.name ?? "codecast-ci",
      runs_per_host: r.runs_per_host ?? 1,
      parallel_jobs: r.parallel_jobs ?? 1,
      branch: r.branch ?? "main",
      host,
      services,
      secrets,
      jobs,
      uses,
      skip_steps: r.skip_steps ?? {},
      vars: r.vars ?? {},
    },
  };
}

/** A job definition as JSON with its keys sorted, so a hash of it changes only when the job does. */
export function canonicalJson(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sort) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, sort((x as any)[k])])) : x;
  return JSON.stringify(sort(v));
}

/** Which secrets a job gets real values of. */
export function jobSecrets(config: CiConfig, job: string): string[] {
  return Object.entries(config.secrets).filter(([, s]) => s.jobs.includes(job)).map(([name]) => name);
}
