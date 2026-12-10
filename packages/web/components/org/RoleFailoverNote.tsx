"use client";
// The owner's line when the failover sweep moved a role's standing session off
// a dead host, or found nowhere to move it (convex roleFailover.ts). It sits
// on the standing session itself, in its conversation header (the role page's
// header too) and on its inbox row, and carries the two ways to settle a
// move: Move back, or Keep here, which leaves the session on its new host and
// clears the line. A move back that changes the account the role
// runs and bills under goes through the consequential review first.
import { useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, TriangleAlert, Undo2 } from "lucide-react";
import { moveBackRefusal, roleFailoverBillsUnder, roleFailoverReasonWords, type MoveBackState, type RoleFailover } from "@codecast/shared/contracts/roleFailover";
import { useRoleMoveBack } from "../../hooks/useRoleMoveBack";
import { cn } from "../../lib/utils";
import { OrgButton } from "./OrgButton";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { moveRoleBackLedger } from "../consequential/roleOnline";
import { useInboxStore } from "../../store/inboxStore";
import { windowOrgTree } from "../../store/orgSlice";
import { canEditRole } from "../../lib/scopePage";
import { movedStandingRoleOf, workspaceMachinesHref } from "../../lib/standingFailover";
import type { OrgRole, OrgTree } from "./orgTypes";

type NoteProps = {
  role: { handle: string; name: string };
  failover: RoleFailover;
  viewerId: string | null;
  nameOf: (userId: string) => string;
  /** Absent when the viewer may not move the role. */
  onMoveBack?: () => void;
  /** Keep here; absent when the viewer may not move the role. */
  onKeep?: () => void;
  /** Where the role's workspace lists its machines: the machine names link there. */
  machinesHref?: string;
  className?: string;
};

/** The line wherever the role's standing session shows (the role page, its
 *  inbox row, its conversation header): who may settle it is read off the
 *  tree, the same rule on every surface. */
export function StandingFailoverLine({ role, className }: { role: OrgRole; className?: string }) {
  const tree = useInboxStore((s) => windowOrgTree(s)) as OrgTree | null;
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const f = role.failover;
  if (!f) return null;
  const me = tree?.people.find((p) => p.is_me)?.user_id ?? meId;
  const mayMove = canEditRole(tree, role, meId) || f.from.user_id === me;
  const store = useInboxStore.getState;
  return (
    <RoleFailoverLine
      role={role}
      failover={f}
      viewerId={me}
      nameOf={(id) => tree?.people.find((p) => p.user_id === id)?.name || "a teammate"}
      machinesHref={workspaceMachinesHref(role)}
      className={className}
      {...(mayMove ? { onMoveBack: () => store().moveOrgRoleBack(role._id), onKeep: () => store().keepOrgRoleHere(role._id) } : {})}
    />
  );
}

/** The line in an open conversation's header, when a failover moved this
 *  conversation as a role's standing session. */
export function ConversationFailoverLine({ conversationId, className }: { conversationId: string; className?: string }) {
  const role = useInboxStore((s) => movedStandingRoleOf(windowOrgTree(s) as OrgTree | null, conversationId));
  return role ? <StandingFailoverLine role={role} className={className} /> : null;
}

/** The line as the role page mounts it: whether this viewer can move it back
 *  is read from their machines in the store. */
export function RoleFailoverLine(props: NoteProps) {
  const back = useRoleMoveBack(props.failover);
  return <RoleFailoverNote {...props} back={back} />;
}

/** `back`: what a press would meet (roleMoveBackState). Move back is offered
 *  only to a viewer who can make it: a host they may not use shows who can
 *  instead, and a host still offline shows the button held. */
