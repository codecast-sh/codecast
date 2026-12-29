// Settings › Vault access: whether the team's Vault opens to its admins only
// (teams.vault_admins_only, convex vaultAccess.setAdminsOnly). On narrows every
// secret open to the whole team and is what a new one lands with, so it goes
// through the shared review with the server's count of what closes and to whom.
// Off is one press: it opens nothing, it only stops new ones landing that way.
import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useT } from "../../hooks/useI18n";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useVaultAdminsOnly } from "../../hooks/useSyncSecrets";
import { vaultAdminsOnlyLedger } from "../../lib/vaultAdminsOnly";
import { useInboxStore } from "../../store/inboxStore";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./ui";

export function VaultAdminsOnly({ teamId, edits, onError }: { teamId: string; edits: boolean; onError: (e: unknown | null) => void }) {
  const t = useT();
  const on = useVaultAdminsOnly(teamId);
  const teamName = useInboxStore((s) => s.teams.find((x: any) => x?._id === teamId)?.name ?? "Team");
  const setOn = useInboxStore((s) => s.setVaultAdminsOnly);
  const { data: preview } = useQueryNoThrow(api.vaultAccess.adminsOnlyPreview, edits && !on ? { team_id: teamId as any } : "skip");
  const [saving, setSaving] = useState(false);
  const save = async (next: boolean) => {
    setSaving(true);
    onError(null);
    try { await setOn(teamId, next); } catch (e) { onError(e); } finally { setSaving(false); }
  };
  return (
    <SettingsSection title={t("Vault")} icon={ShieldCheck}>
      <SettingsRow label={t("Admins only")}>
        <ConsequentialSwitch
          on={on}
          ledger={vaultAdminsOnlyLedger(teamName, preview as any)}
          onTurnOn={() => void save(true)}
          onTurnOff={() => void save(false)}
          trigger={({ on, press, reviewing }) => (
            <span aria-haspopup="dialog" aria-expanded={reviewing} data-vault-admins-only={on ? "on" : "off"}>
              <Switch checked={on} disabled={!edits || saving} onCheckedChange={press} aria-label={t("Admins only")} />
            </span>
          )}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
