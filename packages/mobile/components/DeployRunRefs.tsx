// A GitHub Actions run in a message is the deploy it carried, when codecast
// knows one, and stays what was written otherwise (web: remarkEntityIds and
// EntityAwareLink). Most runs are CI, so the fallback is the common case.
import React from 'react';
import { actionsRunKey } from '@codecast/shared/contracts/deploys';
import { deployRunRefRegex, splitDeployRunRef } from '@codecast/shared/entities';
import { namesAnotherIssue, parseIssueLink } from '@codecast/shared/contracts/issueLinks';
import { EntityPill } from './EntityPill';
import { IssueLink } from './tasks/IssueLink';

/** A run's url: its deploy's pill. A tracker's issue: its link, which keeps the
 *  words a named link was given (`words`, their plain text, is what a screen
 *  reader says for them) unless they name some other issue. Else `link` as it was. */
export function runOrLink(url: string, link: React.ReactElement, key?: string, words?: string): React.ReactElement {
  const issue = parseIssueLink(url);
  if (issue) {
    const own = (link.props as { label?: React.ReactNode }).label;
    const said = words ?? (typeof own === 'string' ? own : '');
    const kept = own != null && !namesAnotherIssue(said, issue);
    return <IssueLink key={key} provider={issue.provider} label={kept ? own : issue.label} words={kept ? words : undefined} url={issue.url} />;
  }
  return actionsRunKey(url) ? <EntityPill key={key} type="deploy" id={url} fallback={link} /> : link;
}

/**
 * Prose naming a run by its bare id ("Deploy 44822506482"): the words go to `words`, and each id becomes its deploy's
 * pill, falling back to the id as written (`asWritten` draws it).
 */
export function pushRunRefs(
  s: string,
  out: React.ReactNode[],
  words: (s: string) => void,
  asWritten: (s: string, key: string) => React.ReactNode,
  kp: string,
): void {
  const run = deployRunRefRegex();
  let at = 0;
  let r: RegExpExecArray | null;
  while ((r = run.exec(s)) !== null) {
    const { text: lead } = splitDeployRunRef(r[1], r[2]);
    words(s.slice(at, r.index) + lead);
    const key = `${kp}run${r.index}`;
    out.push(<EntityPill key={key} type="deploy" id={r[2]} fallback={asWritten(r[0].slice(lead.length), `${key}-`)} />);
    at = r.index + r[0].length;
  }
  if (at < s.length) words(s.slice(at));
}
