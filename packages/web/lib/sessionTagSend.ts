// After a send that @-names a teammate (shared/contracts/sessionTags.ts), tell
// them (store tagIntoSession → convex sessionTags.ts) and say what happened:
// who was told, and who cannot see this session yet. An owner brings those in
// through the review (components/SessionTagReview), never with one bare press.

import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { hasSessionTagRefs, type SessionTagResult } from "@codecast/shared/contracts/sessionTags";
import { useInboxStore } from "../store/inboxStore";

export type BringIn = { conversationId: string; content: string; people: Array<{ id: string; name: string }> };

// The bring-in waiting on its review (one at a time), read by components/SessionTagReview.
let pending: BringIn | null = null;
const listeners = new Set<() => void>();
export function openBringIn(next: BringIn | null): void {
  pending = next;
  for (const l of listeners) l();
}
export const pendingBringIn = (): BringIn | null => pending;
export const subscribeBringIn = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

const names = (people: Array<{ name: string }>) => people.map((p) => p.name).join(", ");

export async function tagAfterSend(conversationId: string, content: string, bringIn: string[] = []): Promise<void> {
  if (!hasSessionTagRefs(content)) return;
  // A failed dispatch is reported by the outbox itself.
  const res = (await useInboxStore.getState().tagIntoSession(conversationId, content, bringIn).catch(() => null)) as SessionTagResult | { error: string } | null;
  if (!res || "error" in res) return;
  if (res.tagged.length) toast.success(tActive("Tagged {names}", { names: names(res.tagged) }));
  if (!res.need_access.length) return;
  const who = names(res.need_access);
  if (res.can_bring_in) {
    toast(tActive("{names} can't see this session", { names: who }), {
      action: { label: tActive("Bring in"), onClick: () => openBringIn({ conversationId, content, people: res.need_access }) },
      duration: 12_000,
    });
  } else {
    toast(res.bring_in_blocked === "personal"
      ? tActive("{names} can't see this personal session. Share it with your team to tag them.", { names: who })
      : tActive("{names} can't see this session. Its owner can bring them in.", { names: who }));
  }
}
