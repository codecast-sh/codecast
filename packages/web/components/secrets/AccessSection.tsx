"use client";
// Who may use a team secret (docs/architecture/vault.md, Access): the detail
// panel's Access section, shaped like a sharing dialog. Everyone in the team
// carries one role; each group or person granted more is a row with its own
// role and ×; one picker adds groups (first) and people. Every change goes
// through the consequential confirm, which shows who gains and who loses use
// before anything is written, and a passkey when the server asks for one.
// A locked secret's panel (LockedDetail) shows who has it and asks for it.

import { useT } from "../../hooks/useI18n";
import { tActive } from "@codecast/shared/i18n";
import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronLeft, Lock, Plus, ShieldAlert, ShieldCheck, Users, UserRound, X } from "lucide-react";
import {
  ADMINS_NAME,
  ROLE_LABEL,
  grantKey,
  inputOfSummary,
  type AccessInput,
  type AccessSummary,
  type GrantRole,
  type GrantTo,
  type VaultRole,
} from "@codecast/shared/contracts/secretAccess";
import { GIVE_FOR_SESSION, DECLINE_ACCESS } from "@codecast/shared/contracts/secretAccess";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { api } from "@codecast/convex/convex/_generated/api";
import { peopleOf } from "@codecast/shared/team/memberKind";
import { useInboxStore, useMyUserId } from "../../store/inboxStore";
import { rosterOfTeam, isAdminOfTeam } from "../../lib/activeTeam";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useSyncVaultGroups, useVaultActions, useVaultAdminsOnly, useVaultGroups, type VaultGroup } from "../../hooks/useSyncSecrets";
import { usePresence } from "../../lib/passkeyPresence";
import type { OnlyPick } from "../../hooks/useCreateSecret";
import { isStub, type CanUsePick } from "./vaultModel";
import { PERSON_ONLY, useAgentDrivenTab } from "../../lib/agentTabGuard";
import { formatRelativeTime } from "../../lib/conversationFormat";
import { SwitchReview, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../ui/command";
import { KindGlyph, Row } from "./parts";
import { accessLabel } from "@codecast/shared/contracts/secretAccess";
import { ShareControl } from "../ShareControl";
import { modernChip } from "../ui/modernLook";
import { entityRoute } from "@codecast/shared/entities";
import { SECRET_APPROVAL_TTL_MS } from "@codecast/shared/contracts/secrets";

const teamOf = (row: SecretMeta) => (row.workspace.startsWith("team:") ? row.workspace.slice(5) : null);
const OPEN: AccessSummary = { team: "manage", grants: [] };
const ROLE_TONE: Record<VaultRole, string> = { manage: "text-sol-text", use: "text-sol-text-muted", none: "text-sol-text-dim" };

/** The people of the row's team, for names and the picker: none while its roster is not held, never the open workspace's in their place. */
function useTeamPeople(teamId: string | null | undefined): { _id: string; name: string; admin: boolean }[] {
  // rosterOfTeam is stable per roster; filtering happens here, so the store subscription stays one stable ref.
  const roster = useInboxStore((s) => rosterOfTeam(s, teamId));
  return useMemo(() => peopleOf(roster ?? []).map((m: any) => ({ _id: String(m._id), name: m.name || m.github_username || m.email || "Someone", admin: m.role === "admin" })).sort((a, b) => a.name.localeCompare(b.name)), [roster]);
}

/** The list's access chip: the first group or person a restricted secret is open to, "+N" for the rest. */
export function AccessChip({ row }: { row: SecretMeta }) {
  const a = row.access;
  if (!a) return null;
  const label = accessLabel(a);
  return (
    <span className="inline-flex min-w-0 max-w-[10rem] shrink items-center gap-1 rounded border border-sol-border/60 px-1.5 py-px text-meta text-sol-text-muted" title={describe(a)} data-vault-access-chip>
      <Lock size={10} className="shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** "Payments can use · Ana can manage", for a tooltip. */
function describe(a: AccessSummary): string {
  const parts = a.team !== "none" ? [tActive("Everyone: {role}", { role: tActive(ROLE_LABEL[a.team]) })] : [];
  for (const g of a.grants) parts.push(tActive("{name}: {role}", { name: g.name, role: tActive(ROLE_LABEL[g.role]) }));
  return parts.join(" · ");
}

function RoleMenu({ role, roles, onPick, onRemove, disabled, label }: { role: VaultRole; roles: VaultRole[]; onPick: (r: VaultRole) => void; onRemove?: () => void; disabled?: boolean; label: string }) {
  const t = useT();
  if (disabled) return <span className={`text-[12px] ${ROLE_TONE[role]}`}>{t(ROLE_LABEL[role])}</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[12px] hover:bg-sol-bg-alt ${ROLE_TONE[role]}`} aria-label={label} data-vault-role={role}>
        {t(ROLE_LABEL[role])}
        <ChevronDown size={12} className="text-sol-text-dim" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[9rem]">
        {roles.map((r) => (
          <DropdownMenuItem key={r} onSelect={() => r !== role && onPick(r)} className={r === role ? "font-medium" : ""} data-vault-role-option={r}>
            {t(ROLE_LABEL[r])}
          </DropdownMenuItem>
        ))}
        {onRemove && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onRemove} className="text-sol-red" data-vault-role-option="remove">
              {t("Remove")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A grant's subject as a glyph: the team's admins, a group, or a person. */
function GrantGlyph({ to, size = 13 }: { to: { group?: string; admins?: boolean }; size?: number }) {
  const Glyph = to.admins ? ShieldCheck : to.group ? Users : UserRound;
  return <Glyph size={size} className="shrink-0 text-sol-text-dim" />;
}

/** One picker over the team's admins, its groups and people not already granted. */
function AddGrant({ groups, people, taken, onPick, label = "Add people or groups" }: { groups: VaultGroup[]; people: { _id: string; name: string }[]; taken: Set<string>; onPick: (to: GrantTo, name: string, count?: number) => void; label?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const freeGroups = groups.filter((g) => !taken.has(`group:${g._id}`) && !g._id.startsWith("stub-"));
  const freePeople = people.filter((p) => !taken.has(`user:${p._id}`));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="mt-0.5 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text" data-vault-add-grant>
        <Plus size={12} />
        {t(label)}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-0">
        <Command>
          <CommandInput placeholder={t("Group or person")} />
          <CommandList>
            <CommandEmpty>{t("Nobody left to add")}</CommandEmpty>
            {!taken.has("admins") && (
              <CommandGroup>
                <CommandItem value={`group ${ADMINS_NAME}`} onSelect={() => { setOpen(false); onPick({ admins: true }, ADMINS_NAME); }} data-vault-pick-admins>
                  <ShieldCheck size={13} className="mr-1.5 text-sol-text-dim" />
                  <span className="truncate">{t(ADMINS_NAME)}</span>
                </CommandItem>
              </CommandGroup>
            )}
            {freeGroups.length > 0 && (
              <CommandGroup heading={t("Groups")}>
                {freeGroups.map((g) => (
                  <CommandItem key={g._id} value={`group ${g.name}`} onSelect={() => { setOpen(false); onPick({ group: g._id }, g.name, g.people.length); }} data-vault-pick-group={g.name}>
                    <Users size={13} className="mr-1.5 text-sol-text-dim" />
                    <span className="truncate">{g.name}</span>
                    <span className="ml-auto text-meta text-sol-text-dim">{g.people.length}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {freePeople.length > 0 && (
              <CommandGroup heading={t("People")}>
                {freePeople.map((p) => (
                  <CommandItem key={p._id} value={`person ${p.name}`} onSelect={() => { setOpen(false); onPick({ user: p._id }, p.name); }} data-vault-pick-person={p.name}>
                    <UserRound size={13} className="mr-1.5 text-sol-text-dim" />
                    <span className="truncate">{p.name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

type Proposal = { summary: AccessSummary; verb: string };

/** Up to three names, then "+N"; the full list opens only when it is longer. */
const names = (list: string[]) => list.slice(0, 3).join(", ") + (list.length > 3 ? ` +${list.length - 3}` : "");

/** The confirm for one access change, from the server's preview: who gains, who loses, what breaks, and whether a passkey follows. */
function AccessReview({ row, proposal, onClose, onDone }: { row: SecretMeta; proposal: Proposal; onClose: () => void; onDone: (error: string | null) => void }) {
  const input = inputOfSummary(proposal.summary);
  const { data: preview } = useQueryNoThrow(api.vaultAccess.accessPreview, { ref: row._id, access: input as any });
  const setSecretAccess = useInboxStore((s) => s.setSecretAccess);
  const confirm = usePresence();
  const p = preview as any;
  const ledger: SwitchLedger = {
    name: proposal.verb,
    subject: row.name,
    shift: null,
    figures: p
      ? [
          ...(p.gains.length ? [{ value: String(p.gains.length), label: tActive("{count, plural, one {person gains use} other {people gain use}}", { count: p.gains.length }), tone: "warn" as const }] : []),
          ...(p.loses.length ? [{ value: String(p.loses.length), label: tActive("{count, plural, one {person loses use} other {people lose use}}", { count: p.loses.length }) }] : []),
        ]
      : [],
    rows: p
      ? [
          ...(p.gains.length ? [{ k: tActive("Gain use"), v: names(p.gains), ...(p.gains.length > 3 ? { list: p.gains } : {}), tone: "warn" as const }] : []),
          ...(p.loses.length ? [{ k: tActive("Lose use"), v: names(p.loses), ...(p.loses.length > 3 ? { list: p.loses } : {}) }] : []),
          ...(p.holders ? [{ k: tActive("Hold the value"), v: tActive("{count} of them · rotate after", { count: p.holders }), tone: "bad" as const }] : []),
          ...(p.sessions ? [{ k: tActive("Sessions"), v: tActive("{count} used it this month", { count: p.sessions }), tone: "warn" as const }] : []),
          ...(p.passkey ? [{ k: tActive("Confirm"), v: "Passkey" }] : []),
          ...(!p.gains.length && !p.loses.length ? [{ k: tActive("People"), v: tActive("Nobody gains or loses use") }] : []),
        ]
      : [{ k: tActive("Who"), v: tActive("Working it out…") }],
    confirm: proposal.verb,
    keep: tActive("Keep it as it is"),
    blocked: !p ? tActive("Working it out") : p.error,
  };
  return (
    <SwitchReview
      ledger={ledger}
      onClose={onClose}
      onConfirm={async () => {
        onClose();
        const grant = p?.passkey ? await confirm("access", row._id) : undefined;
        if (p?.passkey && !grant) return onDone(null);
        try {
          await setSecretAccess(row._id, input, proposal.summary, grant ?? undefined);
          onDone(null);
        } catch (e: any) {
          onDone(String(e?.message ?? e).replace(/^.*Uncaught (Convex)?Error: /, ""));
        }
      }}
    />
  );
}

/** Session gives on the secret: which session, whose, from whom, and how long left; × ends it. */
function Gives({ row, manages }: { row: SecretMeta; manages: boolean }) {
  const t = useT();
  const { data } = useQueryNoThrow(api.vaultAccess.gives, { ref: row._id });
  const endGive = useInboxStore((s) => s.endSecretGive);
  const [error, setError] = useState<string | null>(null);
  // The live gives query drops an ended give when the server does; a refusal shows here.
  const gives = (data as any[]) ?? [];
  if (!gives.length) return null;
  return (
    <Row label={t("Given to")}>
      <ul className="flex flex-col gap-0.5">
        {gives.map((g) => (
          <li key={g.conversation_id} className="flex items-center gap-1.5 text-[12px]" data-vault-give={g.session_short_id}>
            <span className="font-mono text-sol-text">{g.session_short_id ?? "session"}</span>
            <span className="text-sol-text-muted">{g.person}</span>
            <span className="text-sol-text-dim">· {formatLeft(g.at)}</span>
            {manages && (
              <button type="button" aria-label={t("End {name}'s session give", { name: g.person })} onClick={() => { setError(null); endGive(row._id, g.conversation_id).catch((e) => setError(String(e?.message ?? e).replace(/^.*Uncaught (Convex)?Error: /, ""))); }} className="ml-auto rounded p-0.5 text-sol-text-dim hover:text-sol-red">
                <X size={12} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && <div className="mt-1 text-[12px] text-sol-red" data-vault-give-error>{error}</div>}
    </Row>
  );
}

function formatLeft(at: number): string {
  const left = Math.max(0, at + SECRET_APPROVAL_TTL_MS - Date.now());
  const h = Math.floor(left / 3_600_000);
  return h >= 1 ? tActive("{h}h left", { h }) : tActive("{m}m left", { m: Math.max(1, Math.round(left / 60_000)) });
}

type AccessAsk = NonNullable<SecretMeta["access_asks"]>[number];

/** The access a lasting grant to an asker makes: their own Can use. */
function withAsker(row: SecretMeta, a: AccessAsk): Proposal {
  const access = row.access ?? OPEN;
  return { summary: { ...access, grants: [...access.grants, { to: { user: a.by }, role: "use", name: a.by_name ?? tActive("them") }] }, verb: tActive("Give {name} use", { name: a.by_name ?? tActive("them") }) };
}

/**
 * Open asks for access, answered in place: For their session (the ask's card,
 * when it has one), Always (a Can use grant, through the same confirm as any
 * widening), Decline.
 */
function Asks({ row, onAlways }: { row: SecretMeta; onAlways: (p: Proposal) => void }) {
  const t = useT();
  const answerDecision = useInboxStore((s) => s.answerDecision);
  const declineSecretAsk = useInboxStore((s) => s.declineSecretAsk);
  const decisions = useInboxStore((s) => s.sessionDecisions);
  const confirm = usePresence();
  const agentTab = useAgentDrivenTab();
  const router = useRouter();
  const asks = (row.access_asks ?? []).filter((a) => !a.mine);
  if (!asks.length) return null;
  const forSession = async (a: AccessAsk) => {
    const decision = a.decision_id ? (decisions as any)?.[a.decision_id] : undefined;
    const index = decision?.options?.findIndex((o: any) => o.label === GIVE_FOR_SESSION) ?? -1;
    if (!a.decision_id) return;
    // The card is not in this window's store yet: open the decision itself, which answers the same way.
    if (index < 0) return void router.push(entityRoute("decision", a.decision_id) ?? "/decisions");
    const needs = !!decision.touch_id || row.role !== "manage";
    const presence = needs ? await confirm("approve", a.decision_id) : undefined;
    if (needs && !presence) return;
    void answerDecision(a.decision_id, { index, ...(presence ? { presence } : {}) });
  };
  const decline = (a: AccessAsk) => {
    const decision = a.decision_id ? (decisions as any)?.[a.decision_id] : undefined;
    const index = decision?.options?.findIndex((o: any) => o.label === DECLINE_ACCESS) ?? -1;
    if (a.decision_id && index >= 0) void answerDecision(a.decision_id, { index });
    else void declineSecretAsk(row._id, a.by);
  };
  return (
    <ul className="flex flex-col gap-2" data-vault-access-asks>
      {asks.map((a) => (
        <li key={a.by} className="flex flex-col gap-1" data-vault-access-ask={a.by_name}>
          <span className="text-[12px] text-sol-text">
            <span className="font-medium">{a.by_name ?? "Someone"}</span>
            <span className="text-sol-text-dim"> · {formatRelativeTime(a.at)}</span>
            {a.session && (
              <>
                <span className="text-sol-text-dim"> · </span>
                <Link href={entityRoute("session", a.session) ?? "#"} className="font-mono text-sol-text-muted underline decoration-dotted underline-offset-2 hover:text-sol-text" data-vault-ask-session>
                  {a.session}
                </Link>
              </>
            )}
          </span>
          <span className="text-[12px] text-sol-text-muted">{a.why}</span>
          <span className="flex flex-wrap gap-1.5" title={agentTab ? PERSON_ONLY.approve : undefined}>
            {a.decision_id && <AskButton disabled={agentTab} onClick={() => void forSession(a)} primary>{t("For their session")}</AskButton>}
            <AskButton disabled={agentTab} onClick={() => onAlways(withAsker(row, a))} primary={!a.decision_id}>{t("Always")}</AskButton>
            <AskButton disabled={agentTab} onClick={() => decline(a)}>{t("Decline")}</AskButton>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** An open ask pinned in the list's Asked for, answerable right there. */
export function AccessAskCard({ row, onOpen }: { row: SecretMeta; onOpen: () => void }) {
  const t = useT();
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-sol-border/70 px-4 py-3" data-vault-ask-card={row.name}>
      <button type="button" onClick={onOpen} className="flex items-center gap-2 text-left">
        <KindGlyph kind={row.kind} />
        <span className="font-mono text-[13px] font-semibold text-sol-text">{row.name}</span>
        <span className="text-[12px] text-sol-magenta">{t("Access asked")}</span>
      </button>
      <Asks row={row} onAlways={(p) => { setError(null); setProposal(p); }} />
      {error && <span className="text-[12px] text-sol-red">{error}</span>}
      {proposal && <AccessReview row={row} proposal={proposal} onClose={() => setProposal(null)} onDone={setError} />}
    </div>
  );
}

function AskButton({ children, onClick, primary, disabled }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`h-6 rounded-md px-2 text-[12px] disabled:opacity-40 ${primary ? "bg-sol-blue/15 text-sol-blue hover:bg-sol-blue/25" : "border border-sol-border/60 text-sol-text-muted hover:text-sol-text"}`}
    >
      {children}
    </button>
  );
}

/**
 * The Access section of a team secret the viewer can use. Managers and the
 * team's admins edit it; a person with use reads it.
 */
export function AccessSection({ row, onRotate }: { row: SecretMeta; onRotate?: () => void }) {
  const t = useT();
  const teamId = teamOf(row);
  useSyncVaultGroups(teamId);
  const groups = useVaultGroups(teamId);
  const people = useTeamPeople(teamId);
  // An admin of the secret's own team, whatever team is active.
  const isAdmin = useInboxStore((s) => isAdminOfTeam(s, teamId));
  const me = useMyUserId();
  const agentTab = useAgentDrivenTab();
  const { setAskFirst } = useVaultActions();
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!teamId || (row.status !== "ready" && row.status !== "locked")) return null;
  const access = row.access ?? OPEN;
  // Its managers change everything here; a team admin who only uses it changes its access and gives (the override), not its value or guards.
  const managesIt = (row.role ?? "manage") === "manage";
  const manages = managesIt || isAdmin;
  // A secret still on its way to the server has no access to change yet.
  const edits = manages && !agentTab && !isStub(row);
  const propose = (summary: AccessSummary, verb: string) => { setError(null); setProposal({ summary, verb }); };
  const taken = new Set(access.grants.map((g) => grantKey(g.to)));
  const setGrant = (i: number, role: GrantRole | null) => {
    const grants = role ? access.grants.map((g, j) => (j === i ? { ...g, role } : g)) : access.grants.filter((_, j) => j !== i);
    propose({ ...access, grants }, role ? t("Change access") : t("Remove {name}", { name: access.grants[i].name }));
  };
  return (
    <section className="border-t border-sol-border/50 px-4 py-2" data-vault-access-section>
      <Row label={t("Access")}>
        <ul className="flex flex-col gap-0.5">
          <li className="flex min-h-6 items-center gap-1.5" data-vault-access-team>
            <Users size={13} className="shrink-0 text-sol-text-dim" />
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-sol-text">{t("Everyone in the team")}</span>
            <RoleMenu
              role={access.team}
              roles={["manage", "use", "none"]}
              disabled={!edits}
              label={t("Everyone in the team")}
              onPick={(team) => propose({ ...access, team }, team === "manage" ? t("Open to everyone") : team === "use" ? t("Everyone can use") : t("Restrict it"))}
            />
          </li>
          {access.grants.map((g, i) => (
            <li key={grantKey(g.to)} className="flex min-h-6 items-center gap-1.5" data-vault-access-grant={g.name}>
              <GrantGlyph to={g.to} />
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-sol-text">
                {g.name}
                {g.people !== undefined && <span className="ml-1.5 text-meta text-sol-text-dim">{t("{count, plural, one {# person} other {# people}}", { count: g.people })}</span>}
              </span>
              {/* A manager steps down to Can use; their own row has no Remove, since a change always keeps the one making it able to manage. */}
              <RoleMenu role={g.role} roles={["manage", "use"]} disabled={!edits} label={g.name} onPick={(r) => setGrant(i, r as GrantRole)} onRemove={managesIt && g.to.user === me ? undefined : () => setGrant(i, null)} />
            </li>
          ))}
        </ul>
        {edits && (
          <AddGrant
            groups={groups}
            people={people}
            taken={taken}
            onPick={(to, name, count) => {
              // The first grant on an open secret means "only these": the team goes to No access (the confirm names who loses it).
              const restricting = access.team === "manage";
              propose({ team: restricting ? "none" : access.team, grants: [...access.grants, { to, role: "use", name, ...(count !== undefined ? { people: count } : {}) }] }, restricting ? t("Restrict it to {name}", { name }) : t("Give {name} access", { name }));
            }}
          />
        )}
        {error && <div className="mt-1 text-[12px] text-sol-red" data-vault-access-error>{error}</div>}
        {/* Beside a restriction, the guard that keeps a teammate's message from opening it: one press, since turning a guard on is always safe. */}
        {edits && managesIt && row.status === "ready" && access.team !== "manage" && !row.ask_first && (
          <button type="button" onClick={() => setAskFirst(row._id, true)} className="mt-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text" data-vault-access-ask-first>
            <ShieldAlert size={12} />
            {t("Turn on Ask first")}
          </button>
        )}
      </Row>
      {row.exposed && (
        <Row label="" data-vault-exposed>
          <span className="flex items-center gap-2 rounded-md bg-sol-orange/10 px-2 py-1 text-[12px] text-sol-orange">
            <ShieldAlert size={13} className="shrink-0" />
            <span className="flex-1">{row.kind === "signin" ? t("Old sign-in out · sign out its other sessions, then save it again") : t("Old value out")}</span>
            {managesIt && onRotate && row.kind !== "signin" && (
              <button type="button" onClick={onRotate} className="rounded px-1.5 py-0.5 font-medium hover:bg-sol-orange/15" data-vault-exposed-rotate>
                {t("Rotate")}
              </button>
            )}
          </span>
        </Row>
      )}
      <Gives row={row} manages={manages} />
      {manages && (row.access_asks ?? []).some((a) => !a.mine) && (
        <Row label={t("Asked")}>
          <Asks row={row} onAlways={(p) => { setError(null); setProposal(p); }} />
        </Row>
      )}
      {proposal && (
        <AccessReview row={row} proposal={proposal} onClose={() => setProposal(null)} onDone={(e) => setError(e)} />
      )}
    </section>
  );
}

/**
 * The Add dialog's Only: the groups and people a new team secret is restricted
 * to from the moment its value lands. Empty is everyone in the team, or its
 * admins where the team's Vault is admins only. `ownAccess`: with nobody picked
 * the caller's own access applies instead, so the admins are not shown.
 */
export function OnlyPicker({ teamId, value, onChange, ownAccess }: { teamId: string; value: OnlyPick[]; onChange: (next: OnlyPick[]) => void; ownAccess?: boolean }) {
  const t = useT();
  useSyncVaultGroups(teamId);
  const groups = useVaultGroups(teamId);
  const me = useInboxStore((s) => String(s.currentUser?._id ?? ""));
  const people = useTeamPeople(teamId).filter((p) => p._id !== me);
  const adminsOnly = useVaultAdminsOnly(teamId) && !ownAccess;
  const taken = new Set(value.map((p) => grantKey(p.to)));
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1" data-vault-only>
      {value.length || adminsOnly ? <span className="text-[12px] text-sol-text-dim">{t("Only")}</span> : null}
      {!value.length && adminsOnly && (
        <span className="inline-flex items-center gap-1 rounded border border-sol-border/70 px-1.5 py-px text-[12px] text-sol-text" data-vault-only-admins>
          <GrantGlyph to={{ admins: true }} size={11} />
          {t(ADMINS_NAME)}
        </span>
      )}
      {value.map((p) => (
        <span key={grantKey(p.to)} className="inline-flex items-center gap-1 rounded border border-sol-border/70 px-1.5 py-px text-[12px] text-sol-text">
          <GrantGlyph to={p.to} size={11} />
          {p.name}
          <button type="button" aria-label={t("Remove {name}", { name: p.name })} onClick={() => onChange(value.filter((x) => x !== p))} className="text-sol-text-dim hover:text-sol-text">
            <X size={11} />
          </button>
        </span>
      ))}
      <AddGrant groups={groups} people={people} taken={taken} onPick={(to, name) => onChange([...value, { to, name }])} label={value.length ? "Add" : adminsOnly ? "Choose others" : "Restrict to people or groups"} />
    </div>
  );
}

/** Show only the secrets that are not open to the whole team: the ones access decides. */
function RestrictedFilter({ on, count, onChange }: { on: boolean; count: number; onChange: (on: boolean) => void }) {
  const t = useT();
  if (!count && !on) return null;
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-[3px] text-[12px] transition-colors ${on ? "border-sol-blue/60 bg-sol-blue/10 text-sol-text" : "border-sol-border/60 text-sol-text-muted hover:text-sol-text"} ${modernChip({ active: on })}`}
      aria-label={t("Restricted")}
      title={t("Restricted: not open to the whole team")}
      data-vault-restricted={on ? "on" : "off"}
    >
      <Lock size={11} />
      <span className="tabular-nums">{count}</span>
    </button>
  );
}

/** The list's access filters: Restricted, and Can use once there is something restricted to ask it of. */
export function AccessFilters({ restricted, count, onRestricted, teamId, canUse, onCanUse }: { restricted: boolean; count: number; onRestricted: (on: boolean) => void; teamId: string | null; canUse: CanUsePick | null; onCanUse: (next: CanUsePick | null) => void }) {
  return (
    <>
      <RestrictedFilter on={restricted} count={count} onChange={onRestricted} />
      {teamId && (count > 0 || canUse) && <CanUseFilter teamId={teamId} value={canUse} onChange={onCanUse} />}
    </>
  );
}

/** A row's mark that people who lost access still hold its value. */
export function ExposedMark() {
  const t = useT();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-meta text-sol-orange" title={t("People who lost access still hold this value: rotate it")} data-vault-exposed-mark>
      <span className="size-1.5 rounded-full bg-sol-orange" />
      {t("Old value out")}
    </span>
  );
}

