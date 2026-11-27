// What a file's body area shows when it cannot show the file: too large, a
// type with no preview, a read that failed, a daemon still out of reach. An
// icon, a short title, one dim fact (a size, a status), and the actions that
// get past it: Retry when trying again can help, Reveal when this machine
// holds the file. Shared by the vault views and the code editor's loading
// state, so every dead end on Files has the same shape and a way out.

import type { ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { useVaultStore } from "../../store/vaultStore";
import { fileManagerName } from "../../lib/vault/reveal";
import { RevealButton } from "./VaultFileHeader";
import { buttonVariants } from "../ui/button";

const actionClass = buttonVariants({ variant: "outline", size: "xs" });

export function FileUnavailable({
  path,
  icon,
  title,
  detail,
  onRetry,
}: {
  path: string;
  icon: ReactNode;
  title: string;
  detail?: string;
  onRetry?: () => void;
}) {
  const canReveal = useVaultStore((s) => !!s.endpoint && !s.isRemote);
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-2 py-20 text-center">
      {icon}
      <div className="text-sm text-sol-text-muted">{title}</div>
      {detail && <div className="text-xs tabular-nums text-sol-text-dim">{detail}</div>}
      {(onRetry || canReveal) && (
        <div className="mt-2 flex items-center gap-2">
          {onRetry && (
            <button type="button" className={actionClass} onClick={onRetry}>
              <RotateCw /> Retry
            </button>
          )}
          {canReveal && (
            <RevealButton path={path} className={actionClass}>
              Show in {fileManagerName()}
            </RevealButton>
          )}
        </div>
      )}
    </div>
  );
}
