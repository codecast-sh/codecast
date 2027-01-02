"use client";
// One change as a row of another object's page (docs/architecture/changes.md CH13): a task's changes, a session's other
// changes, what a commit or a deploy carried. Its glyph, title and state, and under them its id, branch and pull
// request. The whole row opens the change. The state is the shared lifecycle's; until something held says it, the row
// names the change and says nothing of where it stands. How long it has been there, or when it ended, is beside the state.
import { memo } from "react";
import Link from "next/link";
import { entityRoute } from "@codecast/shared/entities";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { useChangeReference } from "../../hooks/useChangeReference";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useLocale } from "../../hooks/useI18n";
import { formatRelativeTimeFor } from "../../lib/conversationFormat";
import { nowTicks } from "../../lib/changes/lifecycle";
import { codeChangeSettledAt } from "../../lib/changes/record";
import { changeVehicle } from "../../lib/changes/reference";
import { VEHICLE_GLYPH } from "../../lib/changes/vehicleGlyph";
import { ChangeChip, ChangeEnd } from "./ChangeChip";
import "./recordRow.css";

function EndedAt({ at }: { at: number }) {
  const locale = useLocale();
  const now = useNowWhen((n) => formatRelativeTimeFor(at, n, locale), 60_000);
  return <time className="chrw-when" dateTime={new Date(at).toISOString()}>{formatRelativeTimeFor(at, now, locale)}</time>;
}

export const RecordRow = memo(function RecordRow({ change, feed = true, repository = false }: {
  change: CodeChangeRow;
  /** Keep the change's own read live, which is what says where an open one stands. */
  feed?: boolean;
  /** Name the repository: the rows around it are of more than one. */
  repository?: boolean;
}) {
  const { at } = useChangeReference(change._id, feed);
  const Glyph = VEHICLE_GLYPH[changeVehicle(change)?.kind ?? "branch"];
  // One time to a row: a landed change still on its way out says how long that has taken.
  const ended = at?.draws === "track" && nowTicks(at.lifecycle.now) ? null : codeChangeSettledAt(change);
  return (
    <Link href={entityRoute("change", change.short_id)!} className="chrw" data-tone={at?.lifecycle.now.tone} data-record-row={change.short_id}>
      <Glyph className="chrw-glyph" aria-hidden />
      <span className="chrw-title">{change.title}</span>
      {at || ended ? (
        <span className="chrw-state">
          {!at ? null : at.draws === "track" ? <ChangeChip lifecycle={at.lifecycle} bare hover={false} /> : <ChangeEnd at={at} words />}
          {ended ? <EndedAt at={ended} /> : null}
        </span>
      ) : null}
      <span className="chrw-meta">
        <span className="chrw-id">{change.short_id}</span>
        {repository && change.repository ? <span className="chrw-repo">{change.repository.split("/").pop()}</span> : null}
        {change.branch ? <span className="chrw-branch">{change.branch}</span> : null}
        {change.pr_number ? <span className="chrw-pr">#{change.pr_number}</span> : null}
      </span>
    </Link>
  );
});

/** Rows past these are not read on their own: a landed change's record says enough, and an old open one opens. */
const READ_LIVE = 6;

/** Changes as rows, in the order given. */
export function RecordRows({ changes, label, large = false }: { changes: ReadonlyArray<CodeChangeRow>; label: string; /** They head their page. */ large?: boolean }) {
  const repositories = new Set(changes.map((c) => c.repository).filter(Boolean));
  return (
    <ul className="chrw-list" data-large={large || undefined} aria-label={label}>
      {changes.map((c, i) => <li key={c._id}><RecordRow change={c} feed={i < READ_LIVE} repository={repositories.size > 1} /></li>)}
    </ul>
  );
}

/** The place of one row whose change is named and not read yet, at the height it will have. */
export function RecordRowPlace({ large = false }: { large?: boolean }) {
  return <div className="chrw-list" data-large={large || undefined} data-record-row-place aria-busy="true"><div className="chrw"><i className="chrw-glyph" /><span className="chrw-title">{"\u00a0"}</span><span className="chrw-meta">{"\u00a0"}</span></div></div>;
}
