import { vaultCard } from "@codecast/shared/contracts";
import { useHeldSecrets, useSecretsLoaded } from "../../hooks/useSyncSecrets";
import { useSampleVault } from "./sampleVault";
import { VaultSource } from "./VaultSource";
import { VaultFields } from "./SecretDetail";
import { KindGlyph } from "./parts";

export default function VaultFence({ code }: { code: string }) {
  return <VaultSource><VaultCard shortId={code} /></VaultSource>;
}

function VaultCard({ shortId }: { shortId: string }) {
  const held = useHeldSecrets();
  const loaded = useSecretsLoaded();
  const sample = useSampleVault();
  const { row, status } = vaultCard(sample ? sample.rows() : held, loaded, shortId);
  return (
    <div data-private data-vault-card className="not-prose my-3 max-w-lg rounded-xl border border-sol-border bg-sol-card px-4 py-2 text-sm text-sol-text">
      <div className="flex min-w-0 items-center gap-2 py-1.5">
        {row && <KindGlyph kind={row.kind} />}
        <span className="min-w-0 font-mono font-medium [overflow-wrap:anywhere]">{row?.name ?? "Credential"}</span>
        <span className="ml-auto shrink-0 text-xs text-sol-text-muted">{sample ? "Sample Vault" : "Vault"}</span>
      </div>
      {status || !row ? <div role="status" className="py-1 text-sol-text-muted">{status}</div> :
        <div className="divide-y divide-sol-border/50 border-t border-sol-border/50">
          <VaultFields key={row._id + ":" + row.value_updated_at} row={row} inline />
        </div>}
    </div>
  );
}
