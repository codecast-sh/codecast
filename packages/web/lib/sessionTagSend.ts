// Bringing teammates someone @-tagged into a session they cannot see (convex
// sessionTags.ts). The tag itself is told from the send path; what waits here
// is the runner's bring-in: the request card beside their composer
// (CollabRequestBanner) opens the review (components/SessionTagReview), never
// one bare press, and its confirm grants it (store bringIntoSession).

import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";

export type BringIn = { conversationId: string; people: Array<{ id: string; name: string }> };

// The bring-in waiting on its review (one at a time), read by components/SessionTagReview.
let pending: BringIn | null = null;
const listeners = new Set<() => void>();
export function openBringIn(next: BringIn | null): void {
  pending = next;
  for (const l of listeners) l();
}
export const pendingBringIn = (): BringIn | null => pending;
export const subscribeBringIn = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

// Bring-ins on their way to the server, so the request card cannot start the same one twice.
const inFlight = new Set<string>();
const flightKey = (conversationId: string, userId: string) => `${conversationId}:${userId}`;
export const bringingIn = (conversationId: string, userId: string): boolean => inFlight.has(flightKey(conversationId, userId));
function setFlight(conversationId: string, people: BringIn["people"], on: boolean): void {
  for (const p of people) on ? inFlight.add(flightKey(conversationId, p.id)) : inFlight.delete(flightKey(conversationId, p.id));
  for (const l of listeners) l();
}

export async function bringIntoSession({ conversationId, people }: BringIn): Promise<void> {
  // A failed dispatch is reported by the outbox itself.
  setFlight(conversationId, people, true);
  const res = (await useInboxStore.getState().bringIntoSession(conversationId, people.map((p) => p.id)).catch(() => null)) as { brought: Array<{ name: string }> } | { error: string } | null;
  setFlight(conversationId, people, false);
  if (!res) return;
  if ("error" in res) toast.error(res.error);
  else if (res.brought.length) toast.success(tActive("Brought in {names}", { names: res.brought.map((p) => p.name).join(", ") }));
}
