"use client";
// The role page's Settings tab (docs/architecture/scopes-and-feed.md F3;
// org-roles-standing.md T4, T6): the area editor with overlap warnings, who
// the role reports to, the switch (Starts work on its own) with the limits
// behind a disclosure (org-staffing.md S23), where it runs, and the channels
// it follows. Pause and retire are the page header's menu. Every edit is a store action that paints in the same
// tick and rides dispatch to the orgRoles mutation.
import { useCallback, useMemo, useState } from "react";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import Link from "next/link";
import { ArrowRight, TriangleAlert, Hash, MessageSquare, X } from "lucide-react";
import { describeLimitRecovery, nextPressuredReset, switchTargets, switchUsagePercent } from "@codecast/shared/contracts";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { Avatar } from "../../tasks/TaskCommentStream";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../../../store/inboxStore";
import { useSettingsData } from "../../../hooks/useSyncSettings";
import { useStoredQuery } from "../../../hooks/useStoredQuery";
import { useWorkflows } from "../../../hooks/useSyncWorkflows";
import { lineOptions } from "./lineBoard";
import { lineSlugOf } from "@codecast/shared/contracts/orgProposal";
import { DAILY_CAP_KEYS } from "@codecast/shared/contracts/orgCapacity";
import { useLineForks } from "../../../hooks/useLineForks";
import { lineSettingsHref } from "../../../lib/lineSettings";
import { flowHref } from "../../../lib/line/lineWorkspaceUrl";
import { goalsOnlyFor, lineIntentEchoed, rolePeopleOnTree, type OrgIntent, type OrgUpdateRoleInput } from "../../../store/orgSlice";
import { SelectBox } from "../../ui/select-box";
import { roleManagers } from "@codecast/shared/contracts/orgLead";
import { roleManagerAllowed } from "../../../store/orgRoleManagers";
import { ManagerChips } from "../PersonProfile";
import { usePersonHref } from "../../../hooks/usePersonHref";
import { GatedScopeEditor, InlineEdit } from "./ScopeEditors";
import { type OrgParentRef, type OrgRole, type OrgTree } from "../orgTypes";
import { type RoleCaps, type RoleCounters, type ScopeOverlap } from "./scopeTypes";
import { AUTONOMY_LABEL, autonomyOn, autonomySentence, trustForSwitch } from "@codecast/shared/contracts/roleAutonomy";
import { ROLE_STAYS_LABEL, roleMoveWhy, type RoleMove } from "@codecast/shared/contracts/roleFailover";
import { formatDateSmart } from "@codecast/shared/time";
import { isHeadOfPeopleRole } from "../orgStaffingTypes";
import { useRootAgent } from "../../../hooks/useSyncAnchors";
import { SlackConnect } from "../../anchor/SlackConnect";
import { OrgObjectLink } from "../company/OrgObjectLink";
import { ConsequentialSwitch } from "../../consequential/ConsequentialSwitch";
import { roleAutonomyLedger } from "../../consequential/ledgers";
import { hireLeewayLedger } from "../../consequential/roleOnline";
import { useRunCost } from "../../consequential/useRunCost";
import { RoleFaces } from "./RoleFaces";
import { HandingOverSection, MergeStepSwitch, SplitRoleSection, SuccessionSection } from "./RoleHandoffSections";

const NO_INTENTS: OrgIntent[] = [];

const api = _api as any;

/** A switch whose on position costs something: the ConsequentialSwitch trigger, green when on.
 *  `plain`: a switch that flips at once, with no review to open. */
