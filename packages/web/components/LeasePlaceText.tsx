"use client";

// Where a run's landing stands in its repository's lease line ("6th in line since 13:24", "holds the lease since
// 15:40"), read from the run row's lease_place: every run surface that draws the station running now shows it the same way.

import type { LeasePlace } from "@codecast/shared/contracts/leasePlace";
import { leasePlaceWords } from "@codecast/shared/contracts/leasePlace";
import { useCoarseNow } from "../hooks/useCoarseNow";

const TITLE = "Merges into this repository land one at a time, in the order they asked";

export function LeasePlaceText({ place, className }: { place: LeasePlace; className?: string }) {
  const now = useCoarseNow(60_000);
  return (
    <span className={className} title={TITLE} data-step-lease={place.holds ? "holds" : place.position ?? ""}>
      {leasePlaceWords(place, now)}
    </span>
  );
}
