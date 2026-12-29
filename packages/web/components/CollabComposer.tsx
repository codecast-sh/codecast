"use client";

import { withoutSecrets } from "@codecast/shared/contracts/secretShapes";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { useMutation, useConvexAuth } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { Id } from "@codecast/convex/convex/_generated/dataModel";
import { Send, GitFork, Loader2, Check, ShieldQuestion, Lock, Lightbulb, X, Clock } from "lucide-react";
import { useMountEffect } from "../hooks/useMountEffect";
import { useRunnerSilence } from "../hooks/useRunnerSilence";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useDocPresence, type PresenceRow } from "../hooks/useDocPresence";
import { composerPresenceEnabled, hasCoOwner, typingRows, presenceMember, setCoPresent } from "../lib/composerPresence";
import { useOwnersFromStore } from "./OwnersBadge";
import { useInboxStore } from "../store/inboxStore";
import { isConvexId } from "../lib/entityLinks";
import { OverflowFace, PresenceFacepile } from "./PresenceFacepile";
import { SharedQueue } from "./conversation/SharedQueue";
import { ReaderFace } from "./conversation/ReadingMarks";
import { KeyCap } from "./KeyCap";
import { isMac } from "../shortcuts";
import { useJointComposer } from "../hooks/useJointComposer";
import { useComposerAutocomplete, useComposerMentionScope, useExpandMentions } from "../hooks/useComposerAutocomplete";
import { armJointSend } from "../lib/jointSend";
import { parseSideQuestion } from "../lib/builtinCommands";
import { toast } from "sonner";
import type { JointCandidate } from "../lib/jointSend";
import { TypingIndicator } from "./chat/TypingIndicator";
import { rosterIdentity } from "../hooks/useTeamRoster";
import type { ChatMember } from "../lib/chatViews";
import { AvatarImg } from "../lib/avatarCache";
import { TagRequestCard, TaggedWaiting } from "./SessionTagReview";
import { bringIntoSession } from "../lib/sessionTagSend";
import type { ConversationData } from "./conversation/types";
import type { ReactNode } from "react";
import { useSharedDraft, useSharedDraftStatus, typingEditors } from "../hooks/useSharedDraft";
import { SharedCarets } from "./SharedCarets";
import { ConversationChat } from "./conversation/ConversationChat";
import { useConversationChatPeople } from "../hooks/useConversationChatPeople";
import { roleAuthorOf } from "../lib/sessionIdentity";
import { useLiveIdentityRow } from "../hooks/useLiveIdentityRow";
import { useGuestSuggestions, useSessionSuggestions, useSyncMyTeamSuggestions } from "../hooks/useGuestSuggestions";
import { attendingOwnerId } from "../lib/steering";
import { compactDuration, memberDisplayName } from "./presence/memberPresence";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { serverErrorText } from "../lib/errorCause";
import { useIdentityPrefs } from "../hooks/useIdentityPrefs";
import { ReviewBar } from "./ReviewBar";
import { appendToDraft } from "../lib/quoteFormat";
import { writeSacred } from "../lib/composerSacredInput";
import { attachReviewToMessage } from "../lib/reviewActions";
import { teamMembersOf } from "../lib/activeTeam";
// ── Live composer co-presence ────────────────────────────────────────────────
// Thin wrapper over the shared doc_presence hook (hooks/useDocPresence) keyed by a
// synthetic "compose:<conversationId>" id, so each side sees who else is in the box
// and the words they're forming — the "type with me" signal. Broadcast is gated by
// the hook: a collaborator always announces themselves (forceBroadcast), and so
// does an owner of a session with another owner; a sole owner only announces
// once a collaborator has actually appeared, so a solo session writes nothing.

function useComposerPresence(
  conversationId: string,
  draftText: string,
  opts: { enabled: boolean; forceBroadcast: boolean }
): PresenceRow[] {
  // In a shared draft everyone's box holds the same words, so the row carries
  // my caret instead of a draft of my own.
  const shared = useSharedDraftStatus(conversationId);
  // Where I am reading this transcript rides the same row, so the others can
  // draw my face in their scroll gutter (ReadingMarks).
  const anchor = useInboxStore((s) => (s.viewAnchor?.conversationId === conversationId ? s.viewAnchor : null));
  // The preview is the one copy of my words that leaves this box before send;
  // a credential in it shows as its marker, the way the stored draft does.
  const previewText = useMemo(() => (shared.active ? "" : withoutSecrets(draftText)), [shared.active, draftText]);
  const present = useDocPresence({
    docId: `compose:${conversationId}`,
    draftText: previewText,
    cursor: shared.active ? shared.caret : null,
    inDraft: shared.active,
    anchor: anchor ? { message_id: anchor.messageId, offset: anchor.offset } : null,
    enabled: opts.enabled,
    forceBroadcast: opts.forceBroadcast,
  });
  useWatchEffect(() => {
    setCoPresent(conversationId, present.length);
    return () => setCoPresent(conversationId, 0);
  }, [conversationId, present.length]);
  return present;
}

