// What a person sees for a Claude provider profile on one machine: a name, an
// icon and a color they set, with defaults derived from the profile's id. The
// profile itself (id and model list) is reported by the machine
// (modelOptions.ts); only this look is stored server-side, on the device row.
// PURE isomorphic data: the server validates with it, web and phone draw from it.

import {
  MAX_CLAUDE_PROVIDER_PROFILES,
  isClaudeProviderProfileId,
  type ClaudeProviderModel,
  type ClaudeProviderProfile,
  type DeviceClaudeProfileInventory,
} from "./modelOptions";

/** Icon keys a profile can wear. The first three are brand marks, the rest are
 *  generic; each surface maps a key to its own glyph. */
export const CLAUDE_PROFILE_ICONS = ["claude", "opencode", "kimi", "plug", "cloud", "server", "globe", "zap", "star", "flame", "cpu"] as const;
export type ClaudeProfileIcon = (typeof CLAUDE_PROFILE_ICONS)[number];
/** Spoken names for the icon radios. */
export const CLAUDE_PROFILE_ICON_LABELS: Record<ClaudeProfileIcon, string> = {
  claude: "Claude", opencode: "OpenCode", kimi: "Kimi", plug: "Plug", cloud: "Cloud", server: "Server", globe: "Globe", zap: "Lightning bolt", star: "Star", flame: "Flame", cpu: "Chip",
};
/** The Kimi icon: a plain "K" monogram, filled, drawn in a 24 box. Original
 *  artwork; web draws it as an svg path and the phone as an Svg path. */
export const KIMI_MARK_PATH = "M5 4h3.2v6.6L15 4h4.2l-7.3 8 7.6 8h-4.3l-6.2-6.6V20H5z";

/** The icon a profile wears until one is picked. */
export const DEFAULT_CLAUDE_PROFILE_ICON: ClaudeProfileIcon = "plug";

/** The palette, as the team and device colors name it. No color is the default. */
export const CLAUDE_PROFILE_COLORS = ["cyan", "blue", "violet", "magenta", "green", "yellow", "orange"] as const;
export type ClaudeProfileColor = (typeof CLAUDE_PROFILE_COLORS)[number];

export const CLAUDE_PROFILE_NAME_MAX = 40;

/** One profile's stored look; every field optional, an absent one is the default. */
export interface ClaudeProfileLook {
  name?: string;
  icon?: ClaudeProfileIcon;
  color?: ClaudeProfileColor;
}

/** What the person typed: an empty string clears a field, an omitted one is left alone. */
export interface ClaudeProfileLookChange {
  name?: string;
  icon?: string;
  color?: string;
}

/** A look by profile id, as stored on a device row. */
export type ClaudeProfileLooks = Record<string, ClaudeProfileLook>;

/** The look to draw: defaults filled in from the id. */
export interface ResolvedClaudeProfileLook {
  id: string;
  name: string;
  icon: ClaudeProfileIcon;
  /** Null draws in the surface's neutral ink. */
  color: ClaudeProfileColor | null;
}

const isIcon = (v: unknown): v is ClaudeProfileIcon => typeof v === "string" && (CLAUDE_PROFILE_ICONS as readonly string[]).includes(v);
const isColor = (v: unknown): v is ClaudeProfileColor => typeof v === "string" && (CLAUDE_PROFILE_COLORS as readonly string[]).includes(v);

/** A typed name, whitespace collapsed and capped; null when blank. */
export function cleanClaudeProfileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, CLAUDE_PROFILE_NAME_MAX).trim();
  return cleaned || null;
}

/**
 * Applies one change to a profile's stored look. An unknown icon or color
 * throws (a typo is not stored); a blank clears the field. The result carries only
 * set fields, so a look with nothing set is `null` (the entry is dropped).
 */
export function applyClaudeProfileLookChange(prior: ClaudeProfileLook | undefined, change: ClaudeProfileLookChange): ClaudeProfileLook | null {
  const next: ClaudeProfileLook = { ...prior };
  if (change.name !== undefined) {
    const name = cleanClaudeProfileName(change.name);
    if (name) next.name = name;
    else delete next.name;
  }
  if (change.icon !== undefined) {
    const icon = change.icon.trim().toLowerCase();
    if (!icon) delete next.icon;
    else if (isIcon(icon)) next.icon = icon;
    else throw new Error("Pick an icon from the list");
  }
  if (change.color !== undefined) {
    const color = change.color.trim().toLowerCase();
    if (!color) delete next.color;
    else if (isColor(color)) next.color = color;
    else throw new Error("Pick a color from the list");
  }
  return Object.keys(next).length > 0 ? next : null;
}

