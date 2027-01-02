// Tables behind deploys as a first-class part of the system
// (docs/architecture/deploys.md DP10 to DP14): each repository's declared
// deploy targets, CI on its default branch per commit, and each pass of
// `cast ship checkout`. Deploys themselves are the `deploys` table (schema.ts).
//
// Every row carries `workspace` (the access key, written at create) and
// `team_id` (routing), as ingest rows do (CLAUDE.md, Workspace access vs
// routing).

import { defineTable } from "convex/server";
import { v } from "convex/values";
import { roleIconAccentValidator, roleIconValidator } from "./lib/roleIconValidator";

const liveReader = v.union(
  v.object({ kind: v.literal("marker") }),
  v.object({ kind: v.literal("github-status"), context: v.string() }),
  v.object({ kind: v.literal("json"), url: v.string(), sha_field: v.string(), version_field: v.optional(v.string()) }),
);

const nullableString = v.union(v.string(), v.null());

// One failure read out of a CI job's log (shared/contracts/ciFailures.ts).
const ciFailureValidator = v.object({
  job: v.string(),
  test: nullableString,
  assertion: nullableString,
  file: nullableString,
  line: v.union(v.number(), v.null()),
  excerpt: v.string(),
});

/** Who a CI machine's write came from, and the machine their token is bound to (lib/ciRunner.ts). */
export const runnerCaller = v.object({ user_id: v.id("users"), device_id: v.optional(v.string()) });

/** One job of our own CI runner's verdict on a commit (`cast ci record`): failing tests in CiFailure's shape. */
export const runnerJob = v.object({
  name: v.string(),
  counts: v.boolean(),
  conclusion: v.string(),
  seconds: v.number(),
  failing: v.array(ciFailureValidator),
  log_storage_id: v.optional(v.id("_storage")),
  note: v.optional(v.string()),
});

// The main_red / main_green payload (shared/contracts/mainRed.ts MainRedPayload).
export const mainRedPayloadValidator = v.object({
  repo: v.string(),
  branch: v.string(),
  culprit_sha: v.string(),
  culprit_exact: v.boolean(),
  candidates: v.array(v.string()),
  culprit_subject: nullableString,
  culprit_author: nullableString,
  culprit_session: nullableString,
  culprit_run: nullableString,
  culprit_task: nullableString,
  culprit_change: v.optional(v.string()),
  red_shas: v.array(v.string()),
  first_red_at: v.number(),
  ci_run_url: nullableString,
  reran: v.boolean(),
  failing: v.array(ciFailureValidator),
});

// A checkout names standby machines. The stored row also records where each checked out.
const targetFields = {
  name: v.string(),
  command: v.optional(v.string()),
  runs: v.union(v.literal("here"), v.literal("push")),
  live: liveReader,
  rollback: v.optional(v.string()),
  policy: v.union(v.literal("press"), v.literal("release"), v.literal("auto")),
  paths: v.array(v.string()),
  // Paths under `paths` that ship nothing here (tests): a commit of only these waits on no deploy of it (fileShipsTo).
  // A publish from a CLI that does not read the key clears it, so the target counts every path under `paths` again.
  unless: v.optional(v.array(v.string())),
  ship_stage: v.optional(v.union(v.literal("before_push"), v.literal("after_push"), v.literal("press"))),
  // The Actions workflow file its deploys run as (deploy.yml): each run on the default branch records a deploy.
  workflow: v.optional(v.string()),
  // The inputs a rollback adds to `sha` and `actor` when codecast dispatches `workflow` (Union's components).
  rollback_inputs: v.optional(v.record(v.string(), v.string())),
  // The CI workflow file whose pass on main makes a commit green (ci.yml): a rollback's pause waits for it.
  ci_workflow: v.optional(v.string()),
  // The checkout that published it and the machine it is on: where a deploy of it runs.
  // The machine a pinned target runs on (DeployTarget.machine): only a publish from it moves the target.
  machine: v.optional(v.string()),
  // The Actions workflow that sends a deploy its machine cannot (DeployTarget.fallback_workflow, deploySenders.ts).
  fallback_workflow: v.optional(v.string()),
  // How long a send may take to go live, in ms (DeployTarget.deadline): the release sweep calls a target late past it.
  // A publish from a cast that does not send it clears it, and the sweep holds the target to its kind's default.
  deadline: v.optional(v.number()),
  // "merge": an auto target sent when its commit lands, CI still running, one send at a time (DeployTarget.start).
  start: v.optional(v.literal("merge")),
  // How people see it (DeployTarget.label): the name shown, one line on what it is, and whether it is plumbing.
  label: v.optional(v.string()),
  about: v.optional(v.string()),
  internal: v.optional(v.boolean()),
};

