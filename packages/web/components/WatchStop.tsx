// What the chip of a pull request this person's own machine watches says once the watching has stopped: the reason
// (gh signed out, no access, not found, rate limited) or "not checked lately", derived from when it last looked.
// Draws nothing while the machine is looking. docs/architecture/pull-requests.md S7.
import { Power, TriangleAlert } from "lucide-react";
import { watchStopped, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useT } from "../hooks/useI18n";

export function WatchStop({ watch, className = "w-3 h-3" }: { watch: WatchCard | null | undefined; className?: string }) {
  const now = useCoarseNow(60_000);
  const t = useT();
  const stopped = watchStopped(watch, now);
  if (!stopped) return null;
  const words = t(stopped.words);
  const Icon = stopped.kind === "problem" ? TriangleAlert : Power;
  return (
    <span data-watch-stopped={stopped.kind} title={words} className="inline-flex shrink-0">
      <Icon aria-hidden className={`${className} shrink-0 text-sol-orange`} />
      <span className="sr-only">{words}</span>
    </span>
  );
}
