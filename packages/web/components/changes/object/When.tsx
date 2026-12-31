"use client";
import { formatDateFull, formatRelative } from "@codecast/shared/time";
import { useCoarseNow } from "../../../hooks/useCoarseNow";

/** When something happened, its whole date on hover. */
export function When({ at }: { at: number }) {
  const now = useCoarseNow(60_000);
  return <time dateTime={new Date(at).toISOString()} title={formatDateFull(at)}>{formatRelative(at, now)}</time>;
}
