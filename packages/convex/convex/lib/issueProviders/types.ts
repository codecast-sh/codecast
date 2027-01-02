// The seam between the sync engine (issueSync.ts) and one issue tracker.
// docs/architecture/issue-sync.md S12.
//
// issueSync.ts owns what a sync means: the loop rule, the conflict policy, the
// one write path. An adapter owns how ONE tracker is spoken to: its API, its
// payload shapes and its webhook signature. The engine calls through
// `adapterFor(provider)` and never branches on a provider id, so a new tracker
// is one adapter and one registry line.
//
// Types only, so every adapter and the engine can import this without a cycle.

import type { Id } from "../../_generated/dataModel";
import type {
  DiffableTask,
  IssueProvider,
  NormalizedComment,
  NormalizedIssue,
  TaskDiff,
} from "../issueMapping";
import type { ConnectionEndpoint } from "../issueEndpoint";
import type { TrackerFieldSpec } from "@codecast/shared/contracts/trackerFields";

/** Which connection a call acts through: the work's team, else the acting user (issueSync.tokenFor's rule). */
export type ProviderScope = {
  teamId?: Id<"teams">;
  userId: Id<"users">;
  /** The container a call is about (a GitHub "owner/repo"); providers that need none ignore it. */
  repo?: string;
};

/** What a provider call needs: the credential, and where it goes when the connection overrides the default. */
export type ProviderConn = {
  token: string;
  /** The account the token belongs to, for a provider that signs in with a pair (Jira Cloud: the email beside the API token). */
  user?: string;
  /** Set only for a connection whose adapter allows one (`customEndpoint`). Never sent to a client. */
  endpoint?: ConnectionEndpoint;
};

/** Where a pull that hit its page cap picks up: GitHub's page number, Linear's cursor. */
export type PullResume = { page?: number; after?: string };

/** One imported container, the fields an adapter reads. */
export type AdapterSource = {
  provider: IssueProvider;
  kind: string;
  external_id: string;
  external_key?: string;
  team_id?: Id<"teams">;
  user_id: Id<"users">;
  /** Completed pulls so far: a provider that reads part of the source each time rotates by it. */
  comment_round?: number;
};

/** The `tasks.external` fields a push reads. */
export type AdapterExternal = {
  provider: IssueProvider;
  id: string;
  identifier: string;
  repo?: string;
  number?: number;
  /** The task is no longer in the provider project we hold it under: nothing is pushed to it. */
  gone?: boolean;
  team_id?: string;
  /** The provider's container id for the issue (a Kaneo project). */
  project_id?: string;
  /** What the provider held per synced field at the last look or push of ours (issue-sync.md S13, S15). */
  seen?: Record<string, string>;
};

/** What `issueSync.taskPushContext` hands a push: our task, in the provider's terms. */
export type TaskPushInfo = {
  /** The task, for a push that must say something to it before the write (what it is about to send). */
  task_id?: Id<"tasks">;
  /** The lease the push holds, when it holds one: a write that must be the newest looks at it right before it goes. */
  lease?: number;
  external: AdapterExternal;
  parent_issue_id?: string | null;
  title: string;
  description: string;
  status: string;
  status_name?: string;
  priority?: string;
  labels: string[];
  assignee_cleared: boolean;
  assignee_emails: string[];
  assignee_login?: string;
};

/** What `issueSync.newTaskPushContext` hands a create. */
export type NewTaskInfo = Omit<TaskPushInfo, "task_id" | "external" | "assignee_cleared" | "status_name"> & {
  parent_issue_id?: string;
};

/** What a push got to Jira before it failed: the fields that landed, with what Jira holds of them now and what they replaced. A push that throws after a write carries this on the error (`landed`), so the engine stamps it and retries the rest. */
export type PushLanded = { fields: string[]; seen?: Record<string, string>; replaced?: Record<string, string> };
export const landedOf = (error: unknown): PushLanded | undefined => (error as { landed?: PushLanded } | null)?.landed;
export function withLanded<E>(error: E, landed: PushLanded): E {
  if (landed.fields.length === 0) return error;
  if (error !== null && typeof error === "object") return Object.assign(error as object, { landed }) as E;
  return Object.assign(new Error(String(error)), { landed }) as E;
}

export type PushOutcome =
  /** The write landed. `refused` lists labels the tracker would not take; the rest of the push stands. */
  | { pushed: true; refused?: { labels: string[]; note: string }; seen?: Record<string, string>; unsent?: string[]; replaced?: Record<string, string> }
  /** Nothing was sent, and why (a reason code the engine returns as `skipped`). `restricted_at` is the time the tracker says the level was set, for a push that found it. */
  | { skipped: string; restricted_at?: number };

/** `then`: the fields still to push once the task is linked (a status no create call can set), scheduled in the step that links. */
export type CreateOutcome = { issue: NormalizedIssue; then?: string[] } | { skipped: string };

/** What a normalizer may be told beyond the payload: GitHub needs the repository, a comment needs its issue. */
export type NormalizeOpts = { repo?: string; issue_id?: string; deleted?: boolean; actor?: string; now?: number };

export type Candidate = { kind: string; external_id: string; external_key?: string; name: string; url?: string };

export type WebhookRequest = {
  rawBody: string;
  /** A request header by name, case-insensitive; null when absent. */
  header: (name: string) => string | null;
  /** The signing secret from the deployment; undefined when it is not configured. */
  secret: string | undefined;
  /** A second secret also accepted while the first is being replaced (lib/previousSecret). */
  previousSecret?: string | null;
  /** Epoch ms, for the replay window; tests pass a fixed one. */
  now?: number;
};

/**
 * A webhook delivery judged. `500` says the deployment is misconfigured (ask
 * the sender to retry), `401` and `400` say the delivery is bad. `payload` is
 * the parsed body, handed on so the route parses once.
 */
