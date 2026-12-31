"use client";
// The hover card of a `chg-N` this window holds no row of: still being read, or not one the reader may see (which reads
// the same as one that does not exist, CH14). A server that cannot say leaves the id alone.
import { useT } from "../../hooks/useI18n";

export function ChangeUnread({ id, denied, reading }: { id: string; denied: boolean; reading: boolean }) {
  const t = useT();
  if (denied) return <div className="text-meta text-sol-text-muted" data-change-denied="">{t("No change {id} you can see", { id })}</div>;
  return (
    <div className="text-meta text-sol-text-dim" aria-busy={reading || undefined}>
      {id}
      {reading ? <span aria-hidden className="mt-2 block h-2 w-3/5 rounded bg-[color-mix(in_srgb,var(--sol-border)_55%,transparent)]" /> : null}
    </div>
  );
}
