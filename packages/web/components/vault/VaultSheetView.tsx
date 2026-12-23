// A workbook of the vault as a grid. Where the grid draws only part of the file, the same Download the
// file card has sits beside what it says is missing, so the whole file is one press away.
import { FileWarning } from "lucide-react";
import { Suspense } from "react";
import { LazySheetPreview } from "../sheetPreview/LazySheetPreview";
import { freshVaultAssetUrl, type VaultEndpoint } from "../../lib/vault/client";
import { SaveFileButton } from "../sheetPreview/SaveFileButton";
import { FileUnavailable } from "./FileUnavailable";

/**
 * `url` is the address the grid opened with. Download does not reuse it: the capability in it expires, so the press
 * asks the vault for the address as it stands then (`freshVaultAssetUrl`), minting a new capability when none is held.
 */
export function VaultSheetView({ path, title, url, endpoint, vaultId, size, onRetry }: { path: string; title: string; url: string | null; endpoint: VaultEndpoint | null; vaultId: string | null; size?: number; onRetry: () => void }) {
  return (
    <div className="rounded border border-sol-border/30 overflow-hidden">
      <Suspense fallback={null}>
        <LazySheetPreview
          url={url}
          name={title}
          size={size}
          height="70vh"
          actions={url ? <SaveFileButton url={() => (endpoint && vaultId ? freshVaultAssetUrl(endpoint, vaultId, path) : null)} name={title} /> : undefined}
          failure={({ message }) => <FileUnavailable path={path} icon={<FileWarning className="w-8 h-8 text-sol-yellow opacity-70" />} title={message} onRetry={onRetry} />}
        />
      </Suspense>
    </div>
  );
}
