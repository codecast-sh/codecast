"use client";
// The changes a sharing choice leaves with the team, listed where the choice is made (docs/architecture/changes.md CH14,
// rule 14): making sessions private never takes back a change they made with it. It says nothing when there are none.
import { useCallback, useMemo, useRef, useState } from "react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { useT } from "../../hooks/useI18n";
import { useStayingChanges, useTeamStayingChanges, type StayingChanges } from "../../hooks/useStayingChanges";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { hideLedger, stayingLines } from "../consequential/changeLedgers";
import { SwitchReview } from "../consequential/ConsequentialSwitch";

/** How long the changes may take before the panel says they are not read yet. */
const READ_MS = 400;

function StayList({ changes, unread }: { changes: ReadonlyArray<CodeChangeRow>; unread: boolean }) {
  const t = useT();
  if (!changes.length && !unread) return null;
  return (
    <div className="rounded-md border border-sol-border/50 px-3 py-2 text-xs" data-changes-stay={changes.length}>
      <p className="text-sol-orange">{t("Changes that stay with the team")}</p>
      <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-sol-text-muted">
        {stayingLines(changes, t).map((line) => <li key={line} className="truncate" title={line}>{line}</li>)}
        {unread ? <li>{t("Not all read yet")}</li> : null}
      </ul>
    </div>
  );
}

/** Reads one session's staying changes. Draws nothing. */
function OfSession({ id, onSays }: { id: string; onSays: (id: string, said: StayingChanges) => void }) {
  const { stay, read, none, slow } = useStayingChanges(id, READ_MS);
  useWatchEffect(() => onSays(id, { stay, read, none, slow }), [id, stay, read, none, slow, onSays]);
  return null;
}

/** What these sessions leave with a team when each is kept private. */
export function SessionsChangesStay({ ids }: { ids: ReadonlyArray<string> }) {
  const [said, setSaid] = useState<Readonly<Record<string, StayingChanges>>>({});
  const says = useCallback((id: string, s: StayingChanges) => setSaid((prev) => ({ ...prev, [id]: s })), []);
  const stay = useMemo(() => [...new Map(ids.flatMap((id) => (said[id]?.stay ?? []).map((c) => [c._id, c] as const))).values()], [ids, said]);
  return (
    <>
      {ids.map((id) => <OfSession key={id} id={id} onSays={says} />)}
      <StayList changes={stay} unread={ids.some((id) => said[id]?.slow)} />
    </>
  );
}

/** What a repository's sessions leave with a team when none of them is shared with it any more. */
export function RepositoryChangesStay({ teamId, repository }: { teamId: string; repository: string }) {
  const { stay, slow } = useTeamStayingChanges(teamId, READ_MS, repository);
  return <StayList changes={stay} unread={slow} />;
}

/** Lowering a team to Hidden: every session leaves it at once, so its changes are listed first, and with none it is lowered on the press. */
export function HideAllReview({ team, onHide, onClose }: { team: { _id: string; name: string }; onHide: () => void; onClose: () => void }) {
  const t = useT();
  const { stay, read, none, slow } = useTeamStayingChanges(team._id, READ_MS);
  const done = useRef(false);
  const hide = () => {
    if (done.current) return;
    done.current = true;
    onHide();
    onClose();
  };
  useWatchEffect(() => { if (none) hide(); }, [none]);
  if (none || (!stay.length && !slow)) return null;
  return <SwitchReview ledger={hideLedger(team.name, read ? stay : null, t, { all: true })} onClose={onClose} onConfirm={hide} />;
}
