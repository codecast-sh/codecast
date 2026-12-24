import { Children, type ReactNode } from "react";
import { tActive } from "@codecast/shared/i18n";
import type { IssueLinkRef } from "@codecast/shared/contracts/issueLinks";
import { IssueLink } from "./IssueLink";

// The words a link was written with, when they are only text: a bare address
// (alone or with its scheme left off) has none of its own.
function asText(children: ReactNode): string | null {
  const parts = Children.toArray(children);
  return parts.every((p) => typeof p === "string" || typeof p === "number") ? parts.join("") : null;
}

/**
 * An issue's address inside a message: the tracker's logo and the issue's
 * name, opening the issue in its own tracker. A bare address reads as the
 * issue (`owner/repo#12`); a link the author gave words of their own keeps
 * them, whatever is in them (code, bold, an image), with the logo in front.
 * Nothing is fetched or looked up: the address says all of it.
 */
export function MessageIssueLink({ issue, href, children }: { issue: IssueLinkRef; href: string; children?: ReactNode }) {
  const text = asText(children);
  const bare = text !== null && (text === "" || text === href || text === href.replace(/^https:\/\//, ""));
  // A Basecamp to-do or card is named by what it is, a fixed word.
  const label = bare ? (issue.provider === "basecamp" ? tActive(issue.label) : issue.label) : children;
  return <IssueLink provider={issue.provider} label={label} url={issue.url} variant="prose" />;
}