// The line above a composer that says who else is in the box. Two states.
// Someone is typing: the same strip the team chat composer wears (faces,
// "Ann is typing", dots) plus their words in muted italics, so two humans
// steering one session see the overlap before both press send. Someone is
// simply here: their faces, only for a share link guest, who has no face on
// the roster.
// A teammate's presence already shows as a face on the header and the card,
// so on a team session the line stays empty until words appear.
//
// The container keeps its place in the layout and animates its height, so a
// line arriving never shoves the composer and a line leaving never snaps it.
// The one action that folds my draft and theirs into one turn.
function SendTogether({ candidates, mineEmpty, onSend }: { candidates: JointCandidate[]; mineEmpty: boolean; onSend: () => void }) {
  const first = candidates[0]?.from.split(/[\s@]/)[0] || "their";
  const label = mineEmpty
    ? candidates.length > 1 ? "Send their drafts" : `Send ${first}'s draft`
    : candidates.length > 1 ? "Send all together" : `Send with ${first}'s`;
  return (
    <button
      type="button"
      data-sv-send-together
      onMouseDown={(e) => e.preventDefault()}
      onClick={onSend}
      title="One turn, each part under its author's name"
      className="ml-auto shrink-0 inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-sol-cyan/40 bg-sol-cyan/10 text-sol-cyan text-meta font-medium not-italic hover:bg-sol-cyan/20 transition-colors"
    >
      {label}
      <span className="inline-flex items-center gap-0.5">
        {isMac ? <><KeyCap size="xs">⌘</KeyCap><KeyCap size="xs">⌥</KeyCap></> : <><KeyCap size="xs">Ctrl</KeyCap><KeyCap size="xs">Shift</KeyCap><KeyCap size="xs">Alt</KeyCap></>}
        <KeyCap size="xs">↵</KeyCap>
      </span>
    </button>
  );
}

