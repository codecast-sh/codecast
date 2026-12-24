import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { tActive } from "@codecast/shared/i18n";
import { namesAnotherIssue, type IssueLinkRef } from "@codecast/shared/contracts/issueLinks";
import { IssueLink } from "./IssueLink";

type MarkdownElement = ReactElement<{ node?: { tagName?: string }; children?: ReactNode }>;

/** The words a link shows, whatever they are wrapped in. */
const wordsOf = (children: ReactNode): string =>
  Children.toArray(children).map((c) => (isValidElement(c) ? wordsOf((c as MarkdownElement).props.children) : String(c))).join("");

// Code that is an object's id draws as that object's pill, a link of its own.
// Inside an issue's link it is only words, so it is drawn as plain code.
const plainCode = (children: ReactNode): ReactNode =>
  Children.map(children, (c) => {
    if (!isValidElement(c)) return c;
    const { node, children: inner } = (c as MarkdownElement).props;
    if (node?.tagName === "code") return <code>{inner}</code>;
    return inner == null ? c : cloneElement(c as MarkdownElement, undefined, plainCode(inner));
  });

/**
 * An issue's address inside a message: the tracker's logo and the issue's
 * name, opening the issue in its own tracker. A bare address reads as the
 * issue (`owner/repo#12`); a link the author gave words of their own keeps
 * them, whatever is in them (code, bold, an image), with the logo in front.
 * Words that name some other issue are not kept: the link says what it opens.
 * Nothing is fetched or looked up: the address says all of it.
 */
export function MessageIssueLink({ issue, href, children }: { issue: IssueLinkRef; href: string; children?: ReactNode }) {
  const text = Children.toArray(children).every((c) => !isValidElement(c)) ? wordsOf(children) : null;
  const bare = text !== null && (text === "" || text === href || text === href.replace(/^https:\/\//, ""));
  const named = bare || namesAnotherIssue(text ?? wordsOf(children), issue);
  // A Basecamp to-do or card is named by what it is, a fixed word.
  const label = named ? (issue.provider === "basecamp" ? tActive(issue.label) : issue.label) : text ?? plainCode(children);
  return <IssueLink provider={issue.provider} label={label} url={issue.url} variant="prose" ownWords={!named} />;
}
