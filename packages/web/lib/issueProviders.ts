// The issue-sync providers as plain data, with no hook, store or browser
// import: lib/trackerLook reads it on the phone too.
import type { AppId } from "@codecast/shared/contracts";
import type { IssueProvider } from "../store/inboxStore";

/** Apps whose sources the issue sync UI hangs off (docs/architecture/issue-sync.md S9). */
export const ISSUE_SYNC_APPS: readonly AppId[] = ["github", "linear", "kaneo", "jira"];

/** How a provider is named in prose. */
export const ISSUE_PROVIDER_NAME = {
  linear: "Linear",
  github: "GitHub",
  kaneo: "Kaneo",
  jira: "Jira",
} as const satisfies Record<IssueProvider, string>;
