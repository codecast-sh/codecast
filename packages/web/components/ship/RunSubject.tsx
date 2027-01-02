"use client";
// What a run is about, in a run's head (docs/architecture/changes.md CH13): the change it is an attempt at, by title and
// id, which opens the change. A run with no change record names its task and opens itself, as it always has.
import Link from "next/link";
import { entityRoute } from "@codecast/shared/entities";
import { useT } from "../../hooks/useI18n";
import "./runSubject.css";

export type RunSubjectFields = { _id?: string; task_short_id?: string | null; task_title?: string | null; change_short_id?: string | null; change_title?: string | null };

/** The Ship panel's head: the change, or the task and the run's own page. */
export function ShipPanelSubject({ run }: { run: RunSubjectFields }) {
  const t = useT();
  if (run.change_short_id) {
    return (
      <Link className="shp-sub shp-change" href={entityRoute("change", run.change_short_id)!} data-run-change={run.change_short_id}>
        <span className="shp-change-title">{run.change_title || run.task_title || run.change_short_id}</span>
        {run.change_title || run.task_title ? <span className="shp-change-id">{run.change_short_id}</span> : null}
      </Link>
    );
  }
  return (
    <>
      {run.task_short_id ? <Link className="shp-task" href={`/tasks/${run.task_short_id}`}>{run.task_short_id}</Link> : null}
      <span className="shp-sub">{run.task_title ?? ""}</span>
      <Link className="shp-link" href={`/workflows/runs/${run._id}`}>{t("Open run")}</Link>
    </>
  );
}

/** A run card's one link beside its title: the change, else the task. */
export function RunSubjectId({ run, className }: { run: RunSubjectFields; className: string }) {
  if (run.change_short_id) return <Link className={className} href={entityRoute("change", run.change_short_id)!} title={run.change_title ?? undefined} data-run-change={run.change_short_id}>{run.change_short_id}</Link>;
  return run.task_short_id ? <Link className={className} href={`/tasks/${run.task_short_id}`}>{run.task_short_id}</Link> : null;
}
