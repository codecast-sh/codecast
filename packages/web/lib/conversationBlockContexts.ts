import { createContext } from "react";
import type { ChatWakePrompt } from "../components/sessionMessage";
import type { BrowserRowState } from "../components/castCommand";

// toolCallId → the page URL and driven tab a `cast browser` row was on,
// carried forward from earlier rows when the row's own output doesn't restate
// them (most action verbs don't — see buildBrowserRowMap). CastCommandBlock
// falls back to this for its "open tab" link. Provided by the message feed
// with a content-stable identity so an unrelated message sync doesn't
// re-render every cast row.
export const CastBrowserRowContext = createContext<Record<string, BrowserRowState>>({});

// placeholder message id → the team-chat wake that asked for it. A `cast chat
// reply` names only the placeholder, so the reply card reads the channel and
// thread off the wake in the same transcript — no lookup, and it still works
// after the chat thread is deleted. Keyed by placeholder id, so identity is
// stable across syncs that added no wake.
export const ChatWakeContext = createContext<Record<string, ChatWakePrompt>>({});

// A hosted conversation parked on the person's approval: its call with no
// result yet is waiting on them, not running, so its step says "Waiting for
// your go-ahead to ..." rather than the in-progress form.
export const HostedAskingContext = createContext<boolean>(false);

// The parked approval's own card is drawn right under the receipt: the card is
// the ask, so the receipt leaves out the steps still waiting on it rather than
// say the card's question a second time.
export const HostedCardShownContext = createContext<boolean>(false);

// Whether the rows on screen are the store's live tail (ConversationViewProps
// .liveTail). In a window around a jump target nothing keeps the store's rows
// current, so a card may not read from them that the agent still waits on it.
export const LiveTailContext = createContext<boolean>(false);

// The decision reviews open under messages (MessageDecisionReview): message id
// → the decisions it was opened on and the one showing. The conversation view
// holds it, so a review stays as it was while its virtualized row unmounts, and
// changing one holds the row where it was clicked. Null on surfaces with no conversation view.
export type DecisionReview = { refs: readonly string[]; at?: string };
export type DecisionReviews = { open: ReadonlyMap<string, DecisionReview>; set: (messageId: string, review: DecisionReview | null) => void };
export const DecisionReviewsContext = createContext<DecisionReviews | null>(null);

// Identity of the message a markdown body belongs to, provided by the
// conversation view (MessageIdentityProvider). Absent on surfaces with no
// conversation: share pages, docs. `live`: a reply still being written, whose
// messageId names no message yet, so nothing may attach to it.
export const MessageIdentity = createContext<{ conversationId: string; messageId: string; live?: boolean } | null>(null);
