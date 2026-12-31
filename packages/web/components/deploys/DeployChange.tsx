"use client";
// A change as the Deploys page names it (docs/architecture/changes.md CH4, CH13): a Shipping card's title and track, an
// open pull request's title, and a row of what a deploy carried. Each opens the change when a record holds it; a run or
// a pull request with none keeps the page it opened before.
import type { ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import type { Lifecycle } from "@codecast/shared/changeLifecycle";
import { entityRoute } from "@codecast/shared/entities";
import { useT } from "../../hooks/useI18n";
import { NO_CHANGE, runName, type NamedRun } from "../../lib/deploys/changeRows";
import type { BoardRow } from "../../lib/deploys/board";
import { ChangeChip } from "../changes/ChangeChip";
import "./deployChange.css";

/** A Shipping card's title. */
export function RunTitle({ run }: { run: NamedRun }) {
  const t = useT();
  const title = runName(run) ?? t("A change");
  const href = run.change_short_id ? entityRoute("change", run.change_short_id) : run.task_short_id ? `/tasks/${run.task_short_id}` : null;
  return href ? <Link className="dpp-run-title" href={href} data-run-opens={run.change_short_id ?? run.task_short_id}>{title}</Link> : <span className="dpp-run-title">{title}</span>;
}

/** The change's own track and word on a Shipping card. `href`: what its word waits on, where the reader acts. */
export function RecordTrack({ lifecycle, href, detail }: { lifecycle: Lifecycle; href?: string | null; detail?: ReactNode }) {
  return (
    <div className="dpc-track" data-deploy-change-track={lifecycle.now.stage}>
      <ChangeChip lifecycle={lifecycle} bare hover={false} links={href ? { href } : undefined} className="dpc-chip" />
      {detail}
    </div>
  );
}

/** One change a deploy carried, or the commits in none, which open in place under it. */
export function CarriedChangeRow({ row, open = false, onToggle }: { row: BoardRow; open?: boolean; onToggle?: () => void }) {
  const t = useT();
  if (!row.change) {
    const count = { count: row.commits ?? 0 };
    return (
      <span className="dpp-row-main">
        <button type="button" className="dpc-loose" aria-expanded={open} onClick={onToggle} data-deploy-loose={row.key}>
          {row.key === NO_CHANGE ? t("{count, plural, one {# commit} other {# commits}} not in a change", count) : t("{count, plural, one {# commit} other {# commits}}", count)}
          <ChevronRight className="dpp-chev" aria-hidden />
        </button>
      </span>
    );
  }
  return (
    <Link className="dpp-row-main dpc-row" href={entityRoute("change", row.change)!} data-deploy-change={row.change}>
      {row.label ?? row.change}{row.label ? <span className="dpc-id">{row.change}</span> : null}
    </Link>
  );
}
