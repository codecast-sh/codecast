// Settings › Phone, the part both apps share (docs/proposals/personal-integrations.md
// sections 1 and 4): which state the screen is in, whether a text would reach
// the person's personal agent right now, and the one-press fix. Pure, and
// imported by the phone bundle, so relative imports only.
//
// The agent check is the server's (myPhone.agent_block, the same
// personalDataAccess the webhook runs). The fix goes through the store's own
// visibility writes (setPrivacy, setShareLink), so the conversation row
// changes in the same tick; liveAgentBlock reads that row so the screen moves
// with it instead of waiting for myPhone to recompute.
import type { MyPhone } from "../store/phoneSettingsSlice";
import { formatHandle } from "@codecast/convex/convex/lib/phoneHandle";
import { sessionWorkspaceOf } from "./sessionWorkspace";

export { formatHandle };

export type PhoneScreen = "loading" | "unpaired" | "pairing" | "paired" | "opted_out";

export function phoneScreen(phone: MyPhone | null | undefined): PhoneScreen {
  if (!phone) return "loading";
  if (!phone.handle) return "unpaired";
  if (!phone.verified) return "pairing";
  return phone.opted_out ? "opted_out" : "paired";
}

export type AgentBlock = NonNullable<MyPhone["agent_block"]>;

type ConversationLike = { is_private?: boolean; team_visibility?: string; share_token?: string | null; profile_pinned_at?: number | null };

/**
 * Why a text would not reach the personal agent, with what the store's own
 * conversation row already says laid over the server's answer: a press of
 * the fix clears the block here before myPhone recomputes.
 */
export function liveAgentBlock(phone: MyPhone | null | undefined, conv: ConversationLike | null | undefined): AgentBlock | null {
  const block = phone?.agent_block ?? null;
  if (!block || !conv) return block;
  if (block === "team_visible" && conv.is_private && conv.team_visibility === "private") return null;
  if ((block === "share_link" || block === "public_profile") && !conv.share_token && !conv.profile_pinned_at) return null;
  return block;
}

/** What the screen says about the block: a name and a state, never a paragraph. */
export const AGENT_BLOCK_LABEL: Record<AgentBlock, string> = {
  team_visible: "Your team can see it",
  share_link: "It has a share link",
  public_profile: "It is on your public profile",
  co_owned: "Someone else co-owns it",
  team_owned: "A team owns it",
  not_owner: "It belongs to someone else",
  no_anchor: "No personal agent yet",
};

/** The agent row's name, which says whether a text gets through right now. */
export function agentRowLabel(block: AgentBlock | null): string {
  return block ? "Texts can't reach your agent" : "Texts reach your agent";
}

/** Blocks one press here can clear, through the store's visibility writes. */
export function agentFixable(block: AgentBlock | null): boolean {
  return block === "team_visible" || block === "share_link" || block === "public_profile";
}

type FixStore = {
  conversations: Record<string, ConversationLike | undefined>;
  sessions: Record<string, ConversationLike | undefined>;
  setPrivacy: (id: string, isPrivate: boolean) => void;
  setShareLink: (id: string, token: string | null) => void;
};

/**
 * Make the personal agent's conversation readable by its owner alone, the
 * way the session header does it: setPrivacy(true) (dispatch setPrivacy,
 * patchConversationVisibility on the server) and, when it has one, the share
 * link off, which also takes it off the public profile.
 */
export function makeAgentPrivate(store: FixStore, conversationId: string, block: AgentBlock | null) {
  const row = store.conversations[conversationId] ?? store.sessions[conversationId];
  const shared = block === "share_link" || block === "public_profile" || !!row?.share_token || !!row?.profile_pinned_at;
  const visible = block === "team_visible" || (!!row && !(row.is_private && row.team_visibility === "private"));
  if (visible) store.setPrivacy(conversationId, true);
  if (shared) store.setShareLink(conversationId, null);
}

/**
 * Whether making the agent private takes its conversation away from a team: then the changes it made with the team
 * stay there, and are listed before the press (HideFromTeamReview, the phone's HideSession).
 */
export function agentLeavesTeam(store: Pick<FixStore, "conversations" | "sessions">, conversationId: string, block: AgentBlock | null): boolean {
  const row = store.conversations[conversationId] ?? store.sessions[conversationId];
  return block === "team_visible" || (!!row && sessionWorkspaceOf(row) !== null);
}

/** The six digits as they are easiest to read off a screen and type: 123 456. */
export function spacedCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/** A pairing number as typed is acceptable when it normalizes to E.164. */
export { normalizeHandle } from "@codecast/convex/convex/lib/phoneHandle";

export function pairingText(token: string): string {
  return `Pair my phone with codecast: ${token}`;
}

/** iOS looks for &body, Android reads a query parameter. A QR can be
 * scanned by either, so include both delimiters with an empty first field. */
export function smsLink(line: string, body: string, platform: "ios" | "android" | "qr"): string {
  const separator = platform === "ios" ? "&" : platform === "android" ? "?" : "?&";
  return `sms:${line}${separator}body=${encodeURIComponent(body)}`;
}

/** Texting waits on the phone: none paired, or it texted STOP. Unknown until the phone's state has loaded, so nothing waits then. */
export function textingWaits(phone: MyPhone | null | undefined): boolean {
  return !!phone && (!phone.verified || phone.opted_out);
}

export function phoneDeliveryLabel(phone: MyPhone | null | undefined): string {
  if (!phone) return "…";
  if (!phone.line) return "Unavailable";
  if (!phone.verified) return "Not paired";
  return phone.opted_out ? "Texts off" : "Paired";
}

/** Said on the pairing screen, because a phone that texted STOP gets no reply. */
export function stoppedPairingText(line: string): string {
  return `That phone texted STOP before. Text START to ${formatHandle(line)}, then send the pairing text again.`;
}
