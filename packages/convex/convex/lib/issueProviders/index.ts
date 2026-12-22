// The provider registry: the one place a provider id becomes an adapter.
// docs/architecture/issue-sync.md S12. A new tracker is its adapter file, a
// line here, and its id in issueSyncSchema's validator.

import type { IssueProvider } from "../issueMapping";
import { githubAdapter } from "./github";
import { jiraAdapter } from "./jira";
import { kaneoAdapter } from "./kaneo";
import { linearAdapter } from "./linear";
import type { IssueProviderAdapter } from "./types";

export type { IssueProviderAdapter } from "./types";

// Getters, not values: the import graph has a cycle through this module (an
// adapter imports the connection code, which asks which providers take a custom
// endpoint), and a value read here at load would hit an adapter not yet built.
export const ISSUE_ADAPTERS: Record<IssueProvider, IssueProviderAdapter> = {
  get linear() { return linearAdapter; },
  get github() { return githubAdapter; },
  get kaneo() { return kaneoAdapter; },
  get jira() { return jiraAdapter; },
};

/** The adapter for a provider id. An id nobody registered is a bug, not input, so it throws. */
export function adapterFor(provider: string): IssueProviderAdapter {
  if (!Object.prototype.hasOwnProperty.call(ISSUE_ADAPTERS, provider)) throw new Error(`No issue provider adapter for "${provider}"`);
  return ISSUE_ADAPTERS[provider as IssueProvider];
}
