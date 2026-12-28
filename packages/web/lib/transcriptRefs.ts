// The objects named in the transcripts a person is most likely to open next:
// the newest messages of the first few conversations of the inbox order, as
// the window holds them (hooks/inboxWarm keeps those messages in the store).
// hooks/useAddressedPrefetch fetches the ones the store lacks.
import { entityRefsInText, type EntityType } from "@codecast/shared/entities";
import type { useInboxStore } from "../store/inboxStore";

type State = ReturnType<typeof useInboxStore.getState>;
type Message = { _id: string; content?: string };
export type TranscriptRef = { type: EntityType | null; id: string };

/** Conversations read, from the top of the list, and the newest messages of each: about what the first screen of an opened thread draws. */
export const TRANSCRIPTS = 20;
export const TRANSCRIPT_TAIL = 12;
/** The most references asked for in one pass, nearest the top of the list first. */
export const TRANSCRIPT_REFS_MAX = 60;

// A message's refs, read once: message rows keep their identity until they change.
const refsOfMessage = new WeakMap<object, TranscriptRef[]>();
function refsOf(m: Message): TranscriptRef[] {
  let refs = refsOfMessage.get(m);
  if (!refs) refsOfMessage.set(m, (refs = m.content ? entityRefsInText(m.content) : []));
  return refs;
}

let memo: { messages: unknown; order: unknown; refs: TranscriptRef[]; sig: string } | null = null;

function compute(s: State) {
  // warmProtectedIds is the warm loop's own order: what the list shows, top first.
  if (memo && memo.messages === s.messages && memo.order === s.warmProtectedIds) return memo;
  const seen = new Map<string, TranscriptRef>();
  let read = 0;
  for (const id of s.warmProtectedIds) {
    if (read++ >= TRANSCRIPTS || seen.size >= TRANSCRIPT_REFS_MAX) break;
    const tail = ((s.messages[id] ?? []) as Message[]).slice(-TRANSCRIPT_TAIL);
    for (let i = tail.length - 1; i >= 0 && seen.size < TRANSCRIPT_REFS_MAX; i--) {
      for (const ref of refsOf(tail[i])) seen.set(`${ref.type ?? ""}:${ref.id}`, ref);
    }
  }
  memo = { messages: s.messages, order: s.warmProtectedIds, refs: [...seen.values()].slice(0, TRANSCRIPT_REFS_MAX), sig: [...seen.keys()].slice(0, TRANSCRIPT_REFS_MAX).join(",") };
  return memo;
}

export const transcriptRefs = (s: State): TranscriptRef[] => compute(s).refs;
/** Changes only when the set of named objects does, so a streamed token wakes nobody. */
export const transcriptRefsSig = (s: State): string => compute(s).sig;
