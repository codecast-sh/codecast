// Settings › Vault access: whether the team's Vault opens to its admins only
// (teams.vault_admins_only, convex vaultAccess.setAdminsOnly). On narrows every
// secret open to the whole team and is what a new one lands with, so it goes
// through the shared review with the server's count of what closes and to whom.
// The row says how far the closing got, and resumes one that stopped. Closed,
// it names what the whole team can still use, since the switch itself is only
// where a new secret starts.
// Off is one press: it opens nothing, it only stops new ones landing that way.
import { ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useT } from "../../hooks/useI18n";
import { useVaultAdminsOnly } from "../../hooks/useSyncSecrets";
import { useSettingsData } from "../../hooks/useSyncSettings";
import { closingWord, vaultAdminsOnlyLedger } from "../../lib/vaultAdminsOnly";
import { useInboxStore } from "../../store/inboxStore";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./ui";

const ACT = "text-sol-blue hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-blue/50";

/** Names shown of the secrets the whole team can still use; the count says how many there are. */
const SHOWN = 6;

function StillShared({ shared }: { shared: { short_id: string; name: string }[] }) {
  const t = useT();
  return (
    <div data-vault-still-shared={shared.length}>
      {t("Default for new secrets")}
      {shared.length > 0 && (
        <>
          <div className="mt-1.5 text-sol-orange">{t("{count} open to the whole team", { count: shared.length })}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {shared.slice(0, SHOWN).map((s) => (
              <Link key={s.short_id} href={`/vault?s=${s.short_id}`} className="rounded border border-sol-border/60 px-1.5 py-px font-mono text-[12px] text-sol-text-muted hover:text-sol-text">
                {s.name}
              </Link>
            ))}
            {shared.length > SHOWN && <Link href="/vault" className={ACT}>+{shared.length - SHOWN}</Link>}
          </div>
        </>
      )}
    </div>
  );
}

export function VaultAdminsOnly({ teamId, edits, onError }: { teamId: string; edits: boolean; onError: (e: unknown | null) => void }) {
  const t = useT();
  const on = useVaultAdminsOnly(teamId);
  const teamName = useInboxStore((s) => s.teams.find((x: any) => x?._id === teamId)?.name ?? "Team");
  const setOn = useInboxStore((s) => s.setVaultAdminsOnly);
  const { data, ready, error, refused, retry } = useSettingsData("vaultAdminsOnly", edits ? teamId : null);
  // The review counts from the server's answer to this view, never from a cached one.
  const count = refused ? "refused" : error ? { retry } : ready && data ? data : "loading";
  const closing = closingWord(on, data);
  const save = async (next: boolean) => {
    onError(null);
    try { await setOn(teamId, next); } catch (e) { onError(e); }
  };
  return (
    <SettingsSection title={t("Vault")} icon={ShieldCheck}>
      <SettingsRow
        label={t("Admins only")}
        description={error ? (
          <span className="inline-flex items-center gap-2" data-vault-closing="unknown">
            <span className="text-sol-red">{t("Status didn't load")}</span>
            <button type="button" className={ACT} onClick={retry}>{t("Try again")}</button>
          </span>
        ) : closing ? (
          <span className="inline-flex items-center gap-2" data-vault-closing={closing.stopped ? "stopped" : "running"}>
            <span className={closing.stopped ? "text-sol-red" : undefined}>{closing.text}</span>
            {closing.stopped && <button type="button" className={ACT} onClick={() => void save(on)}>{t("Resume")}</button>}
          </span>
        ) : on ? <StillShared shared={data?.shared ?? []} /> : undefined}
      >
        <ConsequentialSwitch
          on={on}
          ledger={vaultAdminsOnlyLedger(teamName, count)}
          onTurnOn={() => void save(true)}
          onTurnOff={() => void save(false)}
          trigger={({ on, press, reviewing }) => (
            <span aria-haspopup="dialog" aria-expanded={reviewing} data-vault-admins-only={on ? "on" : "off"}>
              <Switch checked={on} disabled={!edits} onCheckedChange={press} aria-label={t("Admins only")} />
            </span>
          )}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
