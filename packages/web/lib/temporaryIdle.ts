// What shortening the idle limit does to the sessions running now (shared/contracts sessionsExpiringSooner), read from the store when
// the person picks a limit. The web's section and the phone's sheet ask here before they write, and ask the person when it is more than
// nothing.
import { sessionsExpiringSooner } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../store/inboxStore";

/** Null until the person's own limit has loaded: what a shorter limit would move is not known before it, and the default is no answer
 *  (the controls wait for it: useTemporaryIdleKnown). */
export function idleChangeEffect(nextMs: number, now: number = Date.now()): { count: number; soonest: number | null } | null {
  const s = useInboxStore.getState() as any;
  const current = s.temporarySettings?.idle_ms;
  if (typeof current !== "number") return null;
  const rows = Object.values(s.temporarySessions ?? {}).map((r: any) => ({ phase: r.phase, created_at: r.created_at, lastActive: (s.sessions?.[r._id] ?? s.conversations?.[r._id])?.updated_at }));
  return sessionsExpiringSooner(rows, current, nextMs, now);
}
