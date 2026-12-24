import { tActive } from "@codecast/shared/i18n";
import type { IssueLinkRef } from "@codecast/shared/contracts/issueLinks";
import { IssueLink } from "./IssueLink";

/**
 * An issue's address inside a message: the tracker's logo and the issue's
 * name, opening the issue in its own tracker. A bare address reads as the
 * issue (`owner/repo#12`); a link the author gave words of their own keeps
 * them, with the logo in front. Nothing is fetched or looked up: the address
 * says all of it.
 */
export function MessageIssueLink({ issue, href, text }: { issue: IssueLinkRef; href: string; text: string }) {
  const named = !!text && text !== href;
  // A Basecamp to-do or card is named by what it is, a fixed word.
  const label = named ? text : issue.provider === "basecamp" ? tActive(issue.label) : issue.label;
  return <IssueLink provider={issue.provider} label={label} url={issue.url} />;
}
