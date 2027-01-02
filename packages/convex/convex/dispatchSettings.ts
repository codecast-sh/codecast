// The person's own settings writes behind dispatch (convex/dispatch.ts spreads
// these into SIDE_EFFECTS): Settings › Voice, the dictation switch,
// Settings › Phone, Handoff to Device and the Shepherd line on a task. Each store action paints the draft first; these are the
// server writes it reconciles against. No Convex functions here, so dispatch
// can import it without a cycle.
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { setClearSessionsOnPrFor } from "./prSessionClear";

type Ctx = { db: any; runMutation?: (fn: any, args: any) => Promise<any> };
type PhoneKinds = { text_decisions?: boolean; text_blocked?: boolean; text_deploy_failed?: boolean; text_from_team?: boolean };
const PHONE_KINDS = ["text_decisions", "text_blocked", "text_deploy_failed", "text_from_team"] as const;

export const SETTINGS_SIDE_EFFECTS: Record<string, (ctx: Ctx, userId: unknown, args: any) => Promise<any>> = {
  // Settings › Voice (store setVoiceIdEnabled / deleteMyVoiceprints).
  setVoiceIdEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.voiceprints.setVoiceIdEnabled, { enabled: !!enabled }),
  deleteMyVoiceprints: async (ctx) => ctx.runMutation!(api.voiceprints.deleteMyVoiceprints, {}),
  // The dictation switch (store setDictationEnabled).
  setDictationEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setDictationEnabled, { enabled: !!enabled }),
  // The Shepherd line on a task (store setTaskShepherd): a session of the person's hears the answer on it, or stops.
  setTaskShepherd: async (ctx, _userId, [taskId, conversationId, enabled]: [string, string | undefined, boolean]) =>
    ctx.runMutation!((api as any).taskShepherd.set, { task_id: taskId, ...(conversationId ? { conversation_id: conversationId } : {}), enabled: !!enabled }),
  // The press that sends what the shepherd kept (store tellTaskShepherd): one comment, the kept changes, or all. Only the person whose shepherd it is.
  tellTaskShepherd: async (ctx, _userId, [taskId, pick]: [string, { comment_id?: string; changes?: boolean }?]) =>
    ctx.runMutation!((api as any).taskShepherd.tell, { task_id: taskId, ...(pick?.comment_id ? { comment_id: pick.comment_id } : {}), ...(pick?.changes ? { changes: true } : {}) }),
  // The Read aloud switch (store setReadAloud).
  setReadAloud: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setReadAloud, { enabled: !!enabled }),
  // Older tabs may still send these actions.
  setAskObserverEnabled: async () => undefined,
  dismissObserverSuggestion: async () => ({ ok: false }),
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
  // One operation on a client's starred, hidden and ordered models (store
  // setModelPreference paints currentUser.model_preferences first). A refusal
  // throws and the client's write rolls back.
  setModelPreference: async (ctx, _userId, [agent, op]: [string, any]) => ctx.runMutation!(api.users.updateModelPreference, { agent, op }),
  // Handoff to Device (store handOffToPhone): the person's phone opens this session the next time it comes to the front.
  handOffToPhone: async (ctx, _userId, [conversationId]: [string]) => ctx.runMutation!(api.phoneHandoff.handOff, { conversation_id: String(conversationId) }),
};
