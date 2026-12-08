// The line under a message whose session waits in the work queue: its place,
// why it waits (shared/contracts waitReason, the rule the queue drains by),
// Start now (the same press as /resources) and Cancel.
import { useState } from "react";
import Link from "next/link";
import { Play } from "lucide-react";
import { toast } from "sonner";
import { queuedWords } from "@codecast/shared/contracts";
import { useQueuedStart } from "../../hooks/useWorkQueue";

export function QueuedStartLine({ conversationId, place, cancel }: { conversationId: string; place: number | null; cancel: React.ReactNode }) {
  const { reason, startNow } = useQueuedStart(conversationId);
  // undefined: not pressed; null: pressed, machine not known yet; a name once the server says where it went.
  const [started, setStarted] = useState<string | null | undefined>(undefined);
  const press = () => {
    setStarted(null);
    startNow().then(
      (on) => {
        setStarted(on ?? "");
        toast.success(on ? `Starting on ${on}` : "Starting");
      },
      (err) => {
        setStarted(undefined);
        toast.error(err instanceof Error ? err.message : "Couldn't start it");
      },
    );
  };
  return (
    <div className="flex items-center flex-wrap gap-2 mt-2 pl-8 text-xs text-sol-text-muted" data-testid="pending-message-waiting-to-start">
      <span className="w-1.5 h-1.5 rounded-full bg-sol-text-dim/70 flex-shrink-0" />
      {started === undefined ? (
        <span>
          Waiting to start · <Link href="/resources#queue" onClick={(e) => e.stopPropagation()} className="underline decoration-sol-text-dim/50 underline-offset-2 hover:decoration-current">{queuedWords(place)}</Link>
          {reason && <span data-testid="pending-message-wait-reason"> · {reason}</span>}
        </span>
      ) : (
        <span>{started ? `Starting on ${started}` : "Starting…"}</span>
      )}
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); press(); }}
        disabled={started !== undefined}
        title="Start it now, whatever the machine's load"
        className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-sol-border/50 px-1.5 py-0.5 text-meta text-sol-text-muted hover:bg-sol-bg-highlight hover:text-sol-text disabled:opacity-60"
      >
        <Play className="size-3" aria-hidden />Start now
      </button>
      {cancel}
    </div>
  );
}