export type WebhookVerdict =
  | { ok: true; payload: any }
  | { ok: false; status: 400 | 401 | 500; error: string };

export interface IssueProviderAdapter {
  readonly id: IssueProvider;
  /**
   * May a connection of this provider carry a custom base URL and headers
   * (S11)? Only where the credential is one a person pasted for their own
   * server: an OAuth token or an app installation is valid at one host, so an
   * override could only send it elsewhere.
   */
  readonly customEndpoint: boolean;
  /**
   * The fields this tracker has that a task does not (S14): the one description the screens draw from,
   * shared/contracts/trackerFields. Read-only for now (`editable: false`).
   */
  readonly fields: readonly TrackerFieldSpec[];
  /**
   * Whose clock stamps a read's `remote_updated_at`: the "provider"'s own update time, or "read", the moment
   * we read it (a provider that stamps none, Kaneo). A newer read of the same values moves a row's time only
   * on the provider's clock, so a read-stamped provider's reconcile writes nothing for a task that did not change.
   */
  readonly fieldClock: "provider" | "read";

  /**
   * The provider carries no parent for an issue that we mirror, so a parent set here is ours: a read never moves or clears it
   * (otherwise every read of a sub-task a person nested under another task would take it out again).
   */
  readonly keepsLocalParent?: boolean;

  /**
   * One provider id may be held by tasks of several workspaces (two teams on one Jira site, where an issue can move from
   * one team's project to the other's). A lookup by id then picks the task of the source's workspace, and a source never
   * writes to, or rebinds, a task of another workspace.
   */
  readonly idsSharedAcrossWorkspaces?: boolean;

  /** A description a read replaces is recorded in the task's history with the text it replaced (a push can be refused here, so ours may never have been sent), and so are the labels it sets: the history tells a field a read wrote from one a person did. */
  readonly tracesDescription?: boolean;

  /** The credential for a call, or null when no connection serves it. A refused refresh is thrown. */
  connect(ctx: any, scope: ProviderScope): Promise<ProviderConn | null>;

  normalizeIssue(raw: any, opts?: NormalizeOpts): NormalizedIssue;
  normalizeComment(raw: any, opts?: NormalizeOpts): NormalizedComment;
  /** The fields an inbound issue may write on a task (S3). */
  diff(task: DiffableTask, issue: NormalizedIssue, resolved?: { assignee?: string }): TaskDiff;

  /** Push the named fields of one task to its issue (S5). */
  pushTask(ctx: any, conn: ProviderConn, info: TaskPushInfo, fields: ReadonlySet<string>): Promise<PushOutcome>;
  /** Create the issue for a task born on our side (S1.3 push_new_tasks). */
  createIssue(ctx: any, conn: ProviderConn, source: AdapterSource, info: NewTaskInfo): Promise<CreateOutcome>;
  /** Whether a comment we hold and one the provider gives are one text, when the provider spells what we sent differently (default: equal strings). */
  sameComment?(local: string, remote: string): boolean;
  /** Post a comment on an issue; null when the issue cannot be addressed (no repo, no number), and `restricted_at` (Jira's time of the issue's last change) when it sits under a level the task does not know. */
  pushComment(conn: ProviderConn, ext: AdapterExternal, text: string): Promise<{ id: string; url?: string } | { restricted_at: number } | null>;

  /** Judge one webhook delivery: secret, signature, replay window, body (S6). */
  verifyWebhook(req: WebhookRequest): Promise<WebhookVerdict>;

  /**
   * The reconcile and import fetch (S6): read pages of a source, handing each
   * issue with its comments to `apply` as it arrives, so a page is applied
   * before the next is fetched. Stops at `maxPages` and returns where to
   * resume.
   */
  pull(
    conn: ProviderConn,
    source: AdapterSource,
    opts: { since?: number; resume: PullResume; maxPages: number; /** Hand over the issues alone, and make no request for a comment. */ withoutComments?: boolean },
    apply: (issue: NormalizedIssue, comments: NormalizedComment[]) => Promise<void>,
  ): Promise<{ next?: PullResume; seen?: string[]; wait?: number }>;

  /**
   * After a pull: `seen` is every issue id the board listed when this one run
   * listed all of it, and absent otherwise. A provider whose board does not say
   * when an issue left it (Kaneo) checks the ones it holds that are missing.
   */
  afterPull?(ctx: any, conn: ProviderConn, source: AdapterSource & { _id: Id<"issue_sync_sources"> }, seen?: string[], more?: boolean): Promise<void>;

  /**
   * After an inbound read changed (or confirmed) a task we hold: `task` is the row as it was before,
   * `applied` what the read wrote. Runs inside the same mutation, so it may only schedule.
   */
  afterUpdate?(ctx: any, task: any, issue: NormalizedIssue, applied: TaskDiff, resolved?: { assignee?: string }): Promise<void>;

  /** The part of the task's last note that a push of `pushed` (the fields that went through) leaves standing: a note a read does not clear and no push of its field has replaced. */
  keptNote?(note: string | undefined, pushed: readonly string[]): string | undefined;

  /**
   * How long to wait before pushing the same fields again after this failure, or null to leave the
   * failure on the task. `retries` is how many retries this push has had. Absent: no push is retried.
   */
  pushRetry?(error: unknown, retries: number): number | null;

  /** The containers this connection can import (teams and projects, repos). */
  listCandidates(ctx: any, scope: Pick<ProviderScope, "teamId" | "userId">): Promise<Candidate[]>;

  /** The connection rows a webhook stamps as healthy (issue-sync.md S1.5). */
  healthRows(ctx: any, source: Pick<AdapterSource, "team_id">): Promise<any[]>;
}