function PillSwitch({ on, label, press, reviewing, disabled, data, plain }: { on: boolean; label: string; press: () => void; reviewing: boolean; disabled: boolean; data: Record<string, string>; plain?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      aria-haspopup={on || plain ? undefined : "dialog"}
      aria-expanded={on || plain ? undefined : reviewing}
      disabled={disabled}
      onClick={press}
      {...data}
      className="inline-flex items-center gap-2.5 rounded-full pl-1 pr-3 h-8 border transition-colors disabled:cursor-default disabled:opacity-60"
      style={{ borderColor: on ? "var(--sol-green)" : "color-mix(in srgb, var(--sol-border) 45%, transparent)", background: on ? "color-mix(in srgb, var(--sol-green) 10%, transparent)" : undefined }}
    >
      <span className="relative inline-block w-9 h-5 rounded-full transition-colors" style={{ background: on ? "var(--sol-green)" : "color-mix(in srgb, var(--sol-text-dim) 35%, transparent)" }}>
        <span className="absolute top-0.5 w-4 h-4 rounded-full transition-[left]" style={{ left: on ? 18 : 2, background: "var(--sol-bg)" }} />
      </span>
      <span className="text-[12.5px] font-semibold" style={{ color: on ? "var(--sol-green)" : "var(--sol-text-muted)" }}>{on ? "On" : "Off"}</span>
    </button>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border px-4 py-3.5" style={{ borderColor: "color-mix(in srgb, var(--sol-border) 28%, transparent)", background: "var(--sol-card)" }}>
      <h3 className="text-mark font-semibold uppercase tracking-[0.08em]" style={{ color: "var(--sol-text-dim)" }}>{title}</h3>
      {hint && <p className="mt-0.5 text-meta" style={{ color: "var(--sol-text-dim)" }}>{hint}</p>}
      <div className="mt-2.5">{children}</div>
    </section>
  );
}

export function OverlapWarning({ overlaps, projectName, planName }: { overlaps: ScopeOverlap[]; projectName: (id: string) => string; planName: (id: string) => string }) {
  if (overlaps.length === 0) return null;
  return (
    <div className="mt-2.5 rounded-lg px-3 py-2 border flex items-start gap-2" style={{ borderColor: "color-mix(in srgb, var(--sol-yellow) 40%, transparent)", background: "color-mix(in srgb, var(--sol-yellow) 7%, transparent)" }}>
      <TriangleAlert className="w-3.5 h-3.5 shrink-0 mt-[2px]" style={{ color: "var(--sol-yellow)" }} />
      <div className="text-[12px] min-w-0" style={{ color: "var(--sol-text-secondary)" }}>
        {overlaps.map((o) => (
          <p key={o.role_id} className="truncate">
            <OrgObjectLink kind="role" objRef={o.short_id} className="font-medium hover:underline" style={{ color: "var(--sol-text)" }}>{o.name}</OrgObjectLink>
            <span style={{ color: "var(--sol-text-dim)" }}> @{o.handle}</span> also looks after {[...o.project_ids.map(projectName), ...o.plan_ids.map(planName)].join(", ")}.
          </p>
        ))}
      </div>
    </div>
  );
}

type SeatMachine = { device_id: string; label?: string; platform?: string; is_remote: boolean };

/** The seat's account is parked on a usage limit (R7): what codecast does
 *  about it on that machine, in the sentence `cast usage` prints there, and
 *  what a person can do. The roster carries only the viewer's machines, so a
 *  seat on someone else's machine gets the general sentence. */
function SeatLimitNote({ standingId, deviceId, machineLabel }: { standingId: string; deviceId: string | null; machineLabel: string }) {
  const now = useCoarseNow(30_000);
  const { data } = useSettingsData("accountProfiles");
  const device = deviceId ? (data?.devices ?? []).find((d: any) => d.device_id === deviceId) : undefined;
  const what = device
    ? describeLimitRecovery({
        now,
        next_reset: nextPressuredReset(device.profiles.find((p: any) => p.email && p.email === device.active_email)?.usage, now),
        fallbacks: switchTargets(device.profiles, device.active_email, now).map((p: any) => ({ name: p.name, worst: switchUsagePercent(p.usage, now) })),
        recovery: { auto_switch: device.auto_switch, auto_continue: device.auto_continue, mode: device.ask_first ? "ask" : undefined },
      })
    : "Codecast switches the machine to a saved account with room when it may, or continues the session when the limit resets.";
  return (
    <p className="mt-3 rounded-lg border px-3 py-2 text-[12px] leading-relaxed" style={{ borderColor: "color-mix(in srgb, var(--sol-yellow) 40%, transparent)", background: "color-mix(in srgb, var(--sol-yellow) 7%, transparent)", color: "var(--sol-text-secondary)" }} data-seat-limit>
      The account this role runs on has reached a usage limit, so the role waits until it continues. {what} You can also <Link href={`/conversation/${standingId}`} className="underline" style={{ color: "var(--sol-text)" }}>open its session</Link> and move it to another machine from the chip in its header, or add another account on {machineLabel}.
    </p>
  );
}

