"use client";

// The /priorities live line: the viewer's newest call in the last twelve
// hours whose summary feeds their priorities (priorities.callLine). "Weekly
// sync ended · listening" while it is on its way to them, then what the call
// listener did with it ("noted on pri-3", "started pri-7", "nothing for your
// priorities"). For someone the listener is not on for, their pass's output is
// not per call, so the line is gone once it stops listening. It leaves by
// itself when the window ends: nothing to dismiss.

import Link from "next/link";
import { Loader2 } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { callPathRef } from "@codecast/shared/contracts";
import { CALL_LINE_WINDOW_MS, type PriorityCallLine } from "@codecast/shared/contracts/priorities";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { callTitle } from "../../lib/calls/roomLabels";
import { useInboxStore } from "../../store/inboxStore";
import { EntityIdPill } from "../EntityIdPill";

const api = _api as any;

/** What the line says at `now`: listening, what the listener did, or nothing. */
export function callLineState(line: PriorityCallLine | null | undefined, now: number): "listening" | "heard" | null {
  if (!line || now - line.ended_at > CALL_LINE_WINDOW_MS) return null;
  if (line.until !== null && line.until > now) return "listening";
  return line.heard ? "heard" : null;
}

const pills = (ids: string[]) => ids.map((id) => <EntityIdPill key={id} shortId={id} />);

export function CallLiveLine() {
  const line = useQueryNoThrow(api.priorities.callLine, {}, { remember: true }).data as PriorityCallLine | null | undefined;
  // Re-reads when the state changes on the clock alone: a wait runs out, or the window ends.
  const now = useNowWhen((t) => String(callLineState(line, t)), 30_000);
  const title = useInboxStore((s) => (line ? callTitle(line.call as any, s as any) : ""));
  const state = callLineState(line, now);
  if (!line || !state) return null;
  const heard = line.heard ?? { noted: [], started: [] };
  return (
    <div data-call-live-line={state} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-4 py-1.5 text-meta text-sol-text-dim">
      <Link href={`/calls/${callPathRef(line.call)}`} className="min-w-0 truncate font-medium text-sol-text hover:underline">
        {title}
      </Link>
      <span>ended ·</span>
      {state === "listening" ? (
        <span className="flex items-center gap-1">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          listening
        </span>
      ) : heard.noted.length + heard.started.length === 0 ? (
        <span>nothing for your priorities</span>
      ) : (
        <>
          {heard.noted.length > 0 && <span className="flex items-center gap-1">noted on {pills(heard.noted)}</span>}
          {heard.noted.length > 0 && heard.started.length > 0 && <span>·</span>}
          {heard.started.length > 0 && <span className="flex items-center gap-1">started {pills(heard.started)}</span>}
        </>
      )}
    </div>
  );
}