export function RoleFailoverNote({ role, failover: f, viewerId, nameOf, onMoveBack, onKeep, machinesHref, back, className }: NoteProps & { back: MoveBackState | null }) {
  const [reviewing, setReviewing] = useState(false);
  const stuck = !f.to;
  const tone = stuck ? "var(--sol-red)" : "var(--sol-orange)";
  const under = roleFailoverBillsUnder(f, viewerId, nameOf);
  const backRunner = f.from.user_id === viewerId ? "you" : nameOf(f.from.user_id);
  const press = () => (f.cross_user ? setReviewing(true) : onMoveBack?.());
  const machine = (label: string, cls: string, style: CSSProperties | undefined, data: Record<string, string>): ReactNode => machinesHref
    ? <Link href={machinesHref} title="The machines this workspace's sessions may run on" className={cn(cls, "underline decoration-dotted underline-offset-2 hover:decoration-solid")} style={style} {...data}>{label}</Link>
    : <span className={cls} style={style} {...data}>{label}</span>;
  return (
    // Inside a row the line is its own control: a press on it never opens the row.
    <div onClick={(e) => e.stopPropagation()} className={cn("shrink-0 rounded-lg border px-3 py-2 flex items-center gap-2 text-[12px] min-w-0", className)} data-head-failover={stuck ? "stuck" : "moved"} style={{ borderColor: `color-mix(in srgb, ${tone} 45%, transparent)`, background: `color-mix(in srgb, ${tone} 8%, transparent)`, color: "var(--sol-text-secondary)" }}>
      <TriangleAlert className="w-3.5 h-3.5 shrink-0" style={{ color: tone }} />
      <b className="shrink-0 font-semibold" style={{ color: tone }}>{stuck ? "Stuck" : "Moved"}</b>
      <span className="min-w-0 flex-1 flex items-center gap-1.5 truncate">
        {machine(f.from.label, "truncate", undefined, { "data-failover-from": "" })}
        {back === "offline" && <span className="shrink-0 text-meta px-1.5 h-[16px] inline-flex items-center rounded-md" style={{ background: "color-mix(in srgb, var(--sol-red) 14%, transparent)", color: "var(--sol-red)" }} data-failover-from-offline>offline</span>}
        {f.to && <><ArrowRight className="w-3 h-3 shrink-0" style={{ color: "var(--sol-text-dim)" }} />{machine(f.to.label, "truncate font-medium", { color: "var(--sol-text)" }, { "data-failover-to": "" })}</>}
        <span className="shrink-0" style={{ color: "var(--sol-text-dim)" }}>·</span>
        <span className="truncate" style={{ color: "var(--sol-text-muted)" }}>{roleFailoverReasonWords(f.reason)}</span>
        {stuck && <><span className="shrink-0" style={{ color: "var(--sol-text-dim)" }}>·</span><span className="truncate" style={{ color: "var(--sol-text-muted)" }}>no always-on machine</span></>}
        {under && <><span className="shrink-0" style={{ color: "var(--sol-text-dim)" }}>·</span><span className="shrink-0 font-medium" style={{ color: "var(--sol-orange)" }} data-failover-bills>bills under {under}</span></>}
      </span>
      {f.to && onMoveBack && back === "not_yours" && <span className="shrink-0 truncate max-w-[40%]" style={{ color: "var(--sol-text-dim)" }} data-failover-back-who>{moveBackRefusal(f, back, nameOf)}</span>}
      {f.to && onMoveBack && (back === "ok" || back === "offline") && (
        <OrgButton size="sm" onClick={press} disabled={back === "offline"} title={back === "offline" ? moveBackRefusal(f, back, nameOf) : undefined} data-failover-back={back}><Undo2 className="w-3 h-3" /> Move back to {f.from.label}</OrgButton>
      )}
      {f.to && onKeep && <OrgButton size="sm" onClick={onKeep} data-failover-keep><Check className="w-3 h-3" /> Keep here</OrgButton>}
      {reviewing && f.to && onMoveBack && (
        <SwitchReview
          ledger={moveRoleBackLedger({ handle: role.handle, name: role.name, here: f.to.label, there: f.from.label, runner: backRunner })}
          onClose={() => setReviewing(false)}
          onConfirm={() => { setReviewing(false); onMoveBack(); }}
        />
      )}
    </div>
  );
}
