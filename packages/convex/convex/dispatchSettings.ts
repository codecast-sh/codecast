// The person's own settings writes behind dispatch (convex/dispatch.ts spreads
// these into SIDE_EFFECTS): Settings › Voice, the dictation switch,
// Settings › Phone, Handoff to Device, the controls of temporary sessions and the Shepherd line on a task. Each store action paints the draft first; these are the
// server writes it reconciles against. No Convex functions here, so dispatch
// can import it without a cycle.
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { performSetSessionCleanChat } from "./lib/cleanChat";
import { setClearSessionsOnPrFor } from "./prSessionClear";
import { setAutoContinueStalledFor } from "./lib/parkCheck";
import { parsePress } from "./lib/temporaryPress";

type Ctx = { db: any; runMutation?: (fn: any, args: any) => Promise<any> };
type PhoneKinds = { text_decisions?: boolean; text_blocked?: boolean; text_deploy_failed?: boolean; text_from_team?: boolean };
const PHONE_KINDS = ["text_decisions", "text_blocked", "text_deploy_failed", "text_from_team"] as const;

export const SETTINGS_SIDE_EFFECTS: Record<string, (ctx: Ctx, userId: unknown, args: any, result?: any) => Promise<any>> = {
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
  // A refused shepherd write put back (store restoreTaskShepherd): an action only so a follower window tells its host; the server has nothing to do.
  restoreTaskShepherd: async () => null,
  // The Read aloud switch (store setReadAloud).
  setReadAloud: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setReadAloud, { enabled: !!enabled }),
  // Read new replies (store setReadAloudReplies).
  setReadAloudReplies: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setReadAloudReplies, { enabled: !!enabled }),
  // Older tabs may still send these actions.
  setAskObserverEnabled: async () => undefined,
  dismissObserverSuggestion: async () => ({ ok: false }),
  // Only the requesting window gets the token or legacy code.
  startPhoneTokenPairing: async (ctx) => ctx.runMutation!(api.channels.linqInbound.startTokenPairing, {}),
  cancelPhoneTokenPairing: async (ctx, _userId, [pairing_id]: [string]) => ctx.runMutation!(api.channels.linqInbound.cancelTokenPairing, { pairing_id }),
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
  setAutoContinueStalled: async (ctx, userId, [on]: [boolean]) => setAutoContinueStalledFor(ctx, userId as Id<"users">, on === true),
  // The telemetry opt-out (store setTelemetryOptOut), on the users row.
  setTelemetryOptOut: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.users.setTelemetryOptOut, { enabled: !!enabled }),
  // The trigger form's edit when only the server can judge it (store editTriggerChecked): the form waits for this answer.
  // Same write and same undo as dispatch's editTrigger.
  editTriggerChecked: async (ctx, _userId, [taskId, fields]: [string, Record<string, unknown>]) => {
    const ok = await ctx.runMutation!(api.agentTasks.webUpdate, { ...fields, task_id: taskId });
    if (ok === false) throw new Error("This trigger can no longer be edited: it is running or finished");
    return ok;
  },
  // One operation on a client's starred, hidden and ordered models (store
  // setModelPreference paints currentUser.model_preferences first). A refusal
  // throws and the client's write rolls back.
  setModelPreference: async (ctx, _userId, [agent, op]: [string, any]) => ctx.runMutation!(api.users.updateModelPreference, { agent, op }),
  // Handoff to Device (store handOffToPhone): the person's phone opens this session the next time it comes to the front.
  handOffToPhone: async (ctx, _userId, [conversationId]: [string]) => ctx.runMutation!(api.phoneHandoff.handOff, { conversation_id: String(conversationId) }),
  // Temporary sessions (store temporarySlice): the session's own header and menu, the Recently expired view and Settings. Each runs
  // the public mutation of the same name (sessionDelete.ts), which holds every rule (owner only, never a running agent, the day of grace).
  // A stub id that has not become a conversation yet normalizes to nothing and the write is dropped: the store only dispatches a real one.
  // The press of the button rides in the action's result (the store's return value, kept unchanged in the outbox): the window, its seq
  // and the revision and messages the person was looking at (lib/temporaryPress). A client that sends none names nothing, so its Make
  // temporary on a kept session and its Delete now are ignored, and its Keep applies. The answer carries the row's revision, and says
  // what the server holds when it ignored a press, so the window settles its paint to it.
  markTemporary: async (ctx, _userId, [conversationId]: [string], result?: any) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    const press = parsePress(result?.press);
    if (id) return ctx.runMutation!(api.sessionDelete.markTemporary, { conversation_id: id, ...(press ? { press } : {}) });
  },
  keepTemporary: async (ctx, _userId, [conversationId]: [string], result?: any) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    const press = parsePress(result?.press);
    if (id) return ctx.runMutation!(api.sessionDelete.keepTemporary, { conversation_id: id, ...(press ? { press } : {}) });
  },
  // Delete now answers "busy" (its agent runs), "permanent" (something points at it) or "expired" without throwing: a throw here
  // would roll back this whole transaction, undoing the stop of a hosted runner and the make-permanent the mutation just committed.
  // The outcome goes back to the store (the action's result), which takes its paint back for a refusal.
  deleteTemporaryNow: async (ctx, _userId, [conversationId]: [string], result?: any) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (!id) return null;
    const press = parsePress(result?.press);
    return ctx.runMutation!(api.sessionDelete.deleteTemporaryNow, { conversation_id: id, ...(press ? { press } : {}) });
  },
  dismissTemporaryNotice: async (ctx, _userId, [conversationId]: [string]) => {
    const id = ctx.db.normalizeId("conversations", String(conversationId));
    if (id) await ctx.runMutation!(api.sessionDelete.dismissTemporaryNotice, { conversation_id: id });
  },
  setTemporaryIdle: async (ctx, _userId, [idleMs]: [number]) => ctx.runMutation!(api.sessionDelete.setTemporaryIdle, { idle_ms: idleMs }),
  // A session's clean chat (store setSessionCleanChat): its thread, and a note that tells its agent.
  setSessionCleanChat: async (ctx, userId, [conversationId, on]: [string, boolean]) => performSetSessionCleanChat(ctx, userId as Id<"users">, conversationId as Id<"conversations">, on),
};