/** The list's "Can use" filter: pick a person or a group, see the restricted secrets that open to them. */
function CanUseFilter({ teamId, value, onChange }: { teamId: string; value: CanUsePick | null; onChange: (next: CanUsePick | null) => void }) {
  const t = useT();
  useSyncVaultGroups(teamId);
  const groups = useVaultGroups(teamId);
  const people = useTeamPeople(teamId);
  const [open, setOpen] = useState(false);
  if (value) {
    return (
      <span className="inline-flex max-w-[10rem] items-center gap-1 whitespace-nowrap rounded-md border border-sol-blue/60 bg-sol-blue/10 px-2 py-[3px] text-[12px] text-sol-text" title={t("Restricted secrets {name} can use", { name: value.name })} data-vault-can-use={value.name}>
        <span className="truncate">{value.name}</span>
        <button type="button" aria-label={t("Clear")} onClick={() => onChange(null)} className="text-sol-text-dim hover:text-sol-text">
          <X size={11} />
        </button>
      </span>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-sol-border/60 px-2 py-[3px] text-[12px] text-sol-text-muted hover:text-sol-text" data-vault-can-use-open>
        <UserRound size={11} />
        {t("Can use")}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-0">
        <Command>
          <CommandInput placeholder={t("Person or group")} />
          <CommandList>
            <CommandEmpty>{t("Nobody matches")}</CommandEmpty>
            {groups.length > 0 && (
              <CommandGroup heading={t("Groups")}>
                {groups.map((g) => (
                  <CommandItem key={g._id} value={`group ${g.name}`} onSelect={() => { setOpen(false); onChange({ group: g._id, name: g.name }); }}>
                    <Users size={12} className="mr-1.5 text-sol-text-dim" />
                    {g.name}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            <CommandGroup heading={t("People")}>
              {people.map((p) => (
                <CommandItem
                  key={p._id}
                  value={`person ${p.name}`}
                  onSelect={() => { setOpen(false); onChange({ user: p._id, name: p.name, admin: p.admin, groups: groups.filter((g) => g.people.some((x) => x._id === p._id)).map((g) => g._id) }); }}
                >
                  <UserRound size={12} className="mr-1.5 text-sol-text-dim" />
                  {p.name}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** A secret the viewer cannot use: what it is, who has it, and a way to ask. */
export function LockedDetail({ row, over, onClose, children }: { row: SecretMeta; over?: boolean; onClose: () => void; children?: ReactNode }) {
  const t = useT();
  const access = row.access ?? OPEN;
  return (
    <aside className="flex h-full min-h-0 flex-col border-l border-sol-border/50 bg-sol-bg" data-vault-detail={row.short_id} data-vault-locked>
      {over && (
        <button type="button" onClick={onClose} className="flex h-9 shrink-0 items-center gap-1 border-b border-sol-border/50 px-2.5 text-[12.5px] text-sol-text-muted hover:text-sol-text">
          <ChevronLeft size={15} />
          {t("All secrets")}
        </button>
      )}
      <header className="flex items-start gap-3 border-b border-sol-border/50 px-4 pb-3 pt-3.5">
        <KindGlyph kind={row.kind} size={16} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[15px] font-semibold text-sol-text">{row.name}</div>
          <div className="mt-0.5 flex items-center gap-1 text-meta text-sol-text-muted">
            <Lock size={11} />
            {t("Restricted")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span className="font-mono text-meta text-sol-text-dim">{row.short_id}</span>
          {row.short_id && <ShareControl label="secret" path={entityRoute("secret", row.short_id)!} />}
          {!over && (
            <button type="button" onClick={onClose} aria-label={t("Close")} className="rounded p-1 text-sol-text-dim hover:text-sol-text">
              <X size={15} />
            </button>
          )}
        </div>
      </header>
      {children ? (
        <div className="min-h-0 flex-1 overflow-y-auto" data-vault-admin-view>{children}</div>
      ) : (
      <section className="px-4 py-2">
        <Row label={t("Who can use it")}>
          <ul className="flex flex-col gap-0.5 text-[12.5px] text-sol-text">
            {access.team !== "none" && <li>{t("Everyone in the team · {role}", { role: t(ROLE_LABEL[access.team]) })}</li>}
            {access.grants.map((g) => (
              <li key={grantKey(g.to)} className="flex items-center gap-1.5">
                <GrantGlyph to={g.to} size={12} />
                {g.name}
                {g.people !== undefined && <span className="text-meta text-sol-text-dim">{t("{count, plural, one {# person} other {# people}}", { count: g.people })}</span>}
                <span className="text-meta text-sol-text-dim">· {t(ROLE_LABEL[g.role])}</span>
              </li>
            ))}
          </ul>
        </Row>
        <AskAccess row={row} />
      </section>
      )}
    </aside>
  );
}


export function AskAccess({ row }: { row: SecretMeta }) {
  const t = useT();
  const askSecretAccess = useInboxStore((s) => s.askSecretAccess);
  const mine = row.access_asks?.find((a) => a.mine);
  const [why, setWhy] = useState("");
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Row label={t("Ask")} align="input">
      {mine ? (
        <span className="text-[12.5px] text-sol-text-muted" data-vault-asked>{t("Asked {when} · waiting on its managers", { when: formatRelativeTime(mine.at) })}</span>
      ) : asking ? (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!why.trim()) return;
            setError(null);
            try {
              const res: any = await askSecretAccess(row._id, why.trim());
              if (res?.error) setError(String(res.error));
            } catch (err: any) {
              setError(String(err?.message ?? err).replace(/^.*Uncaught (Convex)?Error: /, ""));
            }
          }}
        >
          <input autoFocus value={why} onChange={(e) => setWhy(e.target.value)} placeholder={t("What it is for")} className="h-7 rounded-md border border-sol-border/70 bg-transparent px-2 text-[12.5px] text-sol-text outline-none focus:border-sol-blue/60" data-vault-ask-why />
          <span className="flex gap-1.5">
            <button type="submit" disabled={!why.trim()} className="h-7 rounded-md bg-sol-blue/15 px-2.5 text-[12px] text-sol-blue hover:bg-sol-blue/25 disabled:opacity-40" data-vault-ask-send>{t("Ask its managers")}</button>
            <button type="button" onClick={() => setAsking(false)} className="h-7 rounded-md px-2 text-[12px] text-sol-text-dim hover:text-sol-text">{t("Cancel")}</button>
          </span>
          {error && <span className="text-[12px] text-sol-red">{error}</span>}
        </form>
      ) : (
        <button type="button" onClick={() => setAsking(true)} className="h-7 rounded-md border border-sol-border/70 px-2.5 text-[12px] text-sol-text hover:bg-sol-bg-alt" data-vault-ask-access>
          {t("Ask for access")}
        </button>
      )}
    </Row>
  );
}
