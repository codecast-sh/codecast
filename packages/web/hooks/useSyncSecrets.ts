// Vault secrets: feeder + reader.
//
// One snapshot query (registry entry `secrets`) carries every secret the
// viewer can read, metadata only, mounted once by HostFeeders. The page shows
// a team's secrets beside the viewer's personal ones, so the reader spans both
// workspace keys. Under a sample Vault (components/secrets/sampleVault, an
// agent's tab) every reader and writer here answers from the sample instead,
// and no query or action runs.

import { isAdminOfTeam } from "../lib/activeTeam";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { grantKey, type AccessInput } from "@codecast/shared/contracts/secretAccess";
import { payloadFingerprint, type SecretMeta, type SecretPayload, type SecretVersionMeta } from "@codecast/shared/contracts/secrets";
import { fillRequest, isStaged, stagedSwap, vaultFailure } from "../components/secrets/vaultModel";
import { useSampleVault, type SampleVault } from "../components/secrets/sampleVault";
import { usePresence } from "../lib/passkeyPresence";
import { useSyncCollection } from "./useSyncCollection";
import { useWorkspacesCollection } from "./useWorkspaceCollection";
import { useInboxStore } from "../store/inboxStore";
import { syncMetaKey } from "./syncMetaKeys";
import { useWatchEffect } from "./useWatchEffect";
import { useSwitchWorkspace } from "./useSwitchWorkspace";

/** Stamped when the feeder's first answer lands; syncMeta persists and replicates, so every window reads it. */
const SECRETS_FED = syncMetaKey("secrets", "viewer");

export function useSyncSecrets(enabled = true) {
  const { ready } = useSyncCollection("secrets", api.secrets.list, enabled ? {} : "skip");
  const recordSyncMeta = useInboxStore((s) => s.recordSyncMeta);
  useWatchEffect(() => {
    if (ready) recordSyncMeta(SECRETS_FED, { backfilledAt: Date.now() });
  }, [ready]);
  // A secret that became locked to this viewer leaves no activity or previous values behind in this browser. A team
  // admin still reads a locked secret's activity (secrets.events), so theirs stays. The selector is the map itself, so
  // the walk runs when the secrets feed changes it, never on other store updates.
  const secrets = useInboxStore((s) => (s as any).secrets);
  useWatchEffect(() => {
    const state = useInboxStore.getState() as any;
    const history = (state.secretHistory ?? {}) as Record<string, unknown>;
    for (const r of Object.values(secrets ?? {}) as any[]) {
      if (!r?.locked || isAdminOfTeam(state, String(r.workspace ?? "").startsWith("team:") ? String(r.workspace).slice(5) : null)) continue;
      for (const key of [`events:${r._id}`, `versions:${r._id}`]) if (history[key]) state.stageSecretHistory(key, undefined);
    }
  }, [secrets]);
}

const noSubscribe = () => () => {};

/** What `read` answers from the sample Vault this tree shows, kept current; undefined under the real one. */
function useSampleRead<T>(read: (sample: SampleVault) => T): T | undefined {
  const sample = useSampleVault();
  return useSyncExternalStore(sample?.subscribe ?? noSubscribe, () => (sample ? read(sample) : undefined), () => undefined);
}

/** A team's Vault groups (vaultAccess.listGroups) into the store; the team's groups the answer lacks are dropped. Mounted by the surfaces that show groups. */
export function useSyncVaultGroups(teamId: string | null | undefined) {
  const sample = useSampleVault();
  const key = teamId ? `team:${teamId}` : null;
  const dropAbsent = useCallback((row: any) => !!key && row?.workspace === key, [key]);
  useSyncCollection("vaultGroups", api.vaultAccess.listGroups, teamId && !sample ? { team_id: teamId as any } : "skip", { dropAbsent });
}

export type VaultGroup = { _id: string; workspace: string; name: string; people: { _id: string; name: string }[]; secrets: { _id: string; short_id: string; name: string }[] };
const groupSig = (g: VaultGroup) => `${g.name}|${g.people.map((p) => p._id).join(",")}|${g.secrets.map((x) => x._id).join(",")}`;

