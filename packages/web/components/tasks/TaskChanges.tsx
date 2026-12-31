"use client";
// A task's code changes on its page (docs/architecture/changes.md CH13): one row each, newest first, each opening the
// change, which holds its runs, review, files, pull request and deploys. Runs no change holds are listed under them, so
// an attempt from before changes had records is still one press away.
import { useT } from "../../hooks/useI18n";
import type { TaskChangeView } from "../../hooks/useTaskChangeView";
import { RecordRowPlace, RecordRows } from "../changes/RecordRow";
import { CauseRunList } from "../line/RunReport";

const HEADING = "text-xs font-medium text-sol-text-dim uppercase tracking-wide mb-2 flex items-center gap-1.5";

/** The runs no listed change holds, once the rows stand for the rest. */
function OtherRuns({ view }: { view: TaskChangeView }) {
  const t = useT();
  if (!view.replaces || !view.looseRuns.length) return null;
  return (
    <div className="mt-3" data-task-loose-runs={view.looseRuns.length}>
      <h3 className={HEADING}>{t("Other runs")}</h3>
      <CauseRunList runs={view.looseRuns} newest={view.looseRuns[0].created_at} />
    </div>
  );
}

export function TaskChanges({ view }: { view: TaskChangeView }) {
  const t = useT();
  if (!view.changes.length && !view.pending) return null;
  // A task that only carried a run is its change: the row is the page's head, and needs no heading over it.
  if (view.carrier) {
    return (
      <section className="mb-6" data-task-changes={view.changes.length} data-task-carried>
        {view.changes.length ? <RecordRows changes={view.changes} label={t("Changes")} large /> : <RecordRowPlace large />}
        <OtherRuns view={view} />
      </section>
    );
  }
  return (
    <section className="mb-6" data-task-changes={view.changes.length}>
      <h2 className={HEADING}>
        {t("Changes")}
        {view.changes.length > 1 ? <span className="tabular-nums opacity-70">{view.changes.length}</span> : null}
      </h2>
      {view.changes.length ? <RecordRows changes={view.changes} label={t("Changes")} /> : null}
      {view.pending ? <RecordRowPlace /> : null}
      <OtherRuns view={view} />
    </section>
  );
}
