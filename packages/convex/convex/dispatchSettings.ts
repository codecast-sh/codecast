// The person's own settings writes behind dispatch (convex/dispatch.ts spreads
// these into SIDE_EFFECTS): Settings › Voice, the dictation switch,
// Settings › Phone, Handoff to Device and the controls of temporary sessions. Each store action paints the draft first; these are the
// server writes it reconciles against. No Convex functions here, so dispatch
// can import it without a cycle.
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { dismissObserverSuggestionCore, setAskObserverFor } from "./lib/askObserver";
import { setClearSessionsOnPrFor } from "./prSessionClear";

type Ctx = { db: any; scheduler?: any; runMutation?: (fn: any, args: any) => Promise<any> };
type PhoneKinds = { text_decisions?: boolean; text_blocked?: boolean; text_deploy_failed?: boolean; text_from_team?: boolean };
const PHONE_KINDS = ["text_decisions", "text_blocked", "text_deploy_failed", "text_from_team"] as const;

export const SETTINGS_SIDE_EFFECTS: Record<string, (ctx: Ctx, userId: unknown, args: any) => Promise<any>> = {
  // Settings › Voice (store setVoiceIdEnabled / deleteMyVoiceprints).
  setVoiceIdEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.voiceprints.setVoiceIdEnabled, { enabled: !!enabled }),
  deleteMyVoiceprints: async (ctx) => ctx.runMutation!(api.voiceprints.deleteMyVoiceprints, {}),
  // The dictation switch (store setDictationEnabled).
  setDictationEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setDictationEnabled, { enabled: !!enabled }),
  // The opt-in ask observer and its owner-only Dismiss.
  setAskObserverEnabled: async (ctx, userId, [enabled]: [boolean]) => {
    if (await setAskObserverFor(ctx, userId as Id<"users">, enabled === true)) await ctx.scheduler.runAfter(0, internal.idleSummary.closeAskObserverSuggestions, { user_id: userId as Id<"users"> });
  },
  dismissObserverSuggestion: async (ctx, userId, [decisionId]: [string]) => dismissObserverSuggestionCore(ctx, userId as Id<"users">, String(decisionId)),
  // Settings › Phone (store phoneSettingsSlice). Pairing returns the 6-digit
  // code to the pressing window and nowhere else.
  startPhonePairing: async (ctx, _userId, [handle]: [string]) => ctx.runMutation!(api.channels.linqInbound.startPairing, { handle }),
  unpairPhone: async (ctx) => ctx.runMutation!(api.channels.linqInbound.unpair, {}),
  setPhoneTextKinds: async (ctx, _userId, [kinds]: [PhoneKinds]) =>
    ctx.runMutation!(
      api.channels.linqInbound.updateTextSettings,
      Object.fromEntries(PHONE_KINDS.filter((k) => typeof kinds?.[k] === "boolean").map((k) => [k, kinds[k]])),
    ),
  // The viewer's own settings on the users row (store actions paint
  // currentUser first): notifications, and clearing sessions when their pull request ends.
  updateNotificationSettings: async (ctx, _userId, [patch]: [Record<string, any>]) => ctx.runMutation!(api.users.updateNotificationPreferences, patch as any),
  setClearSessionsOnPr: async (ctx, userId, [mode]: [string | null]) => setClearSessionsOnPrFor(ctx, userId as Id<"users">, mode as any),
  // The telemetry opt-out (store setTelemetryOptOut), on the users row.
  setTelemetryOptOut: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.users.setTelemetryOptOut, { enabled: !!enabled }),
  // Handoff to Device (store handOffToPhone): the person's phone opens this session the next time it comes to the front.
  handOffToPhone: async (ctx, _userId, [conversationId]: [string]) => ctx.runMutation!(api.phoneHandoff.handOff, { conversation_id: String(conversationId) }),
  // Temporary sessions (store temporarySlice): the session's own header and menu, the Recently expired view and Settings. Each runs
  // the public mutation of the same name (sessionDelete.ts), which holds every rule (owner only, never a running agent, the day of grace).
  // A stub id that has not become a conversation yet normalizes to nothing and the write is dropped: the store only dispatches a real one.
  markTemporary: async (ctx, _userId, [conversationId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (id) await ctx.runMutation!(api.sessionDelete.markTemporary, { conversation_id: id });
  },
  keepTemporary: async (ctx, _userId, [conversationId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (id) await ctx.runMutation!(api.sessionDelete.keepTemporary, { conversation_id: id });
  },
  // Delete now answers "busy" (its agent runs) or "permanent" (something points at it) without deleting; the store painted it as expired
  // first, so both throw here and the store rolls the paint back with the reason. The sweep makes a pointed-at session permanent on its own.
  deleteTemporaryNow: async (ctx, _userId, [conversationId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (!id) return;
    const outcome = await ctx.runMutation!(api.sessionDelete.deleteTemporaryNow, { conversation_id: id });
    if (outcome?.status === "busy") throw new Error("This session's agent is still running, so it cannot be deleted yet");
    if (outcome?.status === "permanent") throw new Error("Something outside this session points at it, so it is kept");
  },
  dismissTemporaryNotice: async (ctx, _userId, [conversationId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (id) await ctx.runMutation!(api.sessionDelete.dismissTemporaryNotice, { conversation_id: id });
  },
  setTemporaryIdle: async (ctx, _userId, [idleMs]: [number]) => ctx.runMutation!(api.sessionDelete.setTemporaryIdle, { idle_ms: idleMs }),
};