export const targetValidator = v.object({
  ...targetFields,
  standby: v.optional(v.array(v.string())),
});

export const deployTables = {
  // One repository's deploy targets as its checkout declares them
  // (contracts/deployTargets), published from the machine that holds the
  // checkout, which is where a target that runs `here` is sent from.
  deploy_targets: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    ...targetFields,
    device_id: v.optional(v.string()),
    root: v.optional(v.string()),
    // The machines that take a send `device_id` cannot (DeployTarget.standby, deploySenders.ts), in order: each with
    // the device and checkout it published from, once it has.
    standby: v.optional(v.array(v.object({ machine: v.string(), device_id: v.optional(v.string()), root: v.optional(v.string()) }))),
    publisher_user_id: v.id("users"),
    // The commit the publishing checkout was at, and when it was made: a publish from an older commit is refused, so
    // a stale clone or a feature worktree never puts back a target main no longer declares.
    head_sha: v.optional(v.string()),
    head_at: v.optional(v.number()),
    // What a json reader last read, so a poll records a deploy only when it changes.
    last_read: v.optional(v.object({ sha: v.optional(v.string()), version: v.optional(v.string()), at: v.number(), /* when it last named a commit; `at` moves on a failed read too */ sha_at: v.optional(v.number()), error: v.optional(v.string()) })),
    // Why the automatic deploy last sent nothing though commits wait, and since when; absent when nothing holds them.
    auto_held: v.optional(v.object({ why: v.string(), at: v.number() })),
    // Its live commit lacks a main commit that passed CI longer ago than its deadline (deployBehind.ts): the oldest
    // such commit, when it passed, what the target ran then, and when its owner was told. Cleared once it catches up.
    behind: v.optional(v.object({ sha: v.string(), passed_at: v.number(), running: v.string(), told_at: v.number() })),
    // A target the checkout no longer declares keeps its row (its deploys still name it) and stops showing.
    retired_at: v.optional(v.number()),
    published_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace_repository", ["workspace", "repository"])
    .index("by_repository_name", ["repository", "name"]),

  // CI on a repository's default branch, one row per commit and workflow (an
  // Actions workflow run) or app (a check suite from any other app): green,
  // red and still running, so every commit on main has a CI state.
  commit_ci: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    sha: v.string(),
    // The workflow's name, or the app's.
    name: v.string(),
    // runner: our own CI runner's verdict (`cast ci record`, ct-102083). Deploy, rollback and red-main decisions
    // read it only for a target whose `ci_workflow` names the runner (`runner:<name>`, deployTargetsCi.ts deployCiRows).
    kind: v.union(v.literal("workflow"), v.literal("suite"), v.literal("runner")),
    run_id: v.optional(v.string()),
    // A runner row's host, run kind (main's shadow run or a landing candidate's) and per-job verdicts, each job's
    // log a gzipped tail in file storage.
    host: v.optional(v.string()),
    run_kind: v.optional(v.union(v.literal("main"), v.literal("landing"))),
    // A passed landing run's commit became main's tip and main took this run as its own verdict, running no CI of its
    // own (ciLeases.ts adoptLanding); deploys then read it as a main run (shared runnerRowOnMain).
    main_verdict_at: v.optional(v.number()),
    // A landing run's: whether the runner config it ran under (ci.toml at its base) is its sha's own. Main takes only
    // a landing run that ran under it.
    same_config: v.optional(v.boolean()),
    jobs: v.optional(v.array(runnerJob)),
    // Who recorded a runner row, and the machine their token is bound to (lib/ciRunner.ts); no device: an unbound token.
    recorded_by: v.optional(runnerCaller),
    // A workflow run's file (`.github/workflows/ci.yml`), so a reader can ask for one workflow's verdict.
    path: v.optional(v.string()),
    status: v.string(),
    conclusion: v.optional(v.string()),
    url: v.optional(v.string()),
    started_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_repository_sha", ["repository", "sha"])
    // The CI pool's queue read (ciPool.demand): a repository's rows touched recently.
    .index("by_repository_updated", ["repository", "updated_at"]),

  // Who runs our own CI for a commit (ct-103161): one row per repository, sha, lane (linux, or darwin for the
  // macOS slot) and event (a main push and a pull request head are separate runs, even of one sha). Every host in the repository's CI pool watches main and claims each new sha here: a claim is one
  // insert-or-take-over (ciLeases.claim), held while its run heartbeats at least every 2 minutes. A run whose host
  // died stops heartbeating, its lease expires, and the next host to claim takes it over. A row nobody has claimed
  // yet (`queued`) is demand: the pool controller wakes a host for it.
  ci_leases: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    sha: v.string(),
    lane: v.union(v.literal("linux"), v.literal("darwin")),
    // push: a commit on main; pull_request: a landing candidate (its branch in `landing`).
    event: v.union(v.literal("push"), v.literal("pull_request")),
    landing: v.optional(v.string()),
    // The pull request a fork's head came from. Only the webhook path writes it, after GitHub confirmed its people's
    // write access (ciForkGate.ts), and the host runs a sha off the repository's own branches only with it.
    fork_pr: v.optional(v.number()),
    // The flow run that asked for a landing run (`cast ci request`, its station's run_id): the last to ask, when two did.
    // The pool serves the repository lease holder's run first (ciLeases.pending), matched by this against
    // repo_leases.holder_run_id, so its CI never waits behind landings of runs still waiting for the lease.
    asked_run_id: v.optional(v.string()),
    // Every flow run that asked for it, while runs alone did (lib/ciClosing.ts): absent when anybody else wants it too,
    // or it is from before this was kept, and then no run's end closes it.
    askers: v.optional(v.array(v.string())),
    // When it was last asked for on `landing`, and the other heads it was asked for on, the last one last. Each names
    // its branch and, for a fork's, its pull request, as `landing` and `fork_pr` do. Absent when there is no other.
    asked_at: v.optional(v.number()),
    other_landings: v.optional(v.array(v.object({ landing: v.string(), fork_pr: v.optional(v.number()), asked_at: v.number() }))),
    // Ended unrun because nobody needed it any more; any new request queues it again.
    closed_unrun: v.optional(v.boolean()),
    // A push's previous head, so the run diffs what GitHub's push event would. A run that stands in for queued main
    // commits below it diffs from below them, and `parent` keeps its commit's own first parent (ciLeases widenBelow).
    before: v.optional(v.string()),
    parent: v.optional(v.string()),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("done")),
    // The holder: the host's name in verdicts (its EC2 Name tag) and the run it started.
    host: v.optional(v.string()),
    run_id: v.optional(v.string()),
    claimed_at: v.optional(v.number()),
    // When the holder's run first recorded itself (ciVerdicts.record); absent until then, and again at each claim.
    started_at: v.optional(v.number()),
    // Who claimed it, as commit_ci.recorded_by.
    claimed_by: v.optional(runnerCaller),
    heartbeat_at: v.optional(v.number()),
    // How many times the sha was claimed: above 1, a host died (or gave it back) mid-run.
    attempts: v.number(),
    // The previous holder a takeover replaced, and why.
    taken_from: v.optional(v.object({ host: v.string(), run_id: v.optional(v.string()), heartbeat_at: v.number() })),
    // The runs the job was taken from, every one: a late report of theirs never speaks for it (ciLeases.runRecorded).
    displaced: v.optional(v.array(v.string())),
    conclusion: v.optional(v.string()),
    // A push lease finished at birth with its sha's passed landing run (ciLeases.ts adoptLanding): that lease.
    verdict_from: v.optional(v.id("ci_leases")),
    // The commit status GitHub took last for this lease's commit and kind of run (ciStatus.ts), and when.
    posted: v.optional(v.object({ state: v.string(), description: v.string(), at: v.number() })),
    // Set while GitHub has not taken the status of the lease's latest change: when the check posts it again
    // (ciStatus.repostDue), how often it did, and what the last try failed on. Absent once GitHub took it.
    mark_due_at: v.optional(v.number()),
    mark_tries: v.optional(v.number()),
    mark_error: v.optional(v.string()),
    queued_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_mark_due", ["mark_due_at"])
    // One workspace's leases of a window (shipToLive.ciLeases).
    .index("by_workspace_queued", ["workspace", "queued_at"])
    .index("by_repository_sha_lane", ["repository", "sha", "lane"])
    .index("by_repository_lane_status", ["repository", "lane", "status", "queued_at"])
    // No reader since by_workspace_repository_lane_status_event: drop it in a later deploy.
    .index("by_repository_lane_status_event", ["repository", "lane", "status", "event", "queued_at"])
    // What waits on a lane, each kind on its own and one workspace's alone (lib/ciWaiting.ts).
    .index("by_workspace_repository_lane_status_event", ["workspace", "repository", "lane", "status", "event", "queued_at"])
    // A deleted branch's queued landings (lib/ciClosing.ts).
    .index("by_workspace_repository_landing_status", ["workspace", "repository", "landing", "status"])
    // The ones asked for on more than one head, whichever they wait on (lib/ciClosing.ts).
    .index("by_workspace_repository_status_others", ["workspace", "repository", "status", "other_landings"])
    // The repository lease holder's queued landing runs (ciLeases.pending), however many older landings wait.
    .index("by_asked_run_status", ["asked_run_id", "status", "queued_at"]),

  // The one job that measures how late scheduled jobs start (jobLag.ts): when it was asked for, and when it started.
  job_probes: defineTable({
    job_id: v.id("_scheduled_functions"),
    asked_at: v.number(),
    started_at: v.optional(v.number()),
    // How late the probe before this one started, while this one has not (lib/optionalWork).
    last_ms: v.optional(v.number()),
  }),

  // A repository's CI pool as codecast knows it (ct-103161): which branch it watches and which lanes (linux, darwin)
  // its hosts run. Each pool host's daemon tick registers it hourly; GitHub's push and pull_request webhooks queue
  // ci_leases rows only for a repository with a row here, so a pool whose hosts are all asleep still gets its queue.
  ci_pools: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    branch: v.string(),
    lanes: v.array(v.union(v.literal("linux"), v.literal("darwin"))),
    // The runner's name its verdicts carry (`union-ci`): the commit status context `codecast/<name>` its leases post.
    name: v.optional(v.string()),
    // Land pushes onto the branch only a commit this pool passed as a landing run (`cast ci gate`, landingCi.ts);
    // absent is off. Switched here, never by a commit, so a dead pool cannot block the change that turns it off.
    landing_gate: v.optional(v.object({ on: v.boolean(), at: v.number(), by: v.string() })),
    // The machines that may speak for the repository's CI besides the caller's own reserved for it (lib/ciRunner.ts,
    // `cast ci runners`). Absent: any machine of a team admin.
    runners: v.optional(v.array(v.object({ user_id: v.id("users"), device_id: v.string(), at: v.number(), by: v.id("users") }))),
    // The pool controller's last pass with work waiting, or that failed: what it did and the hosts it found (ciPool.recordPass).
    last_pass: v.optional(v.object({ saw: v.string(), at: v.number() })),
    // The standing alert that no host picks up a landing's CI (ciUnclaimed.ts): the request it named and when it was
    // told. Absent once a host claims again.
    unclaimed: v.optional(v.object({ lease_id: v.id("ci_leases"), told_at: v.number() })),
    // What the runner last said of the repository's own merge queue (ciClog.reportQueue): approved changes not landed yet,
    // since when the oldest waits, how many machines test them and how many of those do now.
    queue: v.optional(v.object({ waiting: v.number(), oldest_at: v.optional(v.number()), machines: v.number(), busy: v.number(), at: v.number() })),
    // The last card asking a person for more machines (ciClog.ts), and since when the pool is seen clear while it is open.
    clog: v.optional(v.object({ card_id: v.id("session_decisions"), asked_at: v.number(), clear_since: v.optional(v.number()) })),
    // Hosts that held a job without showing a run for it, and since when they get none (ciLeases.heartbeat).
    benched: v.optional(v.array(v.object({ host: v.string(), at: v.number() }))),
    // The branch's tip when the pool controller last looked (ciPool.ts watchMain): what landed since is queued from here.
    seen_head: v.optional(v.string()),
    // How those looks go (ciPool.recordLook), for the alert when none has worked for a while (ciUnclaimed.checkLooks):
    // the last one that worked, when recording began, the last failure since one worked, and the standing alert with
    // the time it counted from. `told` is absent once a look works again and that was said.
    look: v.optional(v.object({
      ok_at: v.optional(v.number()),
      from: v.number(),
      error: v.optional(v.object({ text: v.string(), at: v.number() })),
      told: v.optional(v.object({ at: v.number(), since: v.number() })),
    })),
    last_host: v.string(),
    registered_at: v.number(),
    updated_at: v.number(),
  }).index("by_repository", ["repository"]),

  // A CI pool's on-demand use per calendar month (UTC, "2026-11"): ciPool.ts's tick adds each awake on-demand host's
  // time, and stops starting on-demand hosts once CI_POOL_ON_DEMAND_HOURS are spent.
  ci_pool_usage: defineTable({
    repository: v.string(),
    month: v.string(),
    on_demand_seconds: v.number(),
    updated_at: v.number(),
  }).index("by_repository_month", ["repository", "month"]),

  // A repository's production paused (deploys.md DP17): nothing is sent to its targets while one stands, except
  // the rollback that paused it. Who paused and why, and what ends it: a commit green on main (a rollback's
  // revert or fix forward, filed to the responsible person as `task_id`), or nothing, when the person who paused
  // lifts it. At most one stands per repository; a lifted row is kept as the record.
  deploy_pauses: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    by: v.object({
      kind: v.union(v.literal("person"), v.literal("role")),
      name: v.string(),
      user_id: v.id("users"),
      role_id: v.optional(v.id("org_roles")),
    }),
    reason: v.string(),
    // The rollback (dp-N) that paused it, and the commit that ends it: the first commit on main after `from_sha` that
    // names `task_id`, once it (or a later commit) passes CI.
    rollback: v.optional(v.string()),
    until: v.optional(v.object({
      task_id: v.id("tasks"),
      kind: v.union(v.literal("revert"), v.literal("fix_forward")),
      from_sha: v.string(),
      // The commits the rollback took off production, and the migration files among them.
      shas: v.array(v.string()),
      migrations: v.array(v.string()),
    })),
    created_at: v.number(),
    reminded_at: v.optional(v.number()),
    lifted_at: v.optional(v.number()),
    lifted_by: v.optional(v.string()),
    // The commit whose green CI lifted it.
    lifted_on: v.optional(v.string()),
  })
    .index("by_workspace_repository_lifted", ["workspace", "repository", "lifted_at"])
    .index("by_lifted", ["lifted_at"]),

  // A workflow that runs on pull requests as well as pushes: CI, which red
  // main judges. A push-only workflow (a release, a publish) is never rerun.
  // `workspace` and `team_id` pin where its runs are judged: set on its first
  // judgment from a deploy target declaring the repository, and kept until
  // that workspace no longer declares one.
  ci_workflows: defineTable({
    repository: v.string(),
    // The workflow file, as GitHub reports it (`.github/workflows/ci.yml`).
    path: v.string(),
    seen_at: v.number(),
    workspace: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
  })
    .index("by_repository_path", ["repository", "path"]),

  // One CI run on a repository's default branch as red main judges it
  // (docs/architecture/main-red.md), in its pinned workspace: rerunning after
  // its first red attempt, unproven when GitHub refused that rerun, then green
  // or red with the jobs that ran and the jobs that failed of their own accord,
  // recovered when the next run passed what an unproven run failed, or lost when
  // no verdict ever came. `seq` is its commit's place in the branch's order
  // (commits.main_at). `failing` (the parsed failures, for a brief) is kept
  // only while a verdict waits on it.
  main_ci_runs: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    branch: v.string(),
    workflow: v.string(),
    // The workflow file (`.github/workflows/ci.yml`): what a candidate commit's runs are matched on.
    path: v.string(),
    run_id: v.string(),
    // A run of codecast's own CI pool (mainRedRunner.ts), not of a GitHub workflow.
    runner: v.optional(v.boolean()),
    attempt: v.number(),
    sha: v.string(),
    seq: v.number(),
    url: v.optional(v.string()),
    state: v.union(v.literal("judging"), v.literal("rerunning"), v.literal("unproven"), v.literal("green"), v.literal("red"), v.literal("recovered"), v.literal("lost")),
    // Every job that ran (the jobs API), and whether it passed.
    jobs: v.array(v.object({ name: v.string(), ok: v.boolean() })),
    // The failed jobs that are not aggregates of other failed jobs: a culprit's identity.
    failed: v.array(v.string()),
    failing: v.array(ciFailureValidator),
    reran: v.optional(v.boolean()),
    // Why GitHub would not rerun the failed jobs: the run waits for the next run of those jobs.
    rerun_refused: v.optional(v.string()),
    // A red not yet placed: it waits for the runs before it to settle, until this plus the hold deadline.
    held_since: v.optional(v.number()),
    // A held red's question to GitHub: which candidate commits with no run here yet still have one going.
    candidates_probe: v.optional(v.object({ at: v.number(), answered: v.boolean(), failed: v.boolean(), pending: v.array(v.string()) })),
    // Why reading the run from GitHub last failed (judge retries twice before the run is lost).
    judge_error: v.optional(v.string()),
    at: v.number(),
    updated_at: v.number(),
  })
    .index("by_repository_run", ["repository", "run_id"])
    .index("by_scope_seq", ["workspace", "repository", "workflow", "seq"]),

  // One culprit of red main: the main_red event's payload and the jobs it
  // still owns. Red while it owns a failing job; fixed once each of its jobs
  // ran and passed (a later failure of one is a new culprit); green when the
  // branch's CI is next green (main_green); expired, with no event, when its
  // jobs stop running or leave the workflow file.
  main_reds: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    payload: mainRedPayloadValidator,
    jobs: v.array(v.object({ workflow: v.string(), job: v.string() })),
    newest_red_seq: v.number(),
    status: v.union(v.literal("red"), v.literal("fixed"), v.literal("green"), v.literal("expired")),
    // When a run last ran one of its jobs.
    seen_at: v.number(),
    // Who was told of this culprit commit: a conversation id, or `task:<user id>`. Any later culprit row for the
    // same commit reads these, so nobody is told twice of one commit.
    briefed: v.optional(v.array(v.string())),
    green_sha: v.optional(v.string()),
    green_at: v.optional(v.number()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_repository_status", ["repository", "status"])
    .index("by_scope_status_created", ["workspace", "repository", "status", "created_at"])
    .index("by_scope_culprit", ["workspace", "repository", "payload.culprit_sha"]),

  // One pass of `cast ship checkout` (the /deploy path): what it committed,
  // what it held back, and each deploy step's result, so a ship is visible
  // after its terminal is gone.
  ship_passes: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    user_id: v.id("users"),
    device_id: v.optional(v.string()),
    ok: v.boolean(),
    stage: v.string(),
    reason: v.optional(v.string()),
    // The upstream commit it replayed onto, and what it pushed.
    base: v.optional(v.string()),
    pushed: v.optional(v.string()),
    pr_url: v.optional(v.string()),
    commits: v.array(v.object({ sha: v.optional(v.string()), message: v.string(), files: v.number(), session_id: v.optional(v.string()), conversation_id: v.optional(v.id("conversations")) })),
    held: v.array(v.object({ group: v.string(), paths: v.number(), note: v.optional(v.string()) })),
    deploys: v.array(v.object({
      name: v.string(),
      stage: v.string(),
      ok: v.boolean(),
      target: v.optional(v.string()),
      // The deploy it recorded (dp-N), for a step that names a target.
      deploy: v.optional(v.string()),
      output: v.optional(v.string()),
    })),
    started_at: v.number(),
    finished_at: v.number(),
  })
    .index("by_workspace_finished", ["workspace", "finished_at"]),

  // One repository's pipeline (docs/architecture/pipeline.md PL6;
  // contracts/pipeline.ts): its change and release flows as its checkout
  // resolves them, published beside its deploy targets from the same machine.
  // One row per workspace and repository, replaced whole on each publish.
  pipelines: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    // PipelineFlow, and PipelineFlow & { targets }: derived from the checkout, drawn as sent.
    change: v.any(),
    release: v.any(),
    device_id: v.optional(v.string()),
    // The commit it was built from and when that commit was made: a publish from an older commit is refused.
    head_sha: v.optional(v.string()),
    head_at: v.optional(v.number()),
    // The checkout's path on device_id's machine, and the default branch's last commits with their paths.
    root: v.optional(v.string()),
    recent: v.optional(v.object({ paths: v.array(v.string()), commits: v.array(v.object({ sha: v.string(), subject: v.string(), at: v.number(), files: v.array(v.number()) })), dropped: v.number() })),
    // A hash of what was published, so a republish of the same files writes nothing.
    hash: v.string(),
    publisher_user_id: v.id("users"),
    published_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace_repository", ["workspace", "repository"]),

  // One checkout of a repository on one device (contracts/checkouts.ts,
  // ct-98780): where it stands against origin's default branch, its
  // uncommitted work by session, and the level sweep's state on it, as the
  // device's daemon last reported it (on change only). Keyed by device and path;
  // `workspace` is the repository's team, else the reporter's own.
  checkouts: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    device_id: v.string(),
    path: v.string(),
    // CheckoutReport less repository, device_id and path: drawn as sent.
    report: v.any(),
    hash: v.string(),
    // The device's name as its owner set it, so the page names the machine.
    device_label: v.optional(v.string()),
    reporter_user_id: v.id("users"),
    reported_at: v.number(),
    updated_at: v.number(),
    // Asks a person made from the pipeline page on a stuck checkout (checkouts.ask): contracts/checkouts CheckoutPageAsk.
    // A report never writes them; the page reads them as told while the episode they were made in lasts.
    asks: v.optional(v.array(v.object({
      at: v.number(),
      since: v.number(),
      files: v.number(),
      to: v.union(v.literal("session"), v.literal("finding")),
      conversation_id: v.optional(v.string()),
    }))),
  })
    .index("by_device_path", ["device_id", "path"])
    .index("by_workspace_repository", ["workspace", "repository"]),

  // Who is sending a repository's before-merge deploys and landing them now
  // (repoLeases.ts): a Merge station or `cast ship checkout`, on any machine.
  // One row per repository; a holder renews it while it works, and a row past
  // `expires_at` holds nothing.
  repo_leases: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    token: v.string(),
    holder: v.string(),
    holder_user_id: v.id("users"),
    acquired_at: v.number(),
    expires_at: v.number(),
    // The flow run that holds it, when a station took it: `cast workflow show` reads its place (repoLeases.runPlace).
    holder_run_id: v.optional(v.string()),
    // What the holder said it is doing (`cast repo lease --note`), for whoever reads the line (cast repo leases).
    note: v.optional(v.string()),
    // Who asked while it was held, in the order they asked (repoLeases.ts), a fix for red main (`urgent`) ahead of the
    // rest: each gets it in turn, each with its note, `run_id` naming a station's run. `parked_until`: a holder that
    // parked its place (repoLeases.ts PARK_MS) is away until then, keeping it.
    waiters: v.optional(v.array(v.object({ token: v.string(), holder: v.string(), since: v.number(), seen_at: v.number(), urgent: v.optional(v.boolean()), run_id: v.optional(v.string()), note: v.optional(v.string()), parked_until: v.optional(v.number()) }))),
    // When the holder last proved progress, by its own renewals, and what it was doing (repoLeases.ts STALL_MS).
    progress_at: v.optional(v.number()),
    doing: v.optional(v.string()),
  })
    .index("by_repository", ["repository"])
    .index("by_workspace_repository", ["workspace", "repository"]),

  // One row per grant of a repository's lease (repoLeases.ts): who held it, for which run, how long it waited in line
  // and how long it held. repo_leases keeps only the holder now and its line, so throughput was rebuilt from station
  // timings while 35 runs waited at Merge (ct-111299). `token` finds the open grant at its release and is never shown.
  repo_lease_grants: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    token: v.string(),
    holder: v.string(),
    holder_user_id: v.id("users"),
    run_id: v.optional(v.string()),
    asked_at: v.number(),
    granted_at: v.number(),
    ended_at: v.optional(v.number()),
    // released: its holder gave it back; lapsed: it went unrenewed past its expiry and the next taker got it.
    end: v.optional(v.union(v.literal("released"), v.literal("lapsed"))),
  })
    .index("by_repository_granted", ["repository", "granted_at"])
    .index("by_repository_token", ["repository", "token"])
    .index("by_workspace_granted", ["workspace", "granted_at"]),

  // A repository's drawn face in one workspace (repoIcons.ts): the role icon
  // language, drawn from the repository's name the first time a face asks.
  // `requested_at` holds off the next ask while a drawing runs or after one
  // failed. `accent` is picked at the first ask and the drawing wears it, so
  // the tile keeps its color when the drawing lands.
  repo_icons: defineTable({
    workspace: v.string(),
    repository: v.string(),
    accent: v.optional(roleIconAccentValidator),
    icon: v.optional(roleIconValidator),
    requested_at: v.optional(v.number()),
  }).index("by_workspace_repository", ["workspace", "repository"]),
};