/** A team's groups, by name. The sample Vault has none. */
export function useVaultGroups(teamId: string | null | undefined): VaultGroup[] {
  const rows = useWorkspacesCollection<VaultGroup>("vaultGroups", groupSig, [teamId ? `team:${teamId}` : null]);
  return useMemo(() => rows.slice().sort((a, b) => a.name.localeCompare(b.name)), [rows]);
}

/** Whether a team's Vault is admins only: a new secret that names nobody goes to its admins (teams.vault_admins_only). */
export function useVaultAdminsOnly(teamId: string | null | undefined): boolean {
  return useInboxStore((s) => !!teamId && !!s.teams.find((x: any) => x?._id === teamId)?.vault_admins_only);
}

/** The server has answered for the Vault on this device, so an empty store means an empty Vault. */
export function useSecretsLoaded(): boolean {
  const fed = useInboxStore((s) => !!s.syncMeta?.[SECRETS_FED]?.backfilledAt);
  return !!useSampleVault() || fed;
}

/** Rows re-render on the fields the list and the detail panel show. */
export const secretSig = (s: SecretMeta) =>
  `${s.name}|${s.status}|${s.short_id ?? ""}|${(s.env ?? []).join(",")}|${(s.sites ?? []).join(",")}|${s.note ?? ""}|${s.updated_at}|${s.value_updated_at ?? 0}|${s.last_used_at ?? 0}|${s.use_count ?? 0}|${s.kind}|${s.ask_first ? 1 : 0}|${s.version_count ?? 0}|${s.fingerprint ?? ""}|${s.signin_expires_at ?? 0}|${s.has_otp ?? ""}|${s.updated_by_name ?? ""}|${s.touch_id ? 1 : 0}|${s.renewal ? `${s.renewal.at}:${s.renewal.why}` : ""}|${s.role ?? ""}|${s.locked ? 1 : 0}|${s.exposed ? 1 : 0}|${accessSig(s)}`;

/** Who a row is open to and who is asking, short: a change there repaints the row with no other field moving. */
const accessSig = (s: SecretMeta) =>
  s.access || s.access_asks
    ? `${s.access?.team ?? ""}:${(s.access?.grants ?? []).map((g) => `${grantKey(g.to)}=${g.role}/${g.name}/${g.people ?? ""}`).join(",")}:${(s.access_asks ?? []).map((a) => `${a.by}@${a.at}`).join(",")}`
    : "";

/** Where a new secret can go: a team (the active one unless another is named) by key, id and name, and the viewer's own workspace. */
export type VaultScope = { team: { key: string; id: string; name: string } | null; personal: string | null };

export function useVaultScope(teamId?: string | null): VaultScope {
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id ?? null);
  const userId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const id = teamId === undefined ? activeTeamId : teamId;
  const name = useInboxStore((s) => (id ? (s.teams ?? []).find((t: any) => String(t._id) === id)?.name ?? "Team" : null));
  const personal = userId ? `user:${userId}` : null;
  const scope = useMemo(() => ({ team: id && name ? { key: `team:${id}`, id, name } : null, personal }), [id, name, personal]);
  return useSampleVault()?.scope ?? scope;
}

/** The Vault's rows: the team's in that scope (the active one unless another is named) beside the viewer's own. */
export function useSecrets(teamId?: string | null): SecretMeta[] {
  const { team, personal } = useVaultScope(teamId);
  const rows = useWorkspacesCollection<SecretMeta>("secrets", secretSig, [team?.key ?? null, personal]);
  return useSampleRead((s) => s.rows()) ?? rows;
}

/** Every secret the viewer holds, in each of their teams and their own: what a short id in a transcript resolves against. */
export function useHeldSecrets(): SecretMeta[] {
  const teamKeys = useInboxStore((s) => (s.teams ?? []).map((t: any) => `team:${t._id}`).join("\n"));
  const personal = useInboxStore((s) => (s.currentUser?._id ? `user:${s.currentUser._id}` : null));
  const keys = useMemo(() => [...(teamKeys ? teamKeys.split("\n") : []), personal], [teamKeys, personal]);
  return useWorkspacesCollection<SecretMeta>("secrets", secretSig, keys);
}

