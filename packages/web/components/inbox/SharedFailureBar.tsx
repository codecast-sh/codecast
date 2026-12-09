/**
 * One line above Needs You's cards for sessions that failed for the same
 * reason (lib/sessionStatus groupSharedFailures, the word each card reads):
 * it names the failure and the count, and one press stashes them all, the
 * same reversible gesture as the selection bar's Stash. The cards stay, so
 * any one can still be opened first.
 */

import { Archive } from "lucide-react";

export function SharedFailureBar({ label, ids, onStash }: { label: string; ids: string[]; onStash: (ids: string[]) => void }) {
  const n = ids.length;
  return (
    <div data-cc-shared-failure={label} className="mx-2 my-1 flex items-center gap-2 rounded-md border border-sol-red/40 bg-sol-red/[0.06] px-3 py-1.5 text-[13px]">
      <span className="font-semibold text-sol-text">{n} {label}</span>
      <button
        type="button"
        aria-label={`Stash all ${n} ${label} sessions`}
        title="Set them aside in Stashed; restore any from there"
        onClick={() => onStash(ids)}
        className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-sol-text-muted hover:bg-sol-bg-highlight hover:text-sol-text"
      >
        <Archive className="h-3 w-3" /> Stash all {n}
      </button>
    </div>
  );
}
