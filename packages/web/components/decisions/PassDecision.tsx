"use client";

import { useMemo, useRef, useState } from "react";
import { ArrowUp, Users } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { sessionWorkspaceOf, workspaceChoices } from "../../lib/sessionWorkspace";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useHandoffParty } from "../../hooks/useHandoffParty";
import { moveSession, type WorkspaceMove } from "../../hooks/useTeamShareActions";
import { HideFromTeamReview } from "../HideFromTeamReview";
import { FilterOptionList } from "../FilterDropdown";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { modernButton } from "../ui/modernLook";

// A key of a "move the session" row, apart from every person's and role's id.
const MOVE = "move:";
const cardOf = (s: any, id: string) => s.sessionDecisions[id] ?? s.decisionDetails[id]?.decision;

type Step = { kind: "pick" } | { kind: "note"; to: { kind: "user" | "role"; id: string; label: string } } | { kind: "escalate" };

// Hand an open question to someone else: a teammate (it moves to their queue)
// or a role (it is woken on it and may answer), with an optional note for
// them. Escalate sits beside it: up to the owner's manager, else the admins,
// with a note it cannot go without. People and roles come from the one list
// every picker shares, for the card's own workspace (useHandoffParty); the
// current holder is left out.
//
// A card of a private session has no team, so nobody can take it (passCore
// refuses everyone, and nobody else can read the session). Its picker offers
// what unblocks the pass instead of an empty list: the workspaces its owner
// can move the session to, the session menu's own "Move to workspace". The
// server restamps the session's cards with the team (restampDecisionTeams),
// and the open picker then lists that team's people.
export function PassDecision({ decisionId, open, onOpenChange, onPassed, keys = true, label = "Pass to…" }: {
  decisionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPassed?: () => void;
  /** Draw the p keycap: only where the surface claims the key. */
  keys?: boolean;
  /** In the surface's own casing ("dismiss" beside it, or "Dismiss"). */
  label?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<Step>({ kind: "pick" });
  const [note, setNote] = useState("");
  const { people, roles, escalateTo: upTo } = useHandoffParty(decisionId, open);
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const holderKey = useInboxStore((s) => cardOf(s, decisionId)?.holder_key);
  const personal = useInboxStore((s) => { const card = cardOf(s, decisionId); return !!card && !card.team_id; });
  const sessionId = useInboxStore((s) => String(cardOf(s, decisionId)?.conversation_id ?? ""));
  // Where the session sits now, as a scalar: the row itself moves on every heartbeat.
  const sessionAt = useInboxStore((s) => {
    const row = open && personal && sessionId ? (s.sessions[sessionId] ?? s.conversations[sessionId]) : undefined;
    return row ? sessionWorkspaceOf(row as any) ?? "" : undefined;
  });
  const teamsRef = useInboxStore((s) => s.teams);
  const passDecision = useInboxStore((s) => s.passDecision);
  const escalateDecision = useInboxStore((s) => s.escalateDecision);
  const [leaving, setLeaving] = useState<WorkspaceMove | null>(null);

  const takers = useMemo(() => [
    ...people.filter((p) => p.key !== meId && holderKey !== `user:${p.key}`).map((p) => ({ ...p, section: "People" })),
    ...roles.filter((r) => holderKey !== `role:${r.key}`).map((r) => ({ ...r, label: `${r.label} ${r.hint ?? ""}`.trim() })),
  ], [people, roles, meId, holderKey]);
  // The teams a private session's owner can move it to (null for anyone else's session).
  const moves = useMemo(() => {
    if (sessionAt === undefined) return [];
    const s = useInboxStore.getState();
    const row = s.sessions[sessionId] ?? s.conversations[sessionId];
    return (row ? workspaceChoices(row as any, teamsRef as any, meId) ?? [] : []).filter((c) => c.teamId);
  }, [sessionAt, sessionId, teamsRef, meId]);
  const moving = takers.length === 0 && moves.length > 0;
  const options = useMemo(() => (moving
    ? moves.map((c) => ({ key: `${MOVE}${c.teamId}`, label: c.name, icon: Users, section: "Private session · move to" }))
    : takers), [moving, moves, takers]);
  const movedTo = moving ? moves.find((c) => c.current) : undefined;
  const roleIds = useMemo(() => new Set(roles.map((r) => r.key)), [roles]);

  const setOpen = (next: boolean, at: Step = { kind: "pick" }) => {
    setStep(at);
    setNote("");
    onOpenChange(next);
  };

  // The review of a move is drawn outside the picker, and its presses and its Escape are its own.
  const listens = open && !leaving;
  useWatchEffect(() => {
    if (!listens) return;
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc, true);
    return () => { document.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc, true); };
  }, [listens, onOpenChange]);

  const pick = (key: string) => {
    const option = options.find((o) => o.key === key);
    if (key.startsWith(MOVE)) {
      const teamId = key.slice(MOVE.length);
      // Stays open: the team's people take the rows' place once the card is restamped.
      const to = { teamId, name: option?.label ?? "the team" };
      if (teamId === movedTo?.teamId) return;
      // From one team to another: the first keeps the changes the session made with it, so they are listed first.
      if (sessionAt) setLeaving(to);
      else moveSession(sessionId, to);
      return;
    }
    setStep({ kind: "note", to: { kind: roleIds.has(key) ? "role" : "user", id: key, label: option?.label ?? "them" } });
  };
  const send = () => {
    if (step.kind === "note") passDecision(decisionId, { kind: step.to.kind, id: step.to.id }, note);
    else if (step.kind === "escalate") {
      if (!note.trim()) return;
      escalateDecision(decisionId, note);
    } else return;
    setOpen(false);
    onPassed?.();
  };
  const escalating = step.kind === "escalate";
  const canSend = step.kind === "note" || (escalating && !!note.trim() && upTo.length > 0);

  return (
    <div ref={ref} className="relative flex items-center gap-3">
      {leaving ? <HideFromTeamReview conversationId={sessionId} move={leaving} onClose={() => setLeaving(null)} /> : null}
      <button onClick={() => (open && !escalating ? setOpen(false) : setOpen(true))} className="flex items-center gap-1.5 hover:text-sol-text transition-colors" aria-expanded={open && !escalating}>
        {keys && <KeyCap size="xs">p</KeyCap>}<span>{label}</span>
      </button>
      <button onClick={() => (open && escalating ? setOpen(false) : setOpen(true, { kind: "escalate" }))} className="flex items-center gap-1 hover:text-sol-orange transition-colors" aria-expanded={open && escalating} data-decision-escalate>
        <ArrowUp className="w-3 h-3" aria-hidden /><span>{/^[a-z]/.test(label) ? "escalate" : "Escalate"}</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 mb-1 w-max min-w-[15rem] max-w-[22rem] bg-sol-bg border border-sol-border rounded-lg shadow-xl z-[250] py-1 max-h-80 overflow-y-auto">
          {step.kind === "pick" ? (
            <FilterOptionList options={options} value={movedTo ? `${MOVE}${movedTo.teamId}` : ""} onChange={pick} searchable={!moving} />
          ) : (
            <form className="flex flex-col gap-2 p-2" onSubmit={(e) => { e.preventDefault(); send(); }} data-decision-handoff-form={step.kind}>
              <div className="flex items-center gap-1.5 text-meta text-sol-text-dim">
                <span className={escalating ? "text-sol-orange" : ""}>{escalating ? "Escalate to" : "Pass to"}</span>
                <span className="text-sol-text truncate">{escalating ? (upTo.join(", ") || "nobody above you") : step.to.label}</span>
              </div>
              <textarea
                autoFocus
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
                rows={3}
                placeholder={escalating ? "Why it goes up" : "Note for them (optional)"}
                aria-label={escalating ? "Why it goes up" : "Note"}
                className="w-full resize-none rounded border border-sol-border bg-sol-bg-alt px-2 py-1.5 text-[12px] text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-blue"
              />
              <div className="flex items-center justify-end gap-2 text-meta">
                <button type="button" onClick={() => (escalating ? setOpen(false) : setStep({ kind: "pick" }))} className={`text-sol-text-dim hover:text-sol-text ${modernButton({ variant: "ghost", size: "sm" })}`}>{escalating ? "Cancel" : "Back"}</button>
                <button type="submit" disabled={!canSend} className={`flex items-center gap-1.5 px-2 py-1 rounded border ${escalating ? "border-sol-orange/40 text-sol-orange" : "border-sol-blue/40 text-sol-blue"} disabled:opacity-40 ${modernButton({ variant: "soft", tone: escalating ? "orange" : "blue", size: "sm" })}`}>
                  {escalating ? "Escalate" : "Pass"}<KeyCap size="xs">↵</KeyCap>
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
