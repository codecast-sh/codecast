"use client";

// Settings › Vault access (docs/architecture/vault.md, Access): whether the
// Vault opens to admins only, and the active team's groups, each with its people and the secrets it opens. Admins make,
// rename and delete groups and set who is in them; every member reads them,
// so anyone can tell why they can or cannot open a secret. Adding a person to
// a group gives them every secret it reaches, so it goes through the confirm
// and a passkey; the agent browser never loads this page.
import { useT } from "../../../hooks/useI18n";
import { tActive } from "@codecast/shared/i18n";
import { useState } from "react";
import { Plus, Trash2, Users, X } from "lucide-react";
import Link from "next/link";
import { useInboxStore } from "../../../store/inboxStore";
import { activeTeamIdOf, isAdminOfTeam, teamMembersOf } from "../../../lib/activeTeam";
import { peopleOf } from "@codecast/shared/team/memberKind";
import { useSyncVaultGroups, useVaultGroups, type VaultGroup } from "../../../hooks/useSyncSecrets";
import { useSyncTeamMembers } from "../../../hooks/useSyncTeamMembers";
import { usePresence } from "../../../lib/passkeyPresence";
import { useAgentDrivenTab } from "../../../lib/agentTabGuard";
import { SwitchReview, type SwitchLedger } from "../../../components/consequential/ConsequentialSwitch";
import { SettingsPanel, SettingsSection } from "../../../components/settings/ui";
import { VaultAdminsOnly } from "../../../components/settings/VaultAdminsOnly";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "../../../components/ui/command";

const errorText = (e: unknown) => String((e as any)?.message ?? e).replace(/^.*Uncaught (Convex)?Error: /, "");

type Change = { group: VaultGroup; user: { _id: string; name: string }; member: boolean };

/** What adding or removing a person does, as the confirm shows it: the secrets they gain or lose. */
function memberLedger({ group, user, member }: Change): SwitchLedger {
  const names = group.secrets.map((s) => s.name);
  return {
    name: member ? tActive("Add {person} to {group}", { person: user.name, group: group.name }) : tActive("Take {person} out of {group}", { person: user.name, group: group.name }),
    subject: group.name,
    shift: null,
    figures: [{ value: String(names.length), label: member ? tActive("{count, plural, one {secret they can use} other {secrets they can use}}", { count: names.length }) : tActive("{count, plural, one {secret they lose} other {secrets they lose}}", { count: names.length }), ...(member ? { tone: "warn" as const } : {}) }],
    rows: [
      ...(names.length ? [{ k: member ? tActive("Opens") : tActive("Closes"), v: names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : ""), list: names, ...(member ? { tone: "warn" as const } : {}) }] : []),
      ...(member && names.length ? [{ k: tActive("Confirm"), v: "Passkey" }] : []),
      ...(!member && names.length ? [{ k: tActive("Their copies"), v: tActive("Rotate what they used"), tone: "warn" as const }] : []),
    ],
    confirm: member ? tActive("Add {person}", { person: user.name }) : tActive("Take {person} out", { person: user.name }),
    keep: tActive("Keep it as it is"),
  };
}

