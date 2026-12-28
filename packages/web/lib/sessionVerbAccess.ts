// Which verbs a person has on a session, for every surface that lists them:
// the command menu, the header's title and menu, the right-click menu and the
// row chords. The server judges the same three questions (convex/dispatch.ts
// applyPatches, buckets.canFileConversation, commandsSession).
//
// - triage: it is in the person's own inbox, so hiding, sleeping or closing it
//   moves their card.
// - control: they run it or own it, so they may steer the agent. A person who
//   handed a session to a teammate still runs it.
// - annotate: they can read it as its owner or a teammate. A name is the
//   session's shared metadata; a pin, a label and an unread mark are the
//   person's own.
import { isForeignSession, ownsConversationAccount } from "./liveEntities";

export type SessionVerbAccess = { triage: boolean; control: boolean; annotate: boolean };

const NONE: SessionVerbAccess = { triage: false, control: false, annotate: false };

type SessionFacts = Parameters<typeof isForeignSession>[0] & { is_own?: boolean; access_level?: string; authorName?: string | null };
type ConversationFacts = { user_id?: string; is_own?: boolean; access_level?: string } | null | undefined;

export function sessionVerbAccess(session: SessionFacts | null | undefined, conv: ConversationFacts, viewerId: string | null | undefined): SessionVerbAccess {
  const row = session ?? (conv as SessionFacts | null | undefined);
  if (!row || !viewerId) return NONE;
  const triage = !row.authorName && !isForeignSession(row, conv ?? row, viewerId);
  const control = triage || ownsConversationAccount({ user_id: row.user_id ?? conv?.user_id, is_own: conv?.is_own ?? row.is_own }, viewerId);
  return { triage, control, annotate: control || (conv?.access_level ?? row.access_level) !== "shared" };
}

/** The same, for a session named by id in the store. */
export function sessionVerbAccessIn(state: any, id: string): SessionVerbAccess {
  return sessionVerbAccess(state.sessions?.[id], state.conversations?.[id], state.currentUser?._id ? String(state.currentUser._id) : null);
}