/** Where its standing session has moved, newest first: from, to, why and when. */
function RoleMoves({ moves, nameOf }: { moves: RoleMove[]; nameOf: (userId: string) => string }) {
  const now = useCoarseNow(60_000);
  return (
    <ul className="mt-3 pt-2.5 border-t space-y-1.5 text-[12px]" style={{ borderColor: "color-mix(in srgb, var(--sol-border) 28%, transparent)" }} data-role-moves={moves.length}>
      {moves.map((m) => (
        <li key={m.at} className="flex items-baseline gap-1.5 min-w-0">
          <span className="truncate" style={{ color: "var(--sol-text-muted)" }}>{m.from.label}</span>
          <ArrowRight className="w-3 h-3 shrink-0 self-center" style={{ color: "var(--sol-text-dim)" }} />
          <span className="truncate" style={{ color: "var(--sol-text)" }}>{m.to.label}</span>
          <span className="truncate" style={{ color: "var(--sol-text-dim)" }}>· {roleMoveWhy(m, nameOf)}</span>
          <span className="ml-auto shrink-0 text-meta" style={{ color: "var(--sol-text-dim)" }}>{formatDateSmart(m.at, now)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Who reports to the role (R6): the people whose goals it keeps. A person
 *  adds or removes themself; an admin of the role anyone in the workspace.
 *  In a team the fact is each person's managers (org-people.md P3), so the
 *  edit paints on their rows in this tick and rides setRolePeople's dispatch
 *  to orgRoles.setReports; a personal role keeps its own list. */
function ReportingPeople({ tree, role, canEdit, onUpdate }: { tree: OrgTree; role: OrgRole; canEdit: boolean; onUpdate: (fields: OrgUpdateRoleInput) => void }) {
  const team = tree.workspace.kind === "team" ? tree.workspace.id : null;
  const ids = team ? rolePeopleOnTree(tree, role._id).map((p) => p.user_id) : role.reports_user_ids ?? [];
  const me = tree.people.find((p) => p.is_me);
  const people = ids.map((id) => tree.people.find((p) => p.user_id === id)).filter((p): p is OrgTree["people"][number] => !!p);
  const bots = new Set(tree.anchors.map((a) => a.bot_user_id));
  const addable = canEdit ? tree.people.filter((p) => !ids.includes(p.user_id) && !bots.has(p.user_id)) : [];
  const set = (next: string[]) => (team ? useInboxStore.getState().setRolePeople(team, role._id, next) : onUpdate({ reports_user_ids: next }));
  // Someone the role already reports up to cannot report to it: the role keeps
  // their goals and they stay its manager, not its report (goalsOnlyFor).
  const goalsOnly = (userId: string) => !!team && goalsOnlyFor(tree, role._id, userId);
  return (
    <Section title="Its people">
      {people.length === 0 && <p className="text-[12px]" style={{ color: "var(--sol-text-dim)" }}>Nobody yet</p>}
      <ul className="flex flex-wrap gap-1.5" data-reporting-people={people.length}>
        {people.map((p) => (
          <li key={p.user_id} className="inline-flex items-center gap-1.5 h-7 pl-1 pr-1.5 rounded-full border text-[12px]" style={{ borderColor: "color-mix(in srgb, var(--sol-border) 40%, transparent)", color: "var(--sol-text)" }}>
            <Avatar name={p.name} image={p.image} size="sm" />{p.name}
            {goalsOnly(p.user_id) && <span className="rounded px-1 text-meta" style={{ background: "color-mix(in srgb, var(--sol-yellow) 14%, transparent)", color: "var(--sol-yellow)" }} title="The role keeps their goals; it reports to them, so they are not its report" data-goals-only>goals only</span>}
            {(canEdit || p.is_me) && (
              <button type="button" onClick={() => set(ids.filter((id) => id !== p.user_id))} aria-label={goalsOnly(p.user_id) ? `The role stops keeping ${p.name}'s goals` : `${p.name} stops reporting to it`} className="inline-flex items-center justify-center w-4 h-4 rounded-full hover:bg-sol-bg-highlight" style={{ color: "var(--sol-text-dim)" }}><X className="w-3 h-3" /></button>
            )}
          </li>
        ))}
      </ul>
      <div className="mt-2.5 flex items-center gap-2 flex-wrap">
        {me && !ids.includes(me.user_id) && (
          <button type="button" onClick={() => set([...ids, me.user_id])} className="h-7 px-3 rounded-md text-[12px] font-semibold" style={{ background: "var(--sol-violet)", color: "var(--sol-bg)" }} data-report-self={goalsOnly(me.user_id) ? "goals" : "report"}>{goalsOnly(me.user_id) ? "Keep my goals" : "Report to it"}</button>
        )}
        {addable.filter((p) => !p.is_me).length > 0 && (
          <SelectBox value="" onChange={(e) => { if (e.target.value) set([...ids, e.target.value]); }} className="text-[12px]" aria-label="Add a person">
            <option value="">Add a person</option>
            {addable.filter((p) => !p.is_me).map((p) => <option key={p.user_id} value={p.user_id}>{goalsOnly(p.user_id) ? `${p.name} · goals only` : p.name}</option>)}
          </SelectBox>
        )}
      </div>
    </Section>
  );
}

export type ScopeSettingsProps = {
  tree: OrgTree;
  role: OrgRole;
  canEdit: boolean;
  overlaps: ScopeOverlap[];
  hostName: string;
  model: string | null;
  /** The standing session, for the machine it runs on and a limit park. */
  standingId: string | null;
  /** Today's counters, already checked against the UTC day by the header. */
  counters: RoleCounters | null;
  /** The record of what changed this role (org-staffing.md S21): it reads
   *  where the role is changed. */
  history?: React.ReactNode;
  /** `opts.leave_sessions` is the person's one edit on a scope that gains refs (R1). */
  onUpdate: (fields: OrgUpdateRoleInput, opts?: { leave_sessions?: boolean }) => void;
};

export function ScopeSettings({ tree, role, canEdit, overlaps, hostName, model, standingId, counters, history, onUpdate }: ScopeSettingsProps) {
  const caps: RoleCaps = role.caps ?? {};
  const [capsDraft, setCapsDraft] = useState<RoleCaps>(caps);
  // The server value moves under the tab (the CLI, another window,
  // the echo after Save): the draft follows it, so Save never offers to write
  // stale numbers back over the change that just landed.
  useWatchEffect(() => { setCapsDraft(caps); }, [caps.hands_per_day, caps.wakes_per_day, caps.tokens_per_day]);
  const capsDirty = DAILY_CAP_KEYS.some((k) => (capsDraft[k] ?? null) !== (caps[k] ?? null));
  // The switch (S23.1): on is direct, off is understand.
  const startsOnItsOwn = autonomyOn(role.trust);
  const runCost = useRunCost(role.scope.project_ids[0] ?? null);
  const isRoot = isHeadOfPeopleRole(role);
  const answersForWorkspace = String(useRootAgent()?.role?._id ?? "") === String(role._id);
  const channels = useInboxStore((s) => (s as any).chatChannels as Record<string, any> | undefined);
  const followed = useMemo(() => (role.follow_channel_ids ?? []).map((id) => ({ id, name: channels?.[id]?.name ?? "a channel" })), [role.follow_channel_ids, channels]);
  // The channels it could follow: this workspace's rooms, never a direct message.
  const followable = useMemo(() => Object.values(channels ?? {})
    .filter((c: any) => c.kind !== "dm" && !(role.follow_channel_ids ?? []).includes(c._id) && (tree.workspace.kind === "team" ? c.team_id === tree.workspace.id : !c.team_id))
    .sort((a: any, b: any) => String(a.name).localeCompare(String(b.name))), [channels, role.follow_channel_ids, tree.workspace]);
  const follow = (channelId: string, on: boolean) => (useInboxStore.getState() as any).followOrgChannel(role.short_id, channelId, on);

  // The line (the-line.md L2). The org tree does not carry the slug, so the
  // tab reads it once per view from orgRoles.line; the store's line intent
  // (setRoleLine) wins until that read echoes the slug, which is when the
  // intent is dropped: the tree cannot settle it on its own.
  const { data: lineRow } = useStoredQuery(api.orgRoles.line, { role_id: role._id });
  const { workflows } = useWorkflows();
  const lineSlug: string = lineSlugOf({ line_workflow_slug: (role as any).line_workflow_slug ?? lineRow?.line_workflow_slug });
  const lineChoices = useMemo(() => lineOptions(workflows, lineSlug), [workflows, lineSlug]);
  // Where "Edit steps" goes: the project whose customized copy the slug
  // is, else the one project in the role's area; with several, the settings
  // page asks which.
  const forks = useLineForks();
  const forkOf = forks.get(lineSlug) ?? null;
  const onlyProject = role.scope.project_ids.length === 1 ? role.scope.project_ids[0] : null;
  const lineProject = forkOf
    ?? (onlyProject ? { _id: onlyProject, short_id: role.scope_names.projects.find((p) => p.id === onlyProject)?.short_id } : null);
  const setRoleLine = useInboxStore((s) => s.setRoleLine);
  const dropOrgIntent = useInboxStore((s) => (s as any).dropOrgIntent as (id: string) => void);
  const orgIntents = useInboxStore((s) => ((s as any).orgIntents ?? NO_INTENTS) as OrgIntent[]);
  const echoedIds = useMemo(() => lineIntentEchoed(orgIntents, role._id, lineRow?.line_workflow_slug).map((i) => i.id).join(","), [orgIntents, role._id, lineRow?.line_workflow_slug]);
  useWatchEffect(() => { for (const id of echoedIds.split(",")) if (id) dropOrgIntent(id); }, [echoedIds]);

  // Where the seat runs (org-roles-run-work.md R7): the standing session's
  // machine. Enrichment, so the tab still says the host without it.
  const machine = useStoredQuery(api.devices.getConversationMachine, standingId ? { conversation_id: standingId } : "skip").data as SeatMachine | null | undefined;
  // A boolean out of the selector: the standing session heartbeats every
  // second, and only a change of this answer may re-render the tab.
  const limitParked = useInboxStore((s) => {
    const row = standingId ? (s.sessions[standingId] as any) : undefined;
    return row?.pending_api_error === true && row?.pending_api_error_kind === "limit";
  });

  const projectName = (id: string) => role.scope_names.projects.find((p) => p.id === id)?.title ?? "a project";
  const planName = (id: string) => role.scope_names.plans.find((p) => p.id === id)?.title ?? "a plan";

  // Every manager, all equal (org-people.md P3); the first is the line the chart draws.
  const setManagers = useInboxStore((s) => s.setOrgRoleManagers);
  const managers = useMemo(() => roleManagers<OrgParentRef>(role), [role]);
  const allowed = useCallback((m: OrgParentRef) => roleManagerAllowed(tree, role._id, m), [tree, role._id]);
  const mayEdit = useCallback(() => canEdit, [canEdit]);
  const self = useMemo<OrgParentRef>(() => ({ kind: "role", role_id: role._id }), [role._id]);
  const hrefOf = usePersonHref();

  return (
    <div className="space-y-3 max-w-[760px]">
      <HandingOverSection tree={tree} role={role} canEdit={canEdit} />
      <Section title="Name" hint="The name people see, and the handle to mention it by.">
        <div className="grid sm:grid-cols-[1fr_220px] gap-3">
          <div>
            <div className="text-meta mb-1" style={{ color: "var(--sol-text-dim)" }}>Name</div>
            <InlineEdit canEdit={canEdit} value={role.name} onSave={(v) => v && onUpdate({ name: v })} className="text-[15px] font-semibold" style={{ color: "var(--sol-text)", fontFamily: "var(--font-serif)" }} />
          </div>
          <div>
            <div className="text-meta mb-1" style={{ color: "var(--sol-text-dim)" }}>Handle</div>
            <InlineEdit canEdit={canEdit} value={role.handle} onSave={(v) => v && onUpdate({ handle: v.replace(/^@/, "") })} className="text-[13px]" style={{ color: "var(--sol-violet)", fontFamily: "var(--font-mono)" }} />
          </div>
        </div>
      </Section>

      <Section title="Faces" hint="Each person chooses which one they see in Settings: the character, or the icon of what it looks after.">
        <RoleFaces role={role} canEdit={canEdit} />
      </Section>

      <Section title="Area" hint={isRoot ? "The projects and plans it looks after. With none picked, the Head of People covers the whole workspace." : "The projects and plans it looks after. Optional: with none picked it has no area of its own, runs its check and answers what it is asked."}>
        <GatedScopeEditor workspace={tree.workspace} role={role} canEdit={canEdit} onChange={(scope, opts) => onUpdate({ scope }, opts)} />
        <OverlapWarning overlaps={overlaps} projectName={projectName} planName={planName} />
      </Section>

      <Section title="Flow" hint="The steps its flow runs a problem through, from started to shipped.">
        <div className="flex items-center gap-2 flex-wrap">
          {!canEdit && <span className="text-[13px] font-medium" style={{ color: "var(--sol-text)", fontFamily: "var(--font-mono)" }}>{lineSlug}</span>}
          {canEdit && (
            <SelectBox
              value={lineSlug}
              onChange={(e) => { const next = e.target.value; if (next && next !== lineSlug) setRoleLine(role._id, next); }}
              className="text-[12px]"
              aria-label="Steps"
              data-line-picker
            >
              {lineChoices.map((o) => <option key={o.slug} value={o.slug}>{o.label}</option>)}
            </SelectBox>
          )}
          {forkOf && (
            <span className="text-meta" style={{ color: "var(--sol-magenta)" }} data-line-customized-note>
              {forkOf.title ? `${forkOf.title}'s customized steps` : "customized steps"}
            </span>
          )}
          <Link href={lineSettingsHref({ project: lineProject, section: "stations" })} className="ml-auto text-meta hover:underline" style={{ color: "var(--sol-text-dim)" }} data-line-edit-link>
            Edit steps
          </Link>
          <Link href={flowHref(role.handle)} className="text-meta hover:underline" style={{ color: "var(--sol-text-dim)" }} data-role-flow-link>
            Open its flow
          </Link>
        </div>
        {!isRoot && <MergeStepSwitch role={role} canEdit={canEdit} merge={lineRow?.merge ?? null} />}
      </Section>

      <SuccessionSection tree={tree} role={role} />
      <SplitRoleSection tree={tree} role={role} canEdit={canEdit} />

      <Section title="Reports to" hint="Who it answers to, all equal. What it cannot settle itself goes to them, with its recommendation.">
        <ManagerChips tree={tree} managers={managers} onChange={(next) => setManagers(role._id, next)} may={mayEdit} allowed={allowed} exclude={self} min={1} hrefOf={hrefOf} />
      </Section>

      <ReportingPeople tree={tree} role={role} canEdit={canEdit} onUpdate={onUpdate} />

      <Section title={AUTONOMY_LABEL} hint={autonomySentence(startsOnItsOwn)}>
        {/* Off, a press opens the review of what the role may then do on its own; on, a press turns it off. */}
        <ConsequentialSwitch
          on={startsOnItsOwn}
          ledger={roleAutonomyLedger({ name: role.name, handle: role.handle, caps, projects: role.scope.project_ids.map((id) => (useInboxStore.getState().projects as Record<string, { title?: string }>)[id]?.title ?? "a project"), cost: runCost, usedToday: counters?.hands ?? null, merges: lineRow?.merge?.on ?? !!role.line_merge })}
          onTurnOn={() => onUpdate({ trust: trustForSwitch(true) })}
          onTurnOff={() => onUpdate({ trust: trustForSwitch(false) })}
          trigger={({ press, reviewing }) => <PillSwitch on={startsOnItsOwn} label={AUTONOMY_LABEL} press={press} reviewing={reviewing} disabled={!canEdit} data={{ "data-autonomy-switch": startsOnItsOwn ? "on" : "off" }} />}
        />
      </Section>

      {!isRoot && (
        <Section title="Hires without approval">
          <ConsequentialSwitch
            on={!!role.hires_freely}
            ledger={hireLeewayLedger({ name: role.name, handle: role.handle })}
            onTurnOn={() => onUpdate({ hires_freely: true })}
            onTurnOff={() => onUpdate({ hires_freely: false })}
            trigger={({ press, reviewing }) => <PillSwitch on={!!role.hires_freely} label="Hires without approval" press={press} reviewing={reviewing} disabled={!canEdit} data={{ "data-hire-leeway-switch": role.hires_freely ? "on" : "off" }} />}
          />
        </Section>
      )}

      {/* Containment, off by default: a role with no area sets no limit, so the switch shows only where it would hold something. */}
      {(role.scope.project_ids.length > 0 || role.scope.plan_ids.length > 0) && (
        <Section title="Reports stay inside its area">
          <PillSwitch on={!!role.keeps_reports_inside} label="Reports stay inside its area" press={() => onUpdate({ keeps_reports_inside: !role.keeps_reports_inside })} reviewing={false} disabled={!canEdit} plain data={{ "data-keeps-reports-inside-switch": role.keeps_reports_inside ? "on" : "off" }} />
        </Section>
      )}

      <Section title="Limits" hint="The most it may do in one day; none unless you set one. When it reaches one it waits for tomorrow and says so in its notes; nothing reaches you.">
        <details data-role-limits>
        <summary className="cursor-pointer text-[12px] select-none" style={{ color: "var(--sol-text-muted)" }}>Show the limits</summary>
        <div className="mt-2.5 grid grid-cols-3 gap-2">
          {([["hands_per_day", "hands", "sessions started"], ["wakes_per_day", "wakes", "turns"], ["tokens_per_day", "tokens", "tokens"]] as const).map(([k, counter, label]) => (
            <label key={k} className="block">
              <span className="block text-meta mb-1" style={{ color: "var(--sol-text-dim)" }}>{label}</span>
              <input
                type="number"
                min={0}
                disabled={!canEdit}
                value={capsDraft[k] ?? ""}
                placeholder="no limit"
                onChange={(e) => setCapsDraft((c) => ({ ...c, [k]: e.target.value === "" ? null : Math.max(0, Math.floor(Number(e.target.value) || 0)) }))}
                className="w-full h-8 rounded-md px-2 border text-[13px] tabular-nums outline-none bg-sol-bg-alt disabled:opacity-60"
                style={{ borderColor: "color-mix(in srgb, var(--sol-border) 45%, transparent)", color: "var(--sol-text)" }}
              />
              <span className="block text-meta mt-1 tabular-nums" style={{ color: "var(--sol-text-dim)" }}>today {counters?.[counter] ?? 0}</span>
            </label>
          ))}
        </div>
        {canEdit && capsDirty && (
          <div className="mt-2.5 flex items-center gap-2">
            <button type="button" onClick={() => onUpdate({ caps: capsDraft })} className="h-7 px-3 rounded-md text-[12px] font-semibold" style={{ background: "var(--sol-violet)", color: "var(--sol-bg)" }}>Save limits</button>
            <button type="button" onClick={() => setCapsDraft(caps)} className="h-7 px-3 rounded-md text-[12px]" style={{ color: "var(--sol-text-muted)" }}>Undo</button>
          </div>
        )}
        </details>
      </Section>

      <Section title="Where it runs" hint="Whose machine runs its session, which machine, and which model. Change the model from the model picker in its session.">
        <dl className="grid grid-cols-[110px_1fr] gap-y-1.5 text-[12.5px]">
          <dt style={{ color: "var(--sol-text-dim)" }}>person</dt><dd style={{ color: "var(--sol-text)" }}>{hostName}</dd>
          <dt style={{ color: "var(--sol-text-dim)" }}>machine</dt><dd style={{ color: "var(--sol-text)" }} data-seat-machine>{machine ? `${machine.label || "an unnamed machine"}${machine.is_remote ? " (remote)" : ""}` : standingId ? "not reported yet" : "not started yet"}</dd>
          <dt style={{ color: "var(--sol-text-dim)" }}>model</dt><dd style={{ color: "var(--sol-text)", fontFamily: "var(--font-mono)" }}>{model ?? (role.anchor_id ? "not reported yet" : "not started yet")}</dd>
          <dt style={{ color: "var(--sol-text-dim)" }}>reviews on</dt><dd style={{ color: "var(--sol-text)", fontFamily: "var(--font-mono)" }}>{role.review_backend ?? "default"}</dd>
        </dl>
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-[12.5px]" style={{ color: "var(--sol-text)" }}>{ROLE_STAYS_LABEL}</span>
          <PillSwitch on={!!role.stays_put} label={ROLE_STAYS_LABEL} press={() => onUpdate({ stays_put: !role.stays_put })} reviewing={false} disabled={!canEdit} plain data={{ "data-stays-put-switch": role.stays_put ? "on" : "off" }} />
        </div>
        {!!role.moves?.length && <RoleMoves moves={role.moves} nameOf={(id) => tree.people.find((p) => p.user_id === id)?.name || "a teammate"} />}
        {limitParked && standingId && <SeatLimitNote standingId={standingId} deviceId={machine?.device_id ?? null} machineLabel={machine?.label || "its machine"} />}
      </Section>

      {/* S16: starting this role fresh retired the workspace's previous agent,
          and the hire dialog promises its thread is kept and linked from here. */}
      {role.previous_standing_conversation_id && (
        <Section title="The agent before it" hint="The agent this role replaced. Its thread is kept and readable; it no longer runs.">
          <Link
            href={`/conversation/${role.previous_standing_conversation_id}`}
            className="inline-flex items-center gap-1.5 text-[12.5px] hover:underline"
            style={{ color: "var(--sol-cyan)" }}
          >
            <MessageSquare className="w-3.5 h-3.5" /> Open the retired agent's thread
          </Link>
        </Section>
      )}

      {/* The role that answers for the workspace carries its Slack. */}
      {answersForWorkspace && canEdit && (
        <Section title="Slack" hint="Connect a Slack workspace so a mention there reaches it, and it can post as itself.">
          <SlackConnect scope={tree.workspace.kind} teamId={tree.workspace.kind === "team" ? tree.workspace.id : null} agentName={role.name} />
        </Section>
      )}

      <Section title="Channels" hint="Chat channels it reads. What is said there reaches it the next time it runs.">
        {followed.length === 0 && <p className="text-[12px]" style={{ color: "var(--sol-text-dim)" }}>It follows no channel.</p>}
        <ul className="flex flex-wrap gap-1.5" data-followed-channels={followed.length}>
          {followed.map((c) => (
            <li key={c.id} className="inline-flex items-center gap-1 h-[22px] pl-2 pr-1 rounded-md text-meta" style={{ background: "color-mix(in srgb, var(--sol-cyan) 12%, transparent)", color: "var(--sol-cyan)" }}>
              <Hash className="w-3 h-3" />{c.name}
              {canEdit && <button type="button" onClick={() => follow(c.id, false)} aria-label={`Stop following ${c.name}`} className="inline-flex items-center justify-center w-4 h-4 rounded-full hover:bg-sol-bg-highlight"><X className="w-3 h-3" /></button>}
            </li>
          ))}
        </ul>
        {canEdit && followable.length > 0 && (
          <SelectBox value="" onChange={(e) => { if (e.target.value) follow(e.target.value, true); }} className="mt-2.5 text-[12px]" aria-label="Follow a channel" data-follow-channel>
            <option value="">Follow a channel</option>
            {followable.map((c: any) => <option key={c._id} value={c._id}>#{c.name}</option>)}
          </SelectBox>
        )}
      </Section>

      {history && (
        <Section title="History" hint="What changed this role, newest first, each entry with its way back.">
          <div data-scope-section="history">{history}</div>
        </Section>
      )}

    </div>
  );
}
