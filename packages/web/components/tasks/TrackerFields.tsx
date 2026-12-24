import { ExternalLink } from "lucide-react";
import type { ShownTrackerField } from "@codecast/shared/contracts/trackerFields";
import { useLocale, useT } from "../../hooks/useI18n";
import { useTrackerFields } from "../../hooks/useTrackerFields";
import { trackerDateText, trackerNumberText } from "../../lib/trackerFieldFormat";

// The fields a synced task's tracker has that a task does not, read-only, drawn from the tracker's description
// (shared/contracts/trackerFields): one renderer per type, only the fields that hold a value. A new tracker is
// its description and its adapter, never a screen here. A link opens the tracker's own page in a new tab.

const LINK = "inline-flex items-center gap-1 min-w-0 text-sol-text-muted hover:text-sol-cyan transition-colors";

function FieldValue({ shown, locale }: { shown: ShownTrackerField; locale: string }) {
  const { spec, value } = shown;
  switch (spec.type) {
    case "number":
      return <span className="tabular-nums">{trackerNumberText(value.number!, locale)}</span>;
    case "date":
      return <time dateTime={value.date}>{trackerDateText(value.date!, locale)}</time>;
    case "choice":
      return <span className="inline-block max-w-full truncate rounded-full border border-sol-border/40 px-2 py-0 text-meta">{value.text}</span>;
    case "link":
      return value.url ? (
        <a href={value.url} target="_blank" rel="noopener noreferrer" className={LINK} title={value.url}>
          <span className="truncate">{value.text}</span>
          <ExternalLink className="w-3 h-3 flex-shrink-0" aria-hidden />
        </a>
      ) : (
        <span className="truncate">{value.text}</span>
      );
    default:
      return <span className="truncate">{value.text}</span>;
  }
}

/** The rows of a task's property card for its tracker's own fields; nothing for a task with none. */
export function TrackerFields({ task }: { task: { _id?: string; external?: { provider: string } | null } }) {
  const t = useT();
  const locale = useLocale();
  const fields = useTrackerFields(task);
  return (
    <>
      {fields.map((shown) => (
        <div key={shown.spec.key} data-tracker-field={shown.spec.key} className="grid grid-cols-[7rem_1fr] items-center px-4 py-1.5 hover:bg-sol-bg-alt/30 transition-colors">
          <span className="text-xs text-sol-text-dim">{t(shown.spec.label)}</span>
          <span className="flex min-w-0 text-xs text-sol-text-muted">
            <FieldValue shown={shown} locale={locale} />
          </span>
        </div>
      ))}
    </>
  );
}
