"use client";
// The Shipping column's rows for changes no card stands for (docs/architecture/changes.md CH4, lib/deploys/shippingChanges):
// open, with no run taking them and no pull request open for them. Those nobody moved in a week sit in its Quiet fold.
// They are the changes list's rows, read as it reads them: until its read of where they stand is in, a row says so.
import { useMemo, useState } from "react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { useChangeListReads } from "../../hooks/useChangeListReads";
import { useChangePeople } from "../../hooks/useChangePeople";
import { useChangesOf, type ChangeShipping, type RepoChange } from "../../hooks/useChangesOf";
import { useChangeStandings } from "../../hooks/useCodeChanges";
import { useCheckouts } from "../../hooks/useSyncCheckouts";
import { useT } from "../../hooks/useI18n";
import { wantsStanding } from "../../lib/changes/listGroups";
import { activeWorkspaceKeyOf, type StrictWorkspaceKey } from "../../lib/workspaceScope";
import { useInboxStore } from "../../store/inboxStore";
import { ChangeListFeeds } from "../changes/ChangeListFeeds";
import { More } from "../changes/ChangeListGroup";
import { ChangeListRow } from "../changes/ChangeListRow";
import "../changes/changeList.css";
import "./deployChange.css";

/** Rows a list opens with, and adds on each press. */
const SLICE = 25;

type Of = {
  changes: ReadonlyArray<CodeChangeRow>;
  workspace: StrictWorkspaceKey | null;
  repositories: ReadonlyArray<string>;
  shipping: ChangeShipping | null;
  now: number;
};

function Rows({ changes, workspace, repositories, shipping, now, label }: Of & { label: string }) {
  const checkouts = useCheckouts(workspace);
  const active = useInboxStore(activeWorkspaceKeyOf);
  const key = workspace ?? (active as StrictWorkspaceKey | null);
  const reads = useChangeListReads();
  const said = key ? reads.standing.get(key) : undefined;
  const standing = useChangeStandings(key, said === "read");
  const { changes: assembled } = useChangesOf({ workspace, repositories, checkouts, targets: undefined, shipping, standing });
  const rows = useMemo(() => {
    const byId = new Map(assembled.flatMap((c) => (c.record ? [[c.record._id, c] as const] : [])));
    return changes.flatMap((c): RepoChange[] => { const row = byId.get(c._id); return row ? [row] : []; });
  }, [assembled, changes]);
  const people = useChangePeople(rows);
  const [limit, setLimit] = useState(SLICE);
  const hidden = rows.length - limit;
  return (
    <div className="chl">
      <ul className="chl-rows" aria-label={label}>
        {rows.slice(0, limit).map((c) => (
          <ChangeListRow key={c.key} change={c} task={people.taskOf(c)} face={people.faceOf(c)} repository={repositories.length > 1} reading={!said && wantsStanding(c, now)} now={now} />
        ))}
      </ul>
      {hidden > 0 ? <More hidden={hidden} onPress={() => setLimit(limit + SLICE)} /> : null}
      <ChangeListFeeds feeds={{ standing: key }} report={reads.report} />
    </div>
  );
}

export function OpenRecords(of: Of) {
  const t = useT();
  if (!of.changes.length) return null;
  return (
    <>
      <li className="dpp-group" data-deploy-open-changes={of.changes.length}>{t("Other open changes")}<span className="dpp-pick-n">{of.changes.length}</span></li>
      <li className="dpp-run dpc-open"><Rows {...of} label={t("Other open changes")} /></li>
    </>
  );
}

export function QuietRecords(of: Of) {
  const t = useT();
  return of.changes.length ? <li className="dpp-run dpc-open" data-deploy-quiet-changes={of.changes.length}><Rows {...of} label={t("Open changes with no movement for 7+ days")} /></li> : null;
}
