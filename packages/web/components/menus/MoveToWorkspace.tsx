"use client";
// "Move to workspace": Personal and each of the owner's teams, the current one checked. Only on the viewer's own
// session; the server checks the rest. A move that shares it with a team, or leaves changes with one, is reviewed first
// (lib/paletteSessionPicks).
import * as React from "react";
import { Check, Users } from "lucide-react";
import type { InboxSession } from "../../store/inboxStore";
import { sessionPicks } from "../../lib/paletteSessionPicks";
import { useReviewedPick } from "../../hooks/useReviewedPick";
import { CtxItem, CtxMenuClose, CtxSub, CtxSubContent, CtxSubTrigger } from "../ui/context-menu";

export function MoveToWorkspaceSubmenu({ session }: { session: InboxSession }) {
  // One-shot snapshot, like the labels: teams don't churn while a menu is open.
  const picks = React.useMemo(() => sessionPicks("session_workspace", session), [session]);
  const { pick, dialog } = useReviewedPick(React.useContext(CtxMenuClose) ?? undefined);
  if (picks.length === 0) return null;
  return (
    <>
      <CtxSub>
        <CtxSubTrigger icon={Users}>Move to workspace</CtxSubTrigger>
        <CtxSubContent className="min-w-[190px]">
          {picks.map((p) => (
            // Staying open keeps this menu, and the review it owns, mounted.
            <CtxItem key={p.key} icon={p.icon} trailing={p.active ? <Check className="size-3.5 text-sol-cyan" /> : undefined} onSelect={(e) => { if (p.review || p.leaves) e.preventDefault(); pick(p); }}>
              {p.label}
            </CtxItem>
          ))}
        </CtxSubContent>
      </CtxSub>
      {dialog}
    </>
  );
}
