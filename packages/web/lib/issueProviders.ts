// The issue-sync providers as plain data, with no hook, store or browser
// import: lib/trackerLook reads it on the phone too.
import type { AppId } from "@codecast/shared/contracts";

export type IssueProvider = "linear" | "github" | "kaneo" | "jira";

// The provider twin of a task backed by a Linear or GitHub issue
// (docs/architecture/issue-sync.md S1.1). Server authored: clients never write
// it optimistically, so field protection never has to reconcile it.
export type TaskExternal = {
  provider: IssueProvider;
  id: string;
  /** "LIN-123" or "owner/repo#482". */
  identifier: string;
  url: string;
  number?: number;
  repo?: string;
  team_key?: string;
  source_id?: string;
  remote_updated_at: number;
  synced_at: number;
  /** Provider assignee display when it maps to no codecast user. */
  assignee_label?: string;
  state_name?: string;
  last_error?: string;
  /** A Jira security level hides the issue: edits stay in Codecast (S15). */
  restricted?: boolean;
};

/** S1.2: a comment pulled from, or pushed to, the provider. `not_sent` marks one that has no provider id and never goes, `not_sent_why` says why. */
export type TaskCommentExternal = { provider: IssueProvider; id?: string; url?: string; author?: string; not_sent?: boolean; not_sent_why?: "restricted" | "elsewhere" | "unsynced" | "failed" };

/** Apps whose sources the issue sync UI hangs off (docs/architecture/issue-sync.md S9). */
export const ISSUE_SYNC_APPS: readonly AppId[] = ["github", "linear", "kaneo", "jira"];

/** How a provider is named in prose. */
export const ISSUE_PROVIDER_NAME = {
  linear: "Linear",
  github: "GitHub",
  kaneo: "Kaneo",
  jira: "Jira",
} as const satisfies Record<IssueProvider, string>;