function AddPerson({ people, onPick }: { people: { _id: string; name: string }[]; onPick: (p: { _id: string; name: string }) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[12px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text" data-vault-group-add-person>
        <Plus size={12} />
        {t("Add")}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-0">
        <Command>
          <CommandInput placeholder={t("Person")} />
          <CommandList>
            <CommandEmpty>{t("Everyone is in it")}</CommandEmpty>
            {people.map((p) => (
              <CommandItem key={p._id} value={p.name} onSelect={() => { setOpen(false); onPick(p); }}>
                {p.name}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function GroupCard({ group, admin, roster, onChange, onError }: { group: VaultGroup; admin: boolean; roster: { _id: string; name: string }[]; onChange: (c: Change) => void; onError: (e: string | null) => void }) {
  const t = useT();
  const renameVaultGroup = useInboxStore((s) => s.renameVaultGroup);
  const deleteVaultGroup = useInboxStore((s) => s.deleteVaultGroup);
  const [name, setName] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const stub = group._id.startsWith("stub-");
  const outside = roster.filter((p) => !group.people.some((x) => x._id === p._id));
  return (
    <SettingsSection
      title={admin && !stub ? undefined : group.name}
      icon={Users}
      padded
      actions={admin && !stub ? (
        <button type="button" onClick={() => setDeleting(true)} aria-label={t("Delete {group}", { group: group.name })} className="rounded p-1 text-sol-text-dim hover:text-sol-red" data-vault-group-delete>
          <Trash2 size={13} />
        </button>
      ) : undefined}
    >
      <div className="flex flex-col gap-3" data-vault-group={group.name}>
        {admin && !stub && (
          <input
            value={name ?? group.name}
            onChange={(e) => setName(e.target.value)}
            onBlur={async () => {
              const next = name?.trim();
              setName(null);
              if (!next || next === group.name) return;
              try { await renameVaultGroup(group._id, next); } catch (e) { onError(errorText(e)); }
            }}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            aria-label={t("Group name")}
            className="-ml-1 w-full rounded bg-transparent px-1 py-0.5 text-[14px] font-semibold text-sol-text outline-none hover:bg-sol-bg-alt focus:bg-sol-bg-alt"
          />
        )}
        <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 text-[12.5px]">
          <span className="pt-0.5 text-[12px] text-sol-text-dim">{t("People")}</span>
          <div className="flex flex-wrap items-center gap-1">
            {group.people.length === 0 && <span className="text-sol-text-dim">{t("Nobody yet")}</span>}
            {group.people.map((p) => (
              <span key={p._id} className="inline-flex items-center gap-1 rounded border border-sol-border/70 px-1.5 py-px text-sol-text" data-vault-group-person={p.name}>
                {p.name}
                {admin && !stub && (
                  <button type="button" aria-label={t("Take {person} out", { person: p.name })} onClick={() => onChange({ group, user: p, member: false })} className="text-sol-text-dim hover:text-sol-red">
                    <X size={11} />
                  </button>
                )}
              </span>
            ))}
            {admin && !stub && outside.length > 0 && <AddPerson people={outside} onPick={(p) => onChange({ group, user: p, member: true })} />}
          </div>
          <span className="pt-0.5 text-[12px] text-sol-text-dim">{t("Opens")}</span>
          <div className="flex flex-wrap gap-1">
            {group.secrets.length === 0 && <span className="text-sol-text-dim">{t("No secrets yet")}</span>}
            {group.secrets.map((s) => (
              <Link key={s._id} href={`/vault?s=${s.short_id}`} className="rounded border border-sol-border/60 px-1.5 py-px font-mono text-[12px] text-sol-text-muted hover:text-sol-text" data-vault-group-secret={s.name}>
                {s.name}
              </Link>
            ))}
          </div>
        </div>
      </div>
      {deleting && (
        <SwitchReview
          ledger={{
            name: t("Delete {group}", { group: group.name }),
            subject: group.name,
            shift: null,
            figures: [{ value: String(group.people.length), label: t("{count, plural, one {person loses what it opens} other {people lose what it opens}}", { count: group.people.length }), tone: "warn" }],
            rows: [
              ...(group.secrets.length ? [{ k: t("Secrets"), v: group.secrets.map((s) => s.name).slice(0, 3).join(", "), list: group.secrets.map((s) => s.name), tone: "warn" as const }] : []),
              { k: t("To undo"), v: t("Make it again and add its people") },
            ],
            confirm: t("Delete {group}", { group: group.name }),
            keep: t("Keep it"),
          }}
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            setDeleting(false);
            try { await deleteVaultGroup(group._id); } catch (e) { onError(errorText(e)); }
          }}
        />
      )}
    </SettingsSection>
  );
}

export default function VaultGroupsPage() {
  const t = useT();
  const teamId = useInboxStore((s) => activeTeamIdOf(s));
  useSyncVaultGroups(teamId);
  useSyncTeamMembers(teamId, { live: true });
  const groups = useVaultGroups(teamId);
  const members = useInboxStore((s) => teamMembersOf(s));
  const roster = peopleOf(members).map((m: any) => ({ _id: String(m._id), name: m.name || m.github_username || m.email || "Someone" })).sort((a, b) => a.name.localeCompare(b.name));
  const admin = useInboxStore((s) => isAdminOfTeam(s, teamId));
  const agentTab = useAgentDrivenTab();
  const edits = admin && !agentTab;
  const createVaultGroup = useInboxStore((s) => s.createVaultGroup);
  const setVaultGroupMember = useInboxStore((s) => s.setVaultGroupMember);
  const confirm = usePresence();
  const [newName, setNewName] = useState("");
  const [change, setChange] = useState<Change | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!teamId) return <p className="mx-auto max-w-3xl px-1 text-sm text-sol-text-muted">{t("No team selected")}</p>;

  return (
    <SettingsPanel>
      <VaultAdminsOnly key={teamId} teamId={teamId} edits={edits} onError={(e) => setError(e === null ? null : errorText(e))} />
      {edits && (
        <form
          className="flex items-center gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const name = newName.trim();
            if (!name) return;
            setNewName("");
            setError(null);
            try { await createVaultGroup(teamId, name); } catch (err) { setError(errorText(err)); }
          }}
        >
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t("New group, like Payments")} className="h-8 min-w-0 flex-1 rounded-md border border-sol-border/70 bg-transparent px-2.5 text-[13px] text-sol-text outline-none focus:border-sol-blue/60" data-vault-group-new />
          <button type="submit" disabled={!newName.trim()} className="h-8 rounded-md bg-sol-blue/15 px-3 text-[12.5px] text-sol-blue hover:bg-sol-blue/25 disabled:opacity-40" data-vault-group-create>
            {t("Make group")}
          </button>
        </form>
      )}
      {!admin && <span className="self-start rounded border border-sol-border/60 px-1.5 py-px text-[12px] text-sol-text-dim" data-vault-groups-readonly>{t("Read only · admins edit")}</span>}
      {error && <p className="text-[12.5px] text-sol-red" data-vault-group-error>{error}</p>}
      {groups.length === 0 ? (
        <p className="text-[12.5px] text-sol-text-dim">{t("No groups yet.")}</p>
      ) : (
        groups.map((g) => <GroupCard key={g._id} group={g} admin={edits} roster={roster} onChange={(c) => { setError(null); setChange(c); }} onError={setError} />)
      )}
      {change && (
        <SwitchReview
          ledger={memberLedger(change)}
          onClose={() => setChange(null)}
          onConfirm={async () => {
            const c = change;
            setChange(null);
            // Adding gives the person every secret the group opens: a passkey confirms it when it opens any.
            const grant = c.member && c.group.secrets.length ? await confirm("access", c.group._id) : undefined;
            if (c.member && c.group.secrets.length && !grant) return;
            try { await setVaultGroupMember(c.group._id, c.user, c.member, grant ?? undefined); } catch (e) { setError(errorText(e)); }
          }}
        />
      )}
    </SettingsPanel>
  );
}
