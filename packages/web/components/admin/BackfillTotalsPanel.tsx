"use client";

import { api } from "@codecast/convex/convex/_generated/api";
import { formatDateFullFor } from "@codecast/shared/time";
import { useLocale, useT } from "../../hooks/useI18n";
import { useStoredQuery } from "../../hooks/useStoredQuery";

/** What each stored count means (decisionTeamBackfill, decisionSearchBackfill). One missing here shows under its stored name. */
const LABELS: Record<string, string> = {
  scanned: "Answered decisions read",
  stamped: "Would get a different team",
  set: "Team set where there was none",
  changed: "Team changed to another",
  cleared: "Team removed",
  priority: "Priority cards, left alone",
  team: "In a team afterwards",
  personal: "In no team afterwards",
  pageOpens_set: "Pages opened to a team: team set",
  pageOpens_changed: "Pages opened to a team: team changed",
  pageOpens_cleared: "Pages opened to a team: team removed",
  pageCloses_set: "Pages closed to a team: team set",
  pageCloses_changed: "Pages closed to a team: team changed",
  pageCloses_cleared: "Pages closed to a team: team removed",
  pageCardsPrivate: "Decisions in a private session whose pages would change",
  pagesUnread: "Decisions with too many pages to count",
  inserted: "Search rows added",
  replaced: "Search rows replaced",
  deleted: "Search rows deleted",
  noTeam: "Decisions with no team today",
};
const ORDER = Object.keys(LABELS);
const place = (key: string) => (key in LABELS ? ORDER.indexOf(key) : ORDER.length);

function CountTable({ title, counts, note }: { title: string; counts: Record<string, number>; note?: string }) {
  const t = useT();
  // A stored record comes back in key order; the labels hold the order the job counts in.
  const keys = Object.keys(counts).sort((a, b) => place(a) - place(b));
  return (
    <section className="mb-6">
      <h3 className="mb-1 text-sm font-medium text-sol-text">{title}</h3>
      {keys.length === 0 ? (
        <p className="text-sm text-sol-text-muted">{t("No counts yet.")}</p>
      ) : (
        <table className="w-full text-sm">
          <tbody>
            {keys.map((key) => (
              <tr key={key} className="border-b border-sol-border">
                <th scope="row" className="py-1.5 text-left font-normal text-sol-text-muted">{LABELS[key] ? t(LABELS[key]) : key}</th>
                <td className="py-1.5 text-right tabular-nums text-sol-text">{counts[key].toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {note && <p className="mt-2 text-xs text-sol-text-muted">{note}</p>}
    </section>
  );
}

/** The decision backfills' dry-run totals (decisionBackfillJob.staffTotals). Read only: nothing here starts or repeats a run. */
export function BackfillTotalsPanel() {
  const t = useT();
  const locale = useLocale();
  const { data, error } = useStoredQuery(api.decisionBackfillJob.staffTotals, {});
  if (error) return <p role="alert" className="px-6 py-4 text-sm text-sol-red">{t("Could not load the backfill totals.")}</p>;
  if (data === undefined) return <p className="px-6 py-4 text-sm text-sol-text-muted">{t("Loading…")}</p>;
  if (data === null) return null;
  const { run, pagesNote } = data;
  const facts: [string, string | number][] = run
    ? [
        [t("Status"), run.status],
        [t("Step"), run.step],
        [t("Attempts at this page"), run.attempts ?? 0],
        [t("Started"), formatDateFullFor(run.started_at, locale)],
        [t("Updated"), formatDateFullFor(run.updated_at, locale)],
        ...(run.finished_at ? [[t("Finished"), formatDateFullFor(run.finished_at, locale)] as [string, string]] : []),
      ]
    : [[t("Status"), t("not started")]];
  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-4 text-sol-text">
      <h2 className="mb-3 text-sm font-medium">{run?.name ?? t("Decision backfills, dry run")}</h2>
      <dl className="mb-6 flex flex-wrap gap-x-6 gap-y-2 text-sm">
        {facts.map(([k, value]) => (
          <div key={k}>
            <dt className="text-xs text-sol-text-muted">{k}</dt>
            <dd className="tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {run && <CountTable title={t("Team on answered decisions")} counts={run.team} note={pagesNote} />}
      {run && <CountTable title={t("Search rows")} counts={run.search} />}
    </div>
  );
}
