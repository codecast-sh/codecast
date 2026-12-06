// "Already saved as …" under a value being typed (docs/architecture/vault.md
// "Same value"): once the value is complete and has rested a moment, the
// server compares its keyed digest with what the workspace already holds. The
// value goes only to that action, which stores and records nothing.
import { useState } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { SecretKind, SecretPayload } from "@codecast/shared/contracts/secrets";
import { useSampleVault } from "../components/secrets/sampleVault";
import { useWatchEffect } from "./useWatchEffect";

const SETTLE_MS = 400;

type Holder = { name: string; short_id: string };

/** The secret in `where` already holding `payload` (other than `except`), once the typing settles; null while unknown or none. */
export function useSameValue(kind: SecretKind, payload: SecretPayload | null, where: { team_id?: string; personal?: boolean }, except?: string): Holder | null {
  const sameValue = useAction(api.secretDigests.sameValue);
  const sample = useSampleVault();
  const [hit, setHit] = useState<{ key: string; holder: Holder | null } | null>(null);
  const key = payload && kind !== "signin" && !sample ? JSON.stringify([kind, payload, where.team_id ?? null, !!where.personal, except ?? null]) : null;
  useWatchEffect(() => {
    if (!key) return;
    let live = true;
    const timer = setTimeout(() => {
      sameValue({ kind, payload, ...(where.team_id ? { team_id: where.team_id as any } : {}), ...(where.personal ? { personal: true } : {}), ...(except ? { except } : {}) })
        .then((holder) => live && setHit({ key, holder }))
        .catch(() => live && setHit({ key, holder: null }));
    }, SETTLE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key]);
  return hit && hit.key === key ? hit.holder : null;
}

/** The line under a value field that names where the same value already lives, with a link to it. */
export function SameValueLine({ holder }: { holder: Holder | null }) {
  if (!holder) return null;
  return (
    <div className="mt-1 text-meta text-sol-yellow" data-vault-same-value={holder.short_id}>
      Already saved as{" "}
      <Link href={`/vault?s=${holder.short_id}`} className="font-mono underline underline-offset-2 hover:text-sol-text">
        {holder.name}
      </Link>
    </div>
  );
}
