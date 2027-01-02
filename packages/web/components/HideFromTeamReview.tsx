"use client";
// Hiding a session from its team, or moving it to another workspace (docs/architecture/changes.md CH14, rule 14): the
// changes it made with the team stay with the team, so where it has any the review lists them first. A session with none
// is hidden or moved at once. Mount it on the press, where closing a menu does not take it down; it goes away through
// `onClose`.
import { useRef } from "react";
import { hideFromTeam, moveSession, type WorkspaceMove } from "../hooks/useTeamShareActions";
import { useT } from "../hooks/useI18n";
import { useStayingChanges } from "../hooks/useStayingChanges";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { hideLedger } from "./consequential/changeLedgers";
import { SwitchReview, type SwitchLedger } from "./consequential/ConsequentialSwitch";

/** How long the changes may take to be read before the review opens without them: hiding never waits on a slow line. */
const READ_MS = 400;

type Titled = Record<string, { title?: string | null } | undefined>;

/** `move`: the press moves it there instead. `gains`: the review of who that lets in, asked even when nothing stays behind. `act`: what the press writes, where that is more than the hide. */
export function HideFromTeamReview({ conversationId, move, gains, act, onClose }: { conversationId: string; move?: WorkspaceMove; gains?: SwitchLedger | null; act?: () => void; onClose: () => void }) {
  const t = useT();
  const { stay, read, none, slow } = useStayingChanges(conversationId, READ_MS, move?.teamId ?? null);
  const title = useInboxStore((s) => (s.sessions as Titled)[conversationId]?.title ?? (s.conversations as Titled)[conversationId]?.title ?? "");
  const done = useRef(false);
  const go = () => {
    if (done.current) return;
    done.current = true;
    if (act) act();
    else if (move) moveSession(conversationId, move);
    else hideFromTeam(conversationId);
    onClose();
  };
  useWatchEffect(() => { if (none && !gains) go(); }, [none]);
  if (none ? !gains : !stay.length && !slow) return null;
  const leaves = none ? null : hideLedger(title, read ? stay : null, t, move ? { move: move.name } : undefined);
  return <SwitchReview ledger={gains ? { ...gains, rows: [...gains.rows, ...(leaves?.rows.slice(1) ?? [])] } : leaves!} onClose={onClose} onConfirm={go} />;
}
