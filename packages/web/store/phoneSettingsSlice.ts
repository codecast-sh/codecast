// Settings › Phone writes (docs/proposals/personal-integrations.md section 1,
// Pairing). The one home is the myPhone singleton (channels.linqInbound.myPhone,
// localFirst): each action paints the draft in the same tick and rides
// `dispatch` to the side effect of the same name (convex/dispatch.ts).
//
// The pairing code is the one thing the draft cannot hold: the server mints it
// and keeps only its hash, so startPhonePairing resolves with it for the
// window that pressed, and nothing else ever sees it.
import { asyncAction } from "./mutativeMiddleware";
import type { MyPhone } from "@codecast/convex/convex/channels/linqInbound";
import { normalizeHandle } from "@codecast/convex/convex/lib/phoneHandle";

export type { MyPhone };
export type PhoneTextKinds = Partial<Pick<MyPhone, "text_decisions" | "text_blocked" | "text_deploy_failed" | "text_from_team">>;
export type TokenPairing = { pairing_id: string; token: string; expires_at: number; line: string };
export type PairingStart = { code: string; expires_at: number; line: string | null };

export type PhoneSettingsSliceActions = {
  startPhoneTokenPairing: () => Promise<TokenPairing>;
  cancelPhoneTokenPairing: (pairingId: string) => Promise<boolean>;
  /** Issue a code for `handle` (any spelling the server accepts; the draft
   *  holds it normalized). Resolves with the code to show; rejects with the
   *  server's words (a bad number, too many codes). */
  startPhonePairing: (handle: string) => Promise<PairingStart>;
  /** Forget the paired phone: no texts either way until they pair again. */
  unpairPhone: () => Promise<unknown>;
  /** Which kinds of alert codecast texts. */
  setPhoneTextKinds: (kinds: PhoneTextKinds) => Promise<unknown>;
};

/** The store slot this slice writes; null until it first syncs. */
export type PhoneSettingsSliceState = { myPhone: MyPhone | null };
type PhoneDraft = PhoneSettingsSliceState;

export function createPhoneSettingsSlice(): PhoneSettingsSliceActions {
  return {
    // Only the inbound text changes myPhone. The dispatch result stays in memory.
    startPhoneTokenPairing: asyncAction(function () {}) as unknown as PhoneSettingsSliceActions["startPhoneTokenPairing"],
    cancelPhoneTokenPairing: asyncAction(function (_pairingId: string) {}) as unknown as PhoneSettingsSliceActions["cancelPhoneTokenPairing"],
    startPhonePairing: asyncAction(function (this: PhoneDraft, handle: string) {
      const normalized = normalizeHandle(handle);
      if (this.myPhone && normalized && !normalized.includes("@")) {
        // A new number starts unpaired; the same number re-asking keeps its pairing.
        if (this.myPhone.handle !== normalized) {
          this.myPhone.handle = normalized;
          this.myPhone.verified = false;
          this.myPhone.opted_out = false;
        }
      }
    }) as unknown as PhoneSettingsSliceActions["startPhonePairing"],
    unpairPhone: asyncAction(function (this: PhoneDraft) {
      if (!this.myPhone) return;
      this.myPhone.handle = null;
      this.myPhone.verified = false;
      this.myPhone.opted_out = false;
      this.myPhone.pairing_until = null;
      this.myPhone.pairing_id = null;
    }) as unknown as PhoneSettingsSliceActions["unpairPhone"],
    setPhoneTextKinds: asyncAction(function (this: PhoneDraft, kinds: PhoneTextKinds) {
      if (!this.myPhone) return;
      for (const k of ["text_decisions", "text_blocked", "text_deploy_failed", "text_from_team"] as const) {
        if (typeof kinds[k] === "boolean") this.myPhone[k] = kinds[k];
      }
    }) as unknown as PhoneSettingsSliceActions["setPhoneTextKinds"],
  };
}