const byId = (rows: SecretMeta[], ref: string) => rows.find((r) => r.short_id === ref || r._id === ref);

/**
 * The secret a Vault link names (?s=sec-N, by short id or id, or by name for
 * one just created here). A row the page shows opens as it is. One the viewer
 * holds in another team switches the active team to it, once per link, so the
 * page opens it there; a team picked by hand while the link is open stays.
 * `missing` once the Vault has loaded and no workspace of theirs holds it.
 */
export function useLinkedSecret(rows: SecretMeta[], ref: string | null): { row: SecretMeta | undefined; missing: boolean } {
  const sample = !!useSampleVault();
  const held = useHeldSecrets();
  const loaded = useSecretsLoaded();
  const switchWorkspace = useSwitchWorkspace();
  const row = ref ? byId(rows, ref) ?? rows.find((r) => r.name === ref) : undefined;
  const elsewhere = ref && !row && !sample ? byId(held, ref) : undefined;
  const team = elsewhere?.workspace.startsWith("team:") ? elsewhere.workspace.slice("team:".length) : null;
  const switchedFor = useRef<string | null>(null);
  useWatchEffect(() => {
    if (!ref) switchedFor.current = null;
    if (!ref || !team || switchedFor.current === ref) return;
    switchedFor.current = ref;
    void switchWorkspace(team);
  }, [ref, team]);
  return { row, missing: !!ref && !row && !elsewhere && loaded };
}

export type SecretEvent = Extract<FunctionReturnType<typeof api.secrets.events>, unknown[]>[number];
type SecretHistory = { events: SecretEvent; versions: SecretVersionMeta };

/**
 * A secret's activity or previous values for its detail panel: the live query
 * feeds the store (secretHistory) and the panel paints from there, so a secret
 * opened before shows its last answer at once. `rows` is undefined until there
 * is an answer, cached or fresh; `error` is the query's terminal failure.
 */
export function useSecretHistory<L extends keyof SecretHistory>(list: L, id: string, enabled: boolean) {
  const key = `${list}:${id}`;
  const query = list === "events" ? api.secrets.events : api.secrets.versions;
  // A stable select: the feeder applies again whenever it changes, and a fresh
  // one each render would write the last answer back over a staged press.
  const select = useCallback((data: unknown) => (Array.isArray(data) ? [{ _id: key, rows: data }] : []), [key]);
  const sample = useSampleVault();
  const { error, retry } = useSyncCollection("secretHistory", query, enabled && !sample ? { ref: id } : "skip", { select });
  const stored = useInboxStore((s) => (s as any).secretHistory?.[key]?.rows);
  const sampled = useSampleRead((s) => s.history(key));
  return { rows: (sample ? sampled : stored) as SecretHistory[L][] | undefined, error, retry };
}

/** Fills a requested secret: the row reads ready at once and goes back to requested on a refusal (fillRequest). */
export function useFillRequest() {
  const fulfill = useAction(api.secrets.fulfill);
  const stage = useInboxStore((s) => s.stageSecret);
  const sample = useSampleVault();
  return async (row: SecretMeta, payload: SecretPayload, access?: AccessInput) => (sample ? sample.fill(row, payload) : fillRequest(row, payload, { stage, fulfill }, access));
}

/** The value a swap shows, held over the list's pushes until the server's row carries it (a refusal holds the old one, which the next push retires). */
const SWAP_HOLD = ["fingerprint"] as const;

const historyOf = (key: string) => (useInboxStore.getState() as any).secretHistory?.[key]?.rows as object[] | undefined;

