// Machine-local OpenCode profiles: the isolated OpenCode setups a machine can
// run a session under, each with its own data, config and state dirs. The
// server knows a profile by its id and the model ids it lists. Keys, base URLs
// and paths never enter these shapes. PURE isomorphic data for the daemon, the
// server and the apps. Import it by path, never through a barrel.

import { isClaudeProviderModelId, isClaudeProviderModelName } from "./modelOptions";
import { normalizeProfileInventory, type DeviceProfileInventory, type ProfileInventoryModel, type ProfileInventoryProfile } from "./profileInventory";

/** One model an OpenCode profile lists, as `<provider>/<model>`. Readers fall back to `id`. */
export type OpencodeProfileModel = ProfileInventoryModel;

/** Public metadata about one machine-local OpenCode profile. `id` is its name on its machine, for example `go`. */
export type OpencodeProfile = ProfileInventoryProfile;

export type DeviceOpencodeProfileInventory = DeviceProfileInventory<OpencodeProfile>;

export const MAX_OPENCODE_PROFILES = 16;
export const MAX_OPENCODE_MODELS_PER_PROFILE = 200;
/** Across every profile of one report, so sixteen full profiles cannot make a 3,200 model row. */
export const MAX_OPENCODE_MODELS_TOTAL = 400;

// The profile id rule of the daemon's profile dirs: an id names a dir and lands in a
// launch file, so no slash, no dot-dot start, no spaces. Lowercase only, unlike
// Codex's rule, because `Work` and `work` are one folder on a case-insensitive disk
// (macOS, Windows) and two profiles with one login between them is a bug.
const OPENCODE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;

export function isOpencodeProfileId(id: string): boolean {
  return OPENCODE_PROFILE_ID_RE.test(id);
}

/** The same charset and no-URL discipline as a Claude provider model id. */
export function isOpencodeModelId(id: string): boolean {
  return isClaudeProviderModelId(id);
}

export function isOpencodeModelName(name: string): boolean {
  return isClaudeProviderModelName(name);
}

/** A daemon's report rebuilt from the keys known here (see normalizeProfileInventory). */
export function normalizeOpencodeProfileInventory(raw: unknown): Omit<DeviceOpencodeProfileInventory, "hash"> | null {
  return normalizeProfileInventory(raw, {
    maxProfiles: MAX_OPENCODE_PROFILES,
    maxModels: MAX_OPENCODE_MODELS_PER_PROFILE,
    maxModelsTotal: MAX_OPENCODE_MODELS_TOTAL,
    isId: isOpencodeProfileId,
    isModelId: isOpencodeModelId,
    isModelName: isOpencodeModelName,
  });
}

/** The words for a machine whose OpenCode store has neither generation's tables. Updating codecast is the way out only
 *  when there is a newer codecast to update to: on the newest version the honest word is "yet". */
export const OPENCODE_UNREADABLE_UPDATE = "Can't read this OpenCode version, update codecast";
export const OPENCODE_UNREADABLE_YET = "Can't read this OpenCode version yet";

/** What a machine's row says about it, and the one rule for showing it. Null for a machine that is not beating (a flag
 *  its daemon wrote before it went quiet is no news), and for a row from a daemon that does not send the field. It
 *  concerns OpenCode sessions only, so it is never a daemon state. `update_available` is the newer codecast release the
 *  machine could take (absent or empty when none is, or none has been looked for). */
export function opencodeStoreNote(row: { online: boolean; opencode_store_unreadable?: boolean | null; update_available?: string | null }): string | null {
  if (!row.online || row.opencode_store_unreadable !== true) return null;
  return row.update_available ? OPENCODE_UNREADABLE_UPDATE : OPENCODE_UNREADABLE_YET;
}
