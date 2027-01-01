import { usePausedRunGoing } from "../hooks/usePausedRunGoing";

/** The green dot a running trigger wears, drawn beside the paused look of a trigger whose run is still going, and nothing otherwise.
 *  A leaf, so only its own dot re-renders. Every mounted dot rides the one shared 15 s tick, whatever the trigger's status. */
export function PausedRunDot({ task, className = "w-1.5 h-1.5 rounded-full bg-sol-green" }: { task: { _id?: string; status: string; lease_holder?: string | null; lease_expires_at?: number | null }; className?: string }) {
  return usePausedRunGoing(task) ? <span className={className} /> : null;
}