/**
 * Replaces a secret's value (rotate) or puts a kept one back (restore),
 * local-first: the row, its Activity and its Previous show the swap at once
 * (stagedSwap), its new lines pending until the server answers them, and a
 * refusal puts all three back. The value goes only to the action. Answers the
 * refusal's words, or null.
 */
export function useSwapValue() {
  const rotate = useAction(api.secrets.rotate);
  const restore = useAction(api.secrets.restore);
  const stage = useInboxStore((s) => s.stageSecret);
  const stageHistory = useInboxStore((s) => s.stageSecretHistory);
  const sample = useSampleVault();
  return async (row: SecretMeta, swap: { kind: "rotated"; payload: SecretPayload } | { kind: "restored"; version: SecretVersionMeta }): Promise<string | null> => {
    if (sample) return sample.swap(row, swap);
    const keys = { events: `events:${row._id}`, versions: `versions:${row._id}` };
    const before = { events: historyOf(keys.events), versions: historyOf(keys.versions) as SecretVersionMeta[] | undefined };
    const me = useInboxStore.getState().currentUser?.name ?? "You";
    const staged = stagedSwap(row, swap.kind === "rotated" ? { kind: "rotated", fingerprint: payloadFingerprint(row.kind, swap.payload) } : swap, { me, now: Date.now(), ...before });
    stage(staged.row, SWAP_HOLD);
    stageHistory(keys.events, staged.events);
    if (staged.versions) stageHistory(keys.versions, staged.versions);
    const res: any = await (swap.kind === "rotated" ? rotate({ ref: row._id, payload: swap.payload }) : restore({ ref: row._id, version: swap.version._id })).catch(vaultFailure);
    if (!res?.error) return null;
    stage(row, SWAP_HOLD);
    stageHistory(keys.events, before.events);
    if (staged.versions) stageHistory(keys.versions, before.versions);
    return String(res.error);
  };
}

/** A value swap pressed here that the server has not answered in Activity yet. */
export function useSwapPending(id: string): boolean {
  return useInboxStore((s) => !!((s as any).secretHistory?.[`events:${id}`]?.rows as object[] | undefined)?.some(isStaged));
}

/** A guard's field lock while the server has not echoed a press: its value is the one pressed. */
export function useAskFirstLock(id: string, field: "ask_first" | "touch_id" = "ask_first"): { value?: unknown; ts: number } | undefined {
  return useInboxStore((s) => s.pending[`secrets:${id}:${field}`] as { value?: unknown; ts: number } | undefined);
}

/**
 * A secret's one-press writes: edit its name, env vars, sites or note, remove
 * it (`only: "requested"` is a decline), and switch Ask first and Passkey.
 * Turning Passkey off, or Ask first off on a passkey secret, confirms with a
 * passkey first (lib/passkeyPresence). The store's local-first actions, or the
 * sample's.
 */
export function useVaultActions() {
  const sample = useSampleVault();
  const updateSecretMeta = useInboxStore((s) => s.updateSecretMeta);
  const removeSecret = useInboxStore((s) => s.removeSecret);
  const setSecretAskFirst = useInboxStore((s) => s.setSecretAskFirst);
  const setSecretTouchId = useInboxStore((s) => s.setSecretTouchId);
  const confirm = usePresence();
  return useMemo(
    () =>
      sample
        ? { updateMeta: sample.updateMeta, remove: sample.remove, setAskFirst: sample.setAskFirst, setTouchId: sample.setTouchId }
        : {
            updateMeta: updateSecretMeta,
            remove: removeSecret,
            setAskFirst: (id: string, on: boolean) =>
              on || !useInboxStore.getState().secrets[id]?.touch_id
                ? setSecretAskFirst(id, on)
                : void confirm("ask_first_off", id).then((grant) => grant && setSecretAskFirst(id, false, grant)),
            setTouchId: (id: string, on: boolean) => (on ? setSecretTouchId(id, true) : void confirm("touch_id_off", id).then((grant) => grant && setSecretTouchId(id, false, grant))),
          },
    [sample, updateSecretMeta, removeSecret, setSecretAskFirst, setSecretTouchId, confirm],
  );
}
