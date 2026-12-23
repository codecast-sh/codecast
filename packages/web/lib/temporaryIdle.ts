// What shortening the idle limit does to the sessions running now (shared/contracts sessionsExpiringSooner), read from the store when
// the person picks a limit. The web's section and the phone's sheet ask here before they write, and ask the person when it is more than
// nothing.
import { sessionsExpiringSooner } from "@codecast/shared/contracts/temporarySessions";
import { DEFAULT_TEMPORARY_IDLE_MS } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../store/inboxStore";

export function idleChangeEffect(nextMs: number, now: number = Date.now()): { count: number; soonest: number | null } {
  const s = useInboxStore.getState() as any;
  const current = s.temporarySettings?.idle_ms ?? DEFAULT_TEMPORARY_IDLE_MS;
  const rows = Object.values(s.temporarySessions ?? {}).map((r: any) => ({ phase: r.phase, created_at: r.created_at, lastActive: (s.sessions?.[r._id] ?? s.conversations?.[r._id])?.updated_at }));
  return sessionsExpiringSooner(rows, current, nextMs, now);
}
