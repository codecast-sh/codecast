// A role's standing session starts a fresh transcript each time the role gets
// a new seat (a fresh restart, a session picked in Settings), so its top
// carries the sessions that held the role before, where its earlier work is.
import Link from "next/link";
import { api } from "@codecast/convex/convex/_generated/api";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";

const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function PreviousRoleSeats({ conversationId, convLink }: { conversationId: string; convLink: (id: string) => string }) {
  const result = useQueryNoThrow(api.orgChanges.previousSeats, { conversation_id: conversationId }).data;
  if (!result || result.seats.length === 0) return null;
  return (
    <div className="conv-col mx-auto px-2 sm:px-3 md:px-4 pt-2 pb-1" data-previous-role-seats>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-sol-text-dim">
        <span>Earlier {result.role_name} sessions</span>
        {result.seats.map((s) => (
          <Link
            key={s.conversation_id}
            href={convLink(s.conversation_id)}
            className="inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 border border-sol-border/40 text-sol-cyan/80 hover:text-sol-cyan hover:border-sol-cyan/40 transition-colors tabular-nums"
          >
            {day(s.started_at)}{s.left_at ? ` – ${day(s.left_at)}` : ""}
            {s.message_count != null && <span className="text-sol-text-dim">{s.message_count.toLocaleString()} msgs</span>}
          </Link>
        ))}
      </div>
    </div>
  );
}
