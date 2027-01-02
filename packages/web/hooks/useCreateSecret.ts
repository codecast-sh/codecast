import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { ADMINS_NAME, type GrantTo } from "@codecast/shared/contracts/secretAccess";
import type { LoginPayload, SecretKind, SecretMeta } from "@codecast/shared/contracts/secrets";
import { useVaultAdminsOnly, useVaultGroups, type VaultScope } from "./useSyncSecrets";
import { seatInTeam } from "../lib/activeTeam";
import { useInboxStore } from "../store/inboxStore";
import { useSampleVault } from "../components/secrets/sampleVault";
import { vaultFailure } from "../components/secrets/vaultModel";

/** The admins, a person or a group a new value is restricted to; `role` is Can use unless a proposal said Can manage. */
export type OnlyPick = { to: GrantTo; name: string; role?: "use" | "manage" };

/** Who a value that names nobody goes to in an admins only Vault: what the pickers show, sent with the write so a switch turned meanwhile changes nothing the person saw. */
export const ADMINS_PICK: OnlyPick = { to: { admins: true }, name: ADMINS_NAME, role: "manage" };
/** The access a write carries for its picks. */
export const accessOfPicks = (picks: OnlyPick[]) => ({ team: "none" as const, grants: picks.map((p) => ({ to: p.to, role: p.role ?? ("use" as const) })) });

/**
 * The person who asked for a team secret, while it is still a request: the
 * server keeps them at Can use whatever the fill's access says
 * (accessForWrite), so a surface naming who gets the value names them too.
 * Null for the viewer's own request, and for someone who has left the team.
 */
function useRequestAsker(row: SecretMeta | undefined): { pick: OnlyPick; admin: boolean } | null {
  const teamId = row?.workspace.startsWith("team:") ? row.workspace.slice(5) : null;
  const id = row?.status === "requested" ? row.requested_by : undefined;
  const mine = useInboxStore((s) => String(s.currentUser?._id ?? "") === id);
  const seat = useInboxStore((s) => seatInTeam(s, teamId, id));
  if (!teamId || !id || mine || seat === null) return null;
  return { pick: { to: { user: id }, name: row!.requested_by_name ?? "Someone", role: "use" }, admin: seat === "admin" };
}

/**
 * The person who asked, when the audience a surface shows does not hold them:
 * the server keeps them at Can use anyway, so the surface names them beside
 * it. `audience` null is everyone in the team.
 */
export function useKeptAsker(row: SecretMeta | undefined, audience: OnlyPick[] | null): OnlyPick | null {
  const asker = useRequestAsker(row);
  const groups = useVaultGroups(asker ? row!.workspace.slice(5) : null);
  if (!asker || !audience) return null;
  const id = asker.pick.to.user;
  const holds = (to: GrantTo) => (to.admins ? asker.admin : to.user ? to.user === id : !!groups.find((g) => g._id === to.group)?.people.some((p) => p._id === id));
  return audience.some((p) => holds(p.to)) ? null : asker.pick;
}

/** Paint the row, create it, and settle the stub on the answer. Resolves with the error sentence, or null. A sample Vault adds it to the sample. */
export function useCreate(scope: VaultScope) {
  const create = useAction(api.secrets.create);
  const me = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : ""));
  const sample = useSampleVault();
  const adminsOnly = useVaultAdminsOnly(scope.team?.id);
  return async (where: "team" | "personal", fields: { name: string; kind: SecretKind; payload: unknown; env?: string[]; sites?: string[]; note?: string }, only?: OnlyPick[]) => {
    if (sample) return sample.create(where, fields);
    const { stageSecret, settleSecretStub } = useInboxStore.getState();
    const now = Date.now();
    const stubId = `sec_stub_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const team = where === "team" ? scope.team : null;
    const { payload, ...meta } = fields;
    // Picked people or groups, or the admins an admins only Vault defaults to: restricted from the moment the value lands, the author managing it (the server adds them).
    const restrict = !team ? null : only?.length ? only : adminsOnly ? [ADMINS_PICK] : null;
    const access = restrict ? accessOfPicks(restrict) : undefined;
    stageSecret({
      _id: stubId,
      short_id: undefined as unknown as string,
      status: "ready",
      workspace: team ? team.key : scope.personal!,
      team_id: team?.id,
      created_by: me,
      created_at: now,
      updated_at: now,
      ...meta,
      env: meta.env?.length ? meta.env : undefined,
      sites: meta.sites?.length ? meta.sites : undefined,
      note: meta.note?.trim() || undefined,
      has_otp: fields.kind === "login" ? !!(payload as LoginPayload).totp_seed : undefined,
      ...(restrict ? { role: "manage" as const, access: { team: "none" as const, grants: [...restrict.map((p) => ({ to: p.to, role: p.role ?? ("use" as const), name: p.name })), { to: { user: me }, role: "manage" as const, name: "You" }] } } : {}),
    } as SecretMeta);
    const res: any = await create({ ...fields, ...(access ? { access } : {}), ...(team ? { team_id: team.id as any } : { personal: true }) }).catch(vaultFailure);
    settleSecretStub(stubId, res?.error ? null : res.short_id);
    return res?.error ? (res.error as string) : null;
  };
}