/** A stored look read back defensively: only the keys known here survive. */
export function readClaudeProfileLook(raw: unknown): ClaudeProfileLook {
  const r = raw as { name?: unknown; icon?: unknown; color?: unknown } | null | undefined;
  const name = cleanClaudeProfileName(r?.name);
  return {
    ...(name ? { name } : {}),
    ...(isIcon(r?.icon) ? { icon: r.icon } : {}),
    ...(isColor(r?.color) ? { color: r.color } : {}),
  };
}

/** The name, icon and color to draw for a profile: set values, else the id,
 *  the neutral icon and no color. */
export function resolveClaudeProfileLook(profileId: string, look?: ClaudeProfileLook | null): ResolvedClaudeProfileLook {
  const read = readClaudeProfileLook(look);
  return { id: profileId, name: read.name ?? profileId, icon: read.icon ?? DEFAULT_CLAUDE_PROFILE_ICON, color: read.color ?? null };
}

/** The profiles a new session can start under on this machine: none unless its
 *  daemon says it can launch them. */
export function launchableClaudeProfiles(device: { claude_profiles?: Pick<DeviceClaudeProfileInventory, "profiles" | "can_launch"> | null } | null | undefined): ClaudeProviderProfile[] {
  const report = device?.claude_profiles;
  return report?.can_launch ? report.profiles.slice(0, MAX_CLAUDE_PROVIDER_PROFILES) : [];
}

/**
 * Whether a picker offers profile rows for a session on this machine, the one
 * answer web and phone both ask. A new session (`existing` false) rides its
 * create, which any daemon that can launch a profile follows. A session already
 * on the server is changed by a relaunch, and only a daemon that reads the
 * session's profile at every launch (`live_profile`) follows that: an older one
 * would ignore the pick, so the rows are not shown. The server refuses the same
 * change as a backstop.
 */
export function claudeProfileRowsOffered(
  device: { claude_profiles?: Pick<DeviceClaudeProfileInventory, "profiles" | "can_launch" | "live_profile"> | null } | null | undefined,
  existing: boolean,
): boolean {
  if (launchableClaudeProfiles(device).length === 0) return false;
  return !existing || device?.claude_profiles?.live_profile === true;
}

/** A profile row on a machine, with the look resolved, in the machine's order. */
export function claudeProfilesWithLooks(
  device: { claude_profiles?: Pick<DeviceClaudeProfileInventory, "profiles" | "can_launch"> | null; claude_profile_looks?: ClaudeProfileLooks | null } | null | undefined,
): Array<ResolvedClaudeProfileLook & { models: ClaudeProviderModel[] }> {
  return (device?.claude_profiles?.profiles ?? []).map((p) => ({ ...resolveClaudeProfileLook(p.id, device?.claude_profile_looks?.[p.id]), models: p.models }));
}

/** The profile a blank session is set to, when this machine can start it;
 *  otherwise undefined, which is the default account. */
export function launchableClaudeProfileFor(
  device: Parameters<typeof launchableClaudeProfiles>[0],
  profileId: string | null | undefined,
): ClaudeProviderProfile | undefined {
  if (!profileId || !isClaudeProviderProfileId(profileId)) return undefined;
  return launchableClaudeProfiles(device).find((p) => p.id === profileId);
}

/**
 * The machine a session's launch runs on: the one that owns it once routing has
 * placed it (owner_device_id is the truth then), else the machine the person
 * picked for it, a local-only request that rides the create (target_device_id).
 * The picker and the parked-create reconcile both ask this, so they never read
 * different machines for one row.
 */
export function launchDeviceId(row: { target_device_id?: string | null; owner_device_id?: string | null; targetDeviceId?: string | null; ownerDeviceId?: string | null } | null | undefined): string | undefined {
  return row?.owner_device_id ?? row?.ownerDeviceId ?? row?.target_device_id ?? row?.targetDeviceId ?? undefined;
}

/** The profile and model a blank session is set to, as this machine can start
 *  them: the default account (nulls) when it has no such profile, and the
 *  profile's own default model when it does not list the one asked for. */
export function launchClaudeProfilePick(
  device: Parameters<typeof launchableClaudeProfiles>[0],
  profileId: string | null | undefined,
  modelId: string | null | undefined,
): { profile: string | null; model: string | null } {
  const profile = launchableClaudeProfileFor(device, profileId);
  if (!profile) return { profile: null, model: null };
  return { profile: profile.id, model: modelId && profile.models.some((m) => m.id === modelId) ? modelId : null };
}

/** A model row: its id leads (it is what is selected), its display name
 *  beside it when there is one different from the id. */
export function claudeProfileModelLabel(model: Pick<ClaudeProviderModel, "id" | "name">): { id: string; name: string | null } {
  return { id: model.id, name: model.name && model.name !== model.id ? model.name : null };
}