export function CollabPresenceBar({ conversationId, present, showHere, boxed = false, joint, shared, chat }: {
  conversationId: string;
  present: PresenceRow[];
  showHere: boolean;
  boxed?: boolean;
  joint?: { candidates: JointCandidate[]; mineEmpty: boolean; onSend: () => void };
  /** My box is in the shared draft: who else is in it and who is typing now. */
  shared?: { editors: Record<string, number> } | null;
  /** The chat with the people on this conversation (ConversationChat), at the row's end. */
  chat?: ReactNode;
}) {
  const roster = useInboxStore((s) => rosterIdentity(teamMembersOf(s))) as ChatMember[];
  const typing = shared ? [] : typingRows(present);
  const writer = typing[0];
  const typists = shared ? present.filter((p) => typingEditors(shared.editors).includes(p.user_id)) : [];
  // A shared draft nobody is typing in is just people with the page open: their
  // faces are already on the header, so the strip waits for someone to type.
  const open = !!writer || typists.length > 0 || !!chat || (showHere && present.length > 0);
  return (
    <div
      data-sv-composer-presence={open ? (writer ? "typing" : "here") : "off"}
      aria-hidden={!open}
      className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
    >
      <div className="min-h-0 overflow-hidden">
        {open && (
          <div className={`flex items-center gap-2 px-4 py-1 text-meta text-sol-text-muted min-w-0 ${!writer || typists.length > 0 ? "mb-0.5" : boxed ? "mb-1 rounded-xl border border-sol-cyan/25 bg-sol-cyan/5" : "border-t border-sol-border/20 bg-sol-bg-alt/30"}`}>
            {typists.length > 0 ? (
              // One draft, several hands: who is typing into it now.
              <span data-sv-shared-draft className="inline-flex items-center gap-2 min-w-0">
                <PresenceFacepile present={typists} size={18} />
                <TypingIndicator members={typists.map((p) => presenceMember(p, roster))} />
              </span>
            ) : writer ? (
              <>
                <TypingIndicator members={typing.map((p) => presenceMember(p, roster))} />
                <span className="italic truncate text-sol-text-dim min-w-0" title={writer.draft_text}>{writer.draft_text}</span>
                {joint && joint.candidates.length > 0 && <SendTogether {...joint} />}
              </>
            ) : showHere && present.length > 0 ? (
              // Presence alone is faces, not a sentence: each opens who it is and takes you to where they read.
              <span className={`flex -space-x-1.5 ${chat ? "" : "ml-auto"}`}>
                {present.slice(0, 4).map((p) => (
                  <ReaderFace key={p.user_id} row={p} onJump={(id) => useInboxStore.getState().requestNavigate(conversationId, { scrollToMessageId: id })} />
                ))}
                <OverflowFace count={present.length - 4} size={18} />
              </span>
            ) : null}
            {chat && <span className="ml-auto shrink-0 inline-flex">{chat}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

// Presence for the session's own box: mounted above it on every real
// conversation. Reads the owner's live draft from the store — no MessageInput
// surgery — broadcasts it once a collaborator appears, and shows who is
// co-writing. `showHere` is for a share link session, whose guests have no
// face anywhere else.
export const OwnerComposerPresence = memo(function OwnerComposerPresence({
  conversationId,
  showHere = false,
  announce = false,
  joint = true,
  onPopulate,
}: {
  conversationId: string;
  showHere?: boolean;
  /** Say I am here before anyone else appears (a teammate in someone else's session). */
  announce?: boolean;
  /** Offer Send together. Off while my words would wait for the owner. */
  joint?: boolean;
  /** Replace the owner's composer text (a claim took words out of it). */
  onPopulate?: (text: string) => void;
}) {
  const stored = useInboxStore((s) => s.drafts[conversationId]?.draft_message ?? "") as string;
  // A side question being typed (`/btw`) is the asker's own: the strip never shows it to the others,
  // and Send together waits until the box holds a turn (that send would only ask the question).
  const ownSideQuestion = parseSideQuestion(stored) !== null;
  const draft = ownSideQuestion ? "" : stored;
  const me = useInboxStore((s) => personName(s.currentUser));
  // Another owner opens this same box, and waits for someone to appear just as
  // I do: on a co-owned session neither would ever announce itself first.
  const owners = useOwnersFromStore(conversationId);
  const runner = useInboxStore((s) => (s.conversations[conversationId]?.user_id ?? null) as string | null);
  const myId = owners.currentUser?._id ? String(owners.currentUser._id) : null;
  const coOwned = hasCoOwner(owners.ownerIds, runner, myId);
  const present = useComposerPresence(conversationId, draft, { enabled: true, forceBroadcast: announce || coOwned });
  const shared = useSharedDraftStatus(conversationId);
  const people = useConversationChatPeople(conversationId, present);
  const rootRef = useRef<HTMLDivElement>(null);
  const { candidates } = useJointComposer({ conversationId, present, me, draft, applyDraft: (rest) => onPopulate?.(rest) });
  // The composer's own submit sends it (lib/jointSend): arm, then submit the form.
  const sendTogether = () => {
    if (!armJointSend(conversationId)) return;
    rootRef.current?.closest("[data-sv-composer]")?.querySelector("form")?.requestSubmit();
  };
  return (
    <div ref={rootRef} className="mx-auto conv-col px-2 sm:px-4">
      <CollabPresenceBar
        conversationId={conversationId}
        present={present}
        showHere={showHere}
        boxed
        joint={ownSideQuestion || !joint ? undefined : { candidates, mineEmpty: !draft.trim(), onSend: sendTogether }}
        shared={shared.active ? shared : null}
        chat={people.length > 0 ? <ConversationChat conversationId={conversationId} people={people} /> : null}
      />
    </div>
  );
});

/** How a person's name reads on a joint turn: the same rule the server's direct send uses. */
function personName(user: any): string {
  return user?.name || user?.github_username || user?.email?.split("@")[0] || "Someone";
}

// ── Collaboration composer ───────────────────────────────────────────────────
// Shown to a signed-in viewer of a conversation they don't own. Reading is free;
// co-writing the draft is free; *firing* the draft into the owner's live session
// runs commands on their machine, so it takes a one-time per-session grant. This
// composer reflects that grant state — request → wait → send — and always offers
// "fork instead" (the pre-existing path that copies the session as your own).

type SendLevel =
  | "owner" | "team" | "granted" | "requested" | "denied" | "revoked" | "shared" | "anonymous" | "denied_access";

function ownerLabel(conversation: ConversationData): string {
  return (
    conversation.user?.name ||
    conversation.user?.email?.split("@")[0] ||
    "the owner"
  );
}

/** What the session's own input box (ConversationView sessionBox) takes when a viewer who is not its owner may send. */
export type TeammateBox = {
  /** Above the field: the queue, who else is in the box, what waits. */
  node: ReactNode;
  placeholder: string;
  /** Set for a teammate: the server decides whether their words go in or wait for an owner who is in the session (MessageInput onTeammateSend). */
  onSend?: (content: string, mine?: string) => Promise<boolean>;
  /** Set while the owner is in the session: what waits for them holds words only. */
  imageRefusal?: string;
  onSideQuestion: (question: string) => Promise<string | null>;
};

type CollabProps = {
  conversation: ConversationData;
  onForkReply?: (content: string) => void;
  autoFocusInput?: boolean;
  /** The view's composer bridge: quotes and "Edit in input" from the thread land here. */
  onPopulateInput?: React.MutableRefObject<((text: string, opts?: { append?: boolean }) => void) | null>;
  /** The session's own input box, for a viewer who may send into it. */
  renderInput: (box: TeammateBox) => ReactNode;
};

const SIDE_QUESTION_REFUSAL = "Side questions are asked from the session's own composer";

export const CollabComposer = memo(function CollabComposer(props: CollabProps) {
  const { conversation } = props;
  const { isAuthenticated } = useConvexAuth();
  // Skip until the conversation is a real server row: a freshly-created
  // optimistic stub is keyed by its session UUID, which the v.id("conversations")
  // validator rejects (crashing the page). A stub has no grants to read anyway.
  const access = useQueryNoThrow(
    api.collab.mySendAccess,
    isConvexId(conversation._id.toString()) ? { conversation_id: conversation._id as Id<"conversations"> } : "skip"
  ).data;
  // The conversation row already says who is a teammate, so the box paints
  // whole before the grant is read (and offline).
  const known: SendLevel = conversation.access_level === "team" || conversation.access_level === "owner" ? conversation.access_level : "shared";
  const level: SendLevel = !isAuthenticated ? "anonymous" : (access?.level as SendLevel) ?? known;
  return level === "granted" || level === "team" || level === "owner"
    ? <TeammateComposer {...props} level={level} />
    : <RequestComposer {...props} level={level} />;
});

/** Words whose send failed after the reader went to another session: into this session's draft, for when they are back. */
function returnToDraft(conversation: ConversationData, text: string): void {
  const id = conversation._id.toString();
  const store = useInboxStore.getState();
  const existing = store.getDraft(id);
  const draft = appendToDraft(existing?.draft_message ?? "", text);
  writeSacred([id, ...(conversation.session_id ? [conversation.session_id] : [])], draft);
  store.setDraft(id, { ...existing, draft_message: draft });
}

// A viewer who may send: the same box the owner has, plus what is true only of
// someone else's session (it waits for the owner, or for the owner's machine).
function TeammateComposer({ conversation, onPopulateInput, renderInput, level }: CollabProps & { level: SendLevel }) {
  const convKey = conversation._id.toString();
  const sendToSession = useMutation(api.pendingMessages.sendSessionMessage);
  const expandMentions = useExpandMentions();
  const owner = ownerLabel(conversation);
  // A role's standing session is addressed as the role ("Message Hazel…");
  // the access lines keep naming the person who owns it.
  const c = conversation as any;
  const identityBase = useMemo(
    () => ({ _id: convKey, standing_role_id: c.standing_role_id ?? null, acting_user_id: c.acting_user_id ?? null }),
    [convKey, c.standing_role_id, c.acting_user_id],
  );
  const roleName = roleAuthorOf(useLiveIdentityRow(identityBase), useIdentityPrefs())?.name ?? null;
  // A session whose machine stopped beating is not live: what is sent waits
  // in the queue until that machine is back, so the strip says where it waits.
  const runnerSilence = useRunnerSilence(convKey, isConvexId(convKey));
  // An owner in the session now: what I send waits for them as a suggestion
  // (convex teamSuggestions.ts). The roster says so before the press; the
  // server decides at send time.
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  // An assigned owner steers with owner rights: their words go straight in.
  const steeringOwnerId = useInboxStore((s) => (level === "team" ? attendingOwnerId(teamMembersOf(s), conversation as any, meId) : null));
  const steeringName = useInboxStore((s) => {
    if (!steeringOwnerId) return null;
    const m = teamMembersOf(s).find((x: any) => String(x?._id) === steeringOwnerId);
    return m ? memberDisplayName(m) : owner;
  });
  const steering = !!steeringOwnerId;
  useSyncMyTeamSuggestions(convKey, meId, true);
  const mySuggestions = useSessionSuggestions(convKey, meId);
  // The owner left with my suggestion still waiting: send it the ordinary way
  // (it waits again if they came back meanwhile).
  const sendSuggestionNow = useInboxStore((s) => s.sendTeamSuggestionNow);

  // Words on their way: the box emptied on the press, so they show here until
  // the server says where they went.
  const [sending, setSending] = useState<Array<{ id: number; conv: string; text: string }>>([]);
  const nextId = useRef(0);
  const shownRef = useRef<string | null>(null);
  useWatchEffect(() => {
    shownRef.current = convKey;
    return () => { shownRef.current = null; };
  }, [convKey]);

  // The roster above only words the box. Whether an owner is here is the
  // server's to say at send time (performSessionSend), since this window's
  // roster can still be loading, or be behind.
  async function send(content: string, mine?: string): Promise<boolean> {
    const id = nextId.current++;
    setSending((rows) => [...rows, { id, conv: convKey, text: content }]);
    try {
      // direct: a person typed this, not a session. A joint turn goes as typed:
      // the server checks each part against its author's draft.
      await sendToSession({
        to: conversation._id as Id<"conversations">,
        body: mine === undefined ? await expandMentions(content) : content,
        direct: true,
        ...(mine === undefined ? { typed: content } : {}),
      });
      return true;
    } catch (e) {
      const back = mine ?? content;
      if (back) {
        if (shownRef.current === convKey) onPopulateInput?.current?.(back, { append: true });
        else returnToDraft(conversation, back);
      }
      toast.error(serverErrorText(e));
      return false;
    } finally {
      setSending((rows) => rows.filter((r) => r.id !== id));
    }
  }

  const node = (
    <>
      {isConvexId(convKey) && <SharedQueue conversationId={convKey} canSteerQueue />}
      <TaggedWaiting conversationId={convKey} avatar={(r) => <Avatar name={r.grantee_name} image={r.grantee_image} />} />
      <MySuggestions rows={mySuggestions} ownerName={steeringName ?? owner} ownerHere={steering} onSendNow={(row) => sendSuggestionNow(row._id, convKey)} />
      {sending.some((r) => r.conv === convKey) && (
        <div data-teammate-sending className="mx-auto conv-col px-2 sm:px-4 pt-1.5 space-y-1">
          {sending.filter((r) => r.conv === convKey).map((r) => (
            <div key={r.id} className="flex items-center gap-2 px-3 py-1.5 rounded-xl border border-sol-border/40 bg-sol-bg-alt/50 text-meta text-sol-text-muted">
              <Loader2 aria-label="Sending" className="w-3 h-3 shrink-0 animate-spin text-sol-text-dim" />
              <span className="flex-1 min-w-0 truncate" title={r.text}>{r.text}</span>
            </div>
          ))}
        </div>
      )}
      {composerPresenceEnabled(conversation) && (
        <OwnerComposerPresence conversationId={convKey} announce showHere={!!conversation.share_token} joint={!steering} onPopulate={(t) => onPopulateInput?.current?.(t)} />
      )}
      {(steering || runnerSilence) && (
        <div data-teammate-strip className="mx-auto conv-col px-2 sm:px-4">
          <div className={`flex items-center gap-2 px-4 py-1 text-meta ${steering ? "text-sol-violet" : "text-sol-text-dim"}`}>
            {steering ? <Lightbulb className="w-3 h-3 shrink-0" /> : <Clock className="w-3 h-3 shrink-0" />}
            <span className="truncate">
              {steering
                ? <>Suggesting to <b>{steeringName}</b>{runnerSilence ? <span className="text-sol-text-dim"> · their machine: {runnerSilence}</span> : null}</>
                : <>What you send waits for <b>{owner}</b>'s machine: {runnerSilence}.</>}
            </span>
          </div>
        </div>
      )}
    </>
  );
  return <>{renderInput({
    node,
    placeholder: steering ? `Suggest to ${steeringName}…` : `Message ${roleName ?? `${owner}'s session`}…`,
    onSend: level === "team" ? send : undefined,
    imageRefusal: steering ? `A suggestion holds words only. Remove the picture, or send it once ${steeringName} has left the session.` : undefined,
    // `/btw` may be the owner's words from a shared draft; it is never a turn here.
    onSideQuestion: async () => { toast.error(SIDE_QUESTION_REFUSAL); return SIDE_QUESTION_REFUSAL; },
  })}</>;
}

// A viewer who may not send: co-write the draft, ask for access, or fork.
function RequestComposer({ conversation, onForkReply, autoFocusInput, onPopulateInput, level }: CollabProps & { level: SendLevel }) {
  const convId = conversation._id as Id<"conversations">;
  const requestAccess = useMutation(api.collab.requestSendAccess);

  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useMountEffect(() => { if (autoFocusInput) textareaRef.current?.focus(); });
  // Quotes and margin replies from the thread reach this box the way they
  // reach the owner's composer (MessageInput): appended, or replacing it.
  useWatchEffect(() => {
    if (!onPopulateInput) return;
    onPopulateInput.current = (text, opts) => {
      setMessage((cur) => (opts?.append ? appendToDraft(cur, text) : text));
      setTimeout(() => {
        const el = textareaRef.current;
        if (el) { el.focus(); const end = el.value.length; el.setSelectionRange(end, end); }
      }, 0);
    };
    return () => { onPopulateInput.current = null; };
  }, [onPopulateInput]);
  // Margin replies wait in the review batch; the next send carries them.
  const convKey = conversation._id.toString();
  const hasBatch = useInboxStore((s) => (s.reviewComments[convKey]?.length ?? 0) > 0);
  // @ mentions and # channels complete here as in the owner's composer, from
  // the session's workspace. No / commands: those are the owner's agent's.
  const mentionScope = useComposerMentionScope(convKey);
  const ac = useComposerAutocomplete({ conversationId: convKey, message, setMessage, textareaRef, mentionScope });
  useWatchEffect(() => {
    const el = textareaRef.current;
    if (el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; }
  }, [message]);

  const owner = ownerLabel(conversation);
  // Announce myself in the shared box and watch the owner (and any other
  // collaborator) form their draft live.
  const present = useComposerPresence(conversation._id.toString(), message, {
    enabled: level !== "anonymous",
    forceBroadcast: true,
  });
  const shared = useSharedDraft({ conversationId: conversation._id.toString(), enabled: level !== "anonymous", seed: false, text: message, setText: setMessage, inputRef: textareaRef });
  const people = useConversationChatPeople(conversation._id.toString(), present);

  async function handleRequest() {
    if (busy) return;
    setBusy(true);
    try { await requestAccess({ conversation_id: convId }); }
    finally { setBusy(false); }
  }

  // A leading `/btw` is a side question, asked from the session's own composer
  // and never a turn: here it may be the owner's words from a shared draft
  // (during it or after it ends), and a teammate's own is hidden from the room.
  // So no way out of this box sends or forks it.
  function ownersSideQuestion(): boolean {
    if (parseSideQuestion(message) === null) return false;
    toast.error(SIDE_QUESTION_REFUSAL);
    return true;
  }

  function forkWithBatch() {
    if (ownersSideQuestion()) return;
    const text = attachReviewToMessage(convKey, message).trim();
    if (text) onForkReply?.(text);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (ac.onKeyDown(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      forkWithBatch();
    }
  }

  // Why the box cannot send yet.
  const strip = (() => {
    switch (level) {
      case "requested":
        return { tone: "amber", icon: <Loader2 className="w-3 h-3 animate-spin" />, text: <>Waiting for <b>{owner}</b> to allow you to send…</> };
      case "denied":
      case "revoked":
        return { tone: "muted", icon: <Lock className="w-3 h-3" />, text: <><b>{owner}</b> hasn't granted you send access.</> };
      default: // shared
        return { tone: "cyan", icon: <ShieldQuestion className="w-3 h-3" />, text: <>Co-writing <b>{owner}</b>'s draft. Sending into their live session needs their OK.</> };
    }
  })();

  const toneClass = strip.tone === "cyan"
    ? "text-sol-cyan border-sol-cyan/15 bg-sol-cyan/5"
    : strip.tone === "amber"
    ? "text-amber-400 border-amber-500/15 bg-amber-500/5"
    : "text-sol-text-dim border-sol-border/30 bg-sol-bg-alt/40";

  if (level === "anonymous") {
    return (
      <div className="bg-sol-bg border-t border-sol-border/30">
        <div className="mx-auto conv-col px-2 sm:px-4 py-3 flex items-center justify-between gap-4">
          <span className="text-sol-text-dim text-xs">Sign in to co-write and send into this session.</span>
          <a href="/login" className="text-xs font-medium px-4 py-1.5 rounded-full bg-sol-cyan/15 text-sol-cyan border border-sol-cyan/30 hover:bg-sol-cyan/25 transition-colors whitespace-nowrap">Sign in</a>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-sol-bg">
      {isConvexId(conversation._id.toString()) && <SharedQueue conversationId={conversation._id.toString()} canSteerQueue={false} />}
      <TaggedWaiting conversationId={conversation._id.toString()} avatar={(r) => <Avatar name={r.grantee_name} image={r.grantee_image} />} />
      <CollabPresenceBar
        conversationId={conversation._id.toString()}
        present={present}
        showHere={!!conversation.share_token}
        shared={shared.active ? { editors: shared.editors } : null}
        chat={people.length > 0 ? <ConversationChat conversationId={conversation._id.toString()} people={people} /> : null}
      />
      <div className={`flex items-center gap-2 px-4 py-1.5 text-meta border-t ${toneClass}`}>
        <span className="shrink-0">{strip.icon}</span>
        <span className="truncate">{strip.text}</span>
      </div>
      <form
        onSubmit={(e) => { e.preventDefault(); forkWithBatch(); }}
        className="mx-auto conv-col px-2 sm:px-4 pb-3 pt-1.5"
      >
        <div className="border px-4 py-2 rounded-2xl bg-sol-bg-alt shadow-lg border-sol-border/50">
        <ReviewBar conversationId={convKey} />
        <div className="flex items-end gap-2">
          <div className="grid flex-1 min-w-0">
            <textarea
              ref={textareaRef}
              data-chat-input
              value={message}
              onChange={(e) => { setMessage(e.target.value); ac.onTextChange(e.target.value); }}
              onKeyDown={handleKeyDown}
              onBlur={ac.close}
              disabled={busy}
              placeholder="Write together…"
              rows={1}
              className="[grid-area:1/1] w-full bg-transparent text-sm placeholder:text-sol-text-dim focus:outline-none disabled:opacity-50 resize-none overflow-hidden leading-relaxed py-1 text-sol-text"
            />
            {shared.active && <SharedCarets inputRef={textareaRef} text={message} rows={shared.others} editors={shared.editors} />}
            {ac.menu}
          </div>

          {/* Fork: copy the session and continue as your own (owner or team access). */}
          {onForkReply && (message.trim() || hasBatch) && (
            <button
              type="button"
              onClick={forkWithBatch}
              title="Fork this session and reply as your own"
              className="shrink-0 h-8 px-2.5 rounded-full transition-colors flex items-center gap-1 text-xs font-medium border border-sol-violet/40 text-sol-violet hover:bg-sol-violet/15"
            >
              <GitFork className="w-3.5 h-3.5" />Fork
            </button>
          )}

          {level === "requested" ? (
            <button type="button" disabled className="shrink-0 h-8 px-3 rounded-full flex items-center gap-1.5 text-xs font-medium border border-amber-500/40 text-amber-400/80 cursor-default">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />Requested
            </button>
          ) : (
            <button
              type="button"
              onClick={handleRequest}
              disabled={busy}
              className="shrink-0 h-8 px-3 rounded-full transition-colors flex items-center gap-1.5 text-xs font-medium border border-sol-cyan/50 bg-sol-cyan/15 text-sol-cyan hover:bg-sol-cyan/25 disabled:opacity-50"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldQuestion className="w-3.5 h-3.5" />}
              {level === "denied" || level === "revoked" ? "Request again" : "Request to send"}
            </button>
          )}
        </div>
        </div>
      </form>
    </div>
  );
}

// ── Owner's approve/deny banner ──────────────────────────────────────────────
// Rendered above the owner's own composer. Subscribes to the pending/granted
// collaborators for this session; one tap approves or denies. Approving lights up
// the requester's Send button live (they subscribe via mySendAccess).
export const CollabRequestBanner = memo(function CollabRequestBanner({
  conversationId,
}: {
  conversationId: string;
}) {
  const convId = conversationId as Id<"conversations">;
  // See CollabComposer: skip while the conversation is still an optimistic stub
  // (session-UUID id) — its v.id("conversations") validator would otherwise throw.
  const requests = useQueryNoThrow(
    api.collab.collabRequests,
    isConvexId(conversationId) ? { conversation_id: convId } : "skip"
  ).data;
  const decide = useMutation(api.collab.decideSendAccess);
  const revoke = useMutation(api.collab.revokeSendAccess);
  const [busyId, setBusyId] = useState<string | null>(null);

  const pending = (requests ?? []).filter((r) => r.status === "requested");
  const granted = (requests ?? []).filter((r) => r.status === "granted");
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const suggestions = useGuestSuggestions(conversationId, true, meId).filter((r) => !r.kind && String(r.author_user_id) !== meId);
  if (pending.length === 0 && granted.length === 0 && suggestions.length === 0) return null;

  async function act(fn: () => Promise<unknown>, id: string) {
    setBusyId(id);
    try { await fn(); } finally { setBusyId(null); }
  }

  return (
    <div className="bg-sol-bg pt-1.5">
      <div className="mx-auto conv-col px-2 sm:px-4 pb-1.5 space-y-1.5">
        {suggestions.map((r) => <GuestSuggestionCard key={r._id} suggestion={r} />)}
        {pending.filter((r) => r.tagged_by).map((r) => (
          <TagRequestCard key={r.grant_id} conversationId={conversationId} request={r} meId={meId} avatar={<Avatar name={r.grantee_name} image={r.grantee_image} />} busy={busyId === r.grant_id}
            onBringIn={() => act(() => bringIntoSession(conversationId, [{ id: String(r.grantee_user_id), name: r.grantee_name || "A teammate" }]), r.grant_id)}
            onDismiss={() => act(() => decide({ grant_id: r.grant_id, allow: false }), r.grant_id)} />
        ))}
        {pending.filter((r) => !r.tagged_by).map((r) => (
          <div key={r.grant_id} className="flex items-center gap-2.5 px-3 py-2 rounded-xl border border-sol-cyan/30 bg-sol-cyan/10 shadow-lg">
            <Avatar name={r.grantee_name} image={r.grantee_image} />
            <span className="text-xs text-sol-text flex-1 min-w-0 truncate">
              <b className="text-sol-cyan">{r.grantee_name || "A teammate"}</b> wants to send messages and run commands here
            </span>
            <button
              onClick={() => act(() => decide({ grant_id: r.grant_id, allow: true }), r.grant_id)}
              disabled={busyId === r.grant_id}
              className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 disabled:opacity-50 transition-colors"
            >Allow</button>
            <button
              onClick={() => act(() => decide({ grant_id: r.grant_id, allow: false }), r.grant_id)}
              disabled={busyId === r.grant_id}
              className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt disabled:opacity-50 transition-colors"
            >Deny</button>
          </div>
        ))}
        {granted.map((r) => (
          <div key={r.grant_id} className="flex items-center gap-2.5 px-3 py-1.5 rounded-xl border border-sol-border/40 bg-sol-bg-alt/50">
            <Avatar name={r.grantee_name} image={r.grantee_image} />
            <span className="text-meta text-sol-text-muted flex-1 min-w-0 truncate">
              <b className="text-sol-text">{r.grantee_name || "A teammate"}</b> can send into this session
            </span>
            <button
              onClick={() => act(() => revoke({ grant_id: r.grant_id }), r.grant_id)}
              disabled={busyId === r.grant_id}
              className="shrink-0 h-6 px-2.5 rounded-full text-meta font-medium border border-sol-border text-sol-text-dim hover:text-sol-red hover:border-sol-red/40 disabled:opacity-50 transition-colors"
            >Revoke</button>
          </div>
        ))}
      </div>
    </div>
  );
});

// One message a guest suggested for this session (convex guestSuggestions.ts).
// Nothing reaches the session until Send; Edit lets the owner fix it first.
// The card leaves at once on either press (store send/dismissGuestSuggestion).
function GuestSuggestionCard({ suggestion }: { suggestion: { _id: string; guest_name: string; body: string; author_user_id?: string | null; created_at?: number } }) {
  // A held message can sit while its owner is away; its age says how stale it may be.
  const now = useCoarseNow(60_000);
  const age = suggestion.created_at && now - suggestion.created_at >= 5 * 60_000 ? compactDuration(now - suggestion.created_at) : null;
  const authorImage = useInboxStore((s) => {
    if (!suggestion.author_user_id) return undefined;
    const m = teamMembersOf(s).find((x: any) => String(x?._id) === String(suggestion.author_user_id));
    return m?.image || m?.github_avatar_url || undefined;
  });
  const send = useInboxStore((s) => s.sendGuestSuggestion);
  const dismiss = useInboxStore((s) => s.dismissGuestSuggestion);
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const submit = () => {
    const body = editing ? draft.trim() : suggestion.body;
    if (!body) return;
    void send(suggestion._id, body !== suggestion.body ? body : undefined)
      .then((res: any) => { if (res?.status === "closed") toast(`Not sent: ${suggestion.guest_name} can no longer send here`); })
      .catch(() => {});
  };
  return (
    <div data-guest-suggestion className="flex items-start gap-2.5 px-3 py-2 rounded-xl border border-sol-violet/30 bg-sol-violet/10 shadow-lg">
      <Avatar name={suggestion.guest_name} image={authorImage} />
      <div className="flex-1 min-w-0">
        <div className="text-meta text-sol-text-muted">
          <b className="text-sol-violet">{suggestion.guest_name}</b> <span className="text-sol-text-dim">{suggestion.author_user_id ? "suggests" : "guest"}{age ? ` · ${age} ago` : ""}</span>
        </div>
        {editing ? (
          <textarea
            autoFocus
            aria-label={`Edit ${suggestion.guest_name}'s suggestion`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
              if (e.key === "Escape") { e.preventDefault(); setDraft(null); }
            }}
            rows={Math.min(8, draft.split("\n").length + 1)}
            className="mt-1 w-full bg-sol-bg rounded-lg border border-sol-border/60 px-2 py-1 text-xs text-sol-text leading-relaxed resize-none focus:outline-none focus:border-sol-violet/50"
          />
        ) : (
          <div className="mt-0.5 text-xs text-sol-text whitespace-pre-wrap break-words max-h-40 overflow-y-auto leading-relaxed">{suggestion.body}</div>
        )}
      </div>
      <div className="shrink-0 flex items-center gap-1.5">
        <button
          onClick={submit}
          className="h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 transition-colors inline-flex items-center gap-1"
        ><Send className="w-3 h-3" />Send</button>
        {!editing && (
          <button
            onClick={() => setDraft(suggestion.body)}
            className="h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt transition-colors"
          >Edit</button>
        )}
        <button
          onClick={() => (editing ? setDraft(null) : dismiss(suggestion._id))}
          className="h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt transition-colors"
        >{editing ? "Cancel" : "Dismiss"}</button>
      </div>
    </div>
  );
}

function Avatar({ name, image }: { name?: string; image?: string }) {
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return (
    <AvatarImg
      src={image}
      alt={name || ""}
      className="w-6 h-6 rounded-full shrink-0 object-cover"
      fallback={
        <div className="w-6 h-6 rounded-full shrink-0 grid place-items-center bg-sol-cyan/20 text-sol-cyan text-meta font-semibold">
          {initial}
        </div>
      }
    />
  );
}

// A teammate's own suggestions in this session and what became of each
// (convex teamSuggestions.listMine). Waiting ones can be taken back, or sent
// the ordinary way once the owner has left; decided ones stay a while so the
// author sees the outcome.
const DECIDED_SHOWN_MS = 10 * 60_000;
function MySuggestions({ rows, ownerName, ownerHere, onSendNow }: {
  rows: any[];
  ownerName: string;
  ownerHere: boolean;
  onSendNow: (row: { _id: string; body: string }) => void;
}) {
  const now = useCoarseNow(30_000);
  const withdraw = useInboxStore((s) => s.withdrawTeamSuggestion);
  // Every waiting one (so each can be taken back), and the last few decided.
  const decided = rows.filter((r) => !r.kind && r.status !== "pending" && now - (r.decided_at ?? r.created_at ?? 0) < DECIDED_SHOWN_MS).slice(-3);
  const shown = [...decided, ...rows.filter((r) => !r.kind && r.status === "pending")];
  if (shown.length === 0) return null;
  const first = ownerName.split(/\s+/)[0] || ownerName;
  return (
    <div className="mx-auto conv-col px-2 sm:px-4 pt-1.5 space-y-1" data-my-suggestions>
      {shown.map((r) => {
        const state = r.status === "pending"
          ? { icon: <Clock className="w-3 h-3" />, tone: "text-sol-violet", label: `Waiting for ${first}` }
          : r.status === "sent"
          ? { icon: <Check className="w-3 h-3" />, tone: "text-sol-green", label: r.edited ? `${first} sent an edit` : `${first} sent it` }
          : r.status === "closed"
          ? { icon: <X className="w-3 h-3" />, tone: "text-sol-text-dim", label: "Not sent" }
          : { icon: <X className="w-3 h-3" />, tone: "text-sol-text-dim", label: `${first} passed` };
        return (
          <div key={r._id} data-suggestion-status={r.status} className="flex items-center gap-2 px-3 py-1.5 rounded-xl border border-sol-border/40 bg-sol-bg-alt/50 text-meta">
            <span className={`shrink-0 inline-flex items-center gap-1 font-medium ${state.tone}`}>{state.icon}{state.label}</span>
            <span className="flex-1 min-w-0 truncate text-sol-text-muted" title={r.body}>{r.body}</span>
            {r.status === "pending" && !ownerHere && (
              <button
                onClick={() => onSendNow(r)}
                className="shrink-0 h-6 px-2.5 rounded-full font-medium border border-sol-cyan/40 text-sol-cyan hover:bg-sol-cyan/15 transition-colors"
              >Send now</button>
            )}
            {r.status === "pending" && (
              <button
                onClick={() => withdraw(r._id, r.conversation_id)}
                className="shrink-0 h-6 px-2.5 rounded-full font-medium border border-sol-border text-sol-text-dim hover:text-sol-text transition-colors"
              >Withdraw</button>
            )}
          </div>
        );
      })}
    </div>
  );
}
