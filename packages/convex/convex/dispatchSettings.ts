// The person's own settings writes behind dispatch (convex/dispatch.ts spreads
// these into SIDE_EFFECTS): Settings › Voice, the dictation switch and
// Settings › Phone. Each store action paints the draft first; these are the
// server writes it reconciles against. No Convex functions here, so dispatch
// can import it without a cycle.
import { api } from "./_generated/api";

type Ctx = { runMutation?: (fn: any, args: any) => Promise<any> };
type PhoneKinds = { text_decisions?: boolean; text_blocked?: boolean; text_deploy_failed?: boolean; text_from_team?: boolean };
const PHONE_KINDS = ["text_decisions", "text_blocked", "text_deploy_failed", "text_from_team"] as const;

export const SETTINGS_SIDE_EFFECTS: Record<string, (ctx: Ctx, userId: unknown, args: any) => Promise<any>> = {
  // Settings › Voice (store setVoiceIdEnabled / deleteMyVoiceprints).
  setVoiceIdEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.voiceprints.setVoiceIdEnabled, { enabled: !!enabled }),
  deleteMyVoiceprints: async (ctx) => ctx.runMutation!(api.voiceprints.deleteMyVoiceprints, {}),
  // The dictation switch (store setDictationEnabled).
  setDictationEnabled: async (ctx, _userId, [enabled]: [boolean]) => ctx.runMutation!(api.dictation.setDictationEnabled, { enabled: !!enabled }),
  // Settings › Phone (store phoneSettingsSlice). Pairing returns the 6-digit
  // code to the pressing window and nowhere else.
  startPhonePairing: async (ctx, _userId, [handle]: [string]) => ctx.runMutation!(api.channels.linqInbound.startPairing, { handle }),
  unpairPhone: async (ctx) => ctx.runMutation!(api.channels.linqInbound.unpair, {}),
  setPhoneTextKinds: async (ctx, _userId, [kinds]: [PhoneKinds]) =>
    ctx.runMutation!(
      api.channels.linqInbound.updateTextSettings,
      Object.fromEntries(PHONE_KINDS.filter((k) => typeof kinds?.[k] === "boolean").map((k) => [k, kinds[k]])),
    ),
};
