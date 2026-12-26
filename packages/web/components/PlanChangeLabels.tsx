"use client";
// What kind of change a block of a plan has when its words do not say (lib/planUnitLabels), as a row of small labels under the
// block in the Changes view, and the plan's title when that changed. A link's target or a code block's language is shown old
// and new where it is short. The words go through useT; the values (targets, languages, titles) are data and show as they are.
import type { ReactNode } from "react";
import { useT } from "../hooks/useI18n";
import type { ChangeLabel, ChangeLabelName } from "../lib/planRoundDiff";
import type { TitleChange } from "../lib/planChanges";

/** At most this many labels sit under one block: a block that changed in more ways than this is a rewrite the words show. */
const MOST_LABELS = 3;

function labelText(t: ReturnType<typeof useT>, name: ChangeLabelName): string {
  switch (name) {
    case "Type": return t("Type");
    case "Level": return t("Level");
    case "Language": return t("Language");
    case "Link": return t("Link");
    case "Image": return t("Image");
    case "Checkbox": return t("Checkbox");
    case "Formatting": return t("Formatting");
    case "Line break": return t("Line break");
    case "List type": return t("List type");
    case "Numbering": return t("Numbering");
    case "Nesting": return t("Nesting");
    case "Alignment": return t("Alignment");
    case "Footnote": return t("Footnote");
    case "HTML": return t("HTML");
    case "Indentation": return t("Indentation");
    case "Lines": return t("Lines");
    case "Whitespace": return t("Whitespace");
    case "Rewritten": return t("Rewritten");
    default: return t("Other");
  }
}

function Values({ was, now }: { was?: string; now?: string }): ReactNode {
  if (!was && !now) return null;
  return (
    <span className="plan-label-values">
      {was ? <s className="plan-label-was">{was}</s> : null}
      {was && now ? <span aria-hidden>{"\u2192"}</span> : null}
      {now ? <span className="plan-label-now">{now}</span> : null}
    </span>
  );
}

export function ChangeLabels({ labels }: { labels: readonly ChangeLabel[] }) {
  const t = useT();
  return (
    <div className="plan-change-labels" data-change-labels="">
      {labels.slice(0, MOST_LABELS).map((l) => (
        <span key={l.name} className="plan-change-label" data-change-label={l.name}>
          {labelText(t, l.name)}
          <Values was={l.was} now={l.now} />
        </span>
      ))}
    </div>
  );
}

/** The plan's title, old and new, first in the view when it changed. */
export function TitleChangeRow({ title }: { title: TitleChange }) {
  const t = useT();
  return (
    <div className="plan-change-labels plan-title-change" data-diff-title="">
      <span className="plan-change-label" data-change-label="Title">{t("Title")}<Values was={title.was} now={title.now} /></span>
    </div>
  );
}
