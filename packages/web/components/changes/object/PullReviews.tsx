"use client";
// What people's reviews on a change's pull request say (docs/architecture/changes.md CH12): who asked for changes and
// what they asked, in their own words, then who approved it. A name opens the review on GitHub.
import type { CodeChangePull } from "@codecast/shared/contracts/codeChange";
import { useT } from "../../../hooks/useI18n";
import { REVIEW_SAYS, seen } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { STAGE_GLYPH } from "../../../lib/changes/stageGlyph";
import { CollapsibleBody } from "../../CollapsibleBody";
import { MarkdownRenderer } from "../../tools/MarkdownRenderer";
import { When } from "./When";

export function PullReviews({ change }: { change: CodeChangeView }) {
  const t = useT();
  const reviews = seen<CodeChangePull>(change.pr)?.reviews ?? [];
  if (!reviews.length) return null;
  return (
    <ul className="cho-findings" data-change-reviews={reviews.length}>
      {reviews.map((r) => {
        const { words, state } = REVIEW_SAYS[r.state];
        const Glyph = STAGE_GLYPH[state]!;
        return (
          <li key={r._id} data-change-review={r.state}>
            <div className="cho-finding-head">
              <span className="cho-verdict" data-state={state}><Glyph aria-hidden strokeWidth={2.5} />{t(words)}</span>
              {r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.by}</a> : <span>{r.by}</span>}
              <span className="cho-aside"><When at={r.at} /></span>
            </div>
            {r.text ? <CollapsibleBody collapsedHeight={160}><MarkdownRenderer content={r.text} className="cho-prose" /></CollapsibleBody> : null}
          </li>
        );
      })}
    </ul>
  );
}
