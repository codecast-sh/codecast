// The viewer's own sessions on a task, newest linked first: the ones that can shepherd it.
import { useMemo } from "react";
import { ownsConversationAccount, taskLinkedConversationIds } from "../lib/liveEntities";
import { useInboxStore } from "../store/inboxStore";

type TaskLike = { created_from_conversation?: string | null; conversation_ids?: string[] | null };

/**
 * Whose session it is for a shepherd: the account that started it, which is what taskShepherd.set judges. A session row can say
 * `is_own` for a person ASSIGNED to steer it (the detail answer counts the owners), and the server refuses such a session, so
 * `user_id` decides wherever the row has it.
 */
function ownsTheSession(conv: { user_id?: unknown; is_own?: boolean } | null | undefined, myId: unknown): boolean {
  if (conv?.user_id != null && myId != null) return String(conv.user_id) === String(myId);
  return ownsConversationAccount(conv, myId);
}

export function useOwnTaskSessions(task: TaskLike): Array<{ id: string; title: string }> {
  const ids = useMemo(() => taskLinkedConversationIds(task), [task.created_from_conversation, task.conversation_ids]);
  // A digest of what the picker shows, so a heartbeat on any session re-renders nothing here.
  const sig = useInboxStore((s) => ids.map((id) => {
    const conv = (s as any).conversations?.[id];
    const row = (s as any).sessions?.[id];
    return ownsTheSession(conv ?? row, (s as any).currentUser?._id) ? `${id}\u0001${row?.title ?? conv?.title ?? ""}` : "";
  }).filter(Boolean).join("\u0002"));
  return useMemo(() => sig.split("\u0002").filter(Boolean).map((part) => {
    const [id, title] = part.split("\u0001");
    return { id, title: title || "Untitled session" };
  }), [sig]);
}
