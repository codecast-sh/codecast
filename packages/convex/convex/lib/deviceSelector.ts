import { cloudHostBootable, deviceDisplayName } from "@codecast/shared/contracts";
import { DEVICE_ONLINE_MS } from "../deviceRouting";

/**
 * Resolve a `cast spawn --device <value>` selector against the user's devices
 * (and, for id/label only, the team agent boxes they may target). The value is
 * whatever the human typed: a device_id, the stored label, a name a person
 * set, or the name the UI shows (deviceDisplayName — "Cloud Linux" for the
 * host whose stored label is "Linux - ip-172-31-40-243"), matched
 * case-insensitively. device_id wins outright, then the stored label, then
 * the chosen name — a display name that happens to equal another machine's
 * label must not shadow it. Last comes a device_id prefix of at least the
 * eight characters the CLI prints for a device (cast devices ls), which
 * `cast migrate --to` and `cast trigger add --device` already take; anything
 * shorter stays unknown, so a typo cannot land on a machine.
 *
 * Generated display names ("Cloud Linux", "AWS Linux") are matched against the
 * user's OWN devices only: a teammate's agent box (is_remote + linux) also
 * displays as "Cloud Linux", and a user without a host of their own must not
 * land on it by name. A box whose shown name is its own (its hostname, a name
 * a person set, its cloud host's name: the "Mac-mini" cast devices ls prints)
 * resolves by that name, after the user's own devices. A display name is
 * not unique either (two remote boxes, or rows a re-registered machine left
 * behind): a shared name resolves only when exactly one match is online or a
 * cloud host that can be woken, else it throws rather than picking the first.
 *
 * Throws on an unknown value rather than falling back to auto-routing: a typo'd
 * `--device` silently starting the session on the laptop is exactly the failure
 * the flag exists to prevent.
 */
export type DeviceSelectorRow = {
  device_id: string;
  label?: string;
  platform?: string;
  is_remote?: boolean;
  display_name?: string | null;
  last_seen?: number;
  cloud_host?: { name?: string | null; managed_by: string; state: string; at: number } | null;
};

/** How much of a device id the CLI prints (`device_id.slice(0, 8)`). */
const PRINTED_DEVICE_ID_CHARS = 8;

function shownName(d: DeviceSelectorRow): string {
  return deviceDisplayName({
    label: d.label ?? d.device_id,
    platform: d.platform ?? "",
    is_remote: d.is_remote,
    display_name: d.display_name,
    cloud_host: d.cloud_host,
  });
}

/** A box's shown name, lowercased, when it names that machine rather than its
 *  kind: the hostname, a name a person set, or its cloud host's name. */
function ownName(d: DeviceSelectorRow): string | undefined {
  const shown = shownName(d).trim().toLowerCase();
  const hostname = (d.label ?? "").replace(/^(macOS|Linux|Windows)\s*-\s*/i, "").replace(/\.local$/i, "").trim().toLowerCase();
  const own = [d.display_name, d.cloud_host?.name].map((n) => (n ?? "").trim().toLowerCase());
  return shown && (shown === hostname || own.includes(shown)) ? shown : undefined;
}

function onlyDeviceNamed(wanted: string, matches: DeviceSelectorRow[], roster: DeviceSelectorRow[]): string | undefined {
  if (matches.length <= 1) return matches[0]?.device_id;
  const now = Date.now();
  const seen = roster.map((d) => ({ ...d, online: now - (d.last_seen ?? 0) < DEVICE_ONLINE_MS }));
  const usable = seen.filter((d) => matches.some((m) => m.device_id === d.device_id) && (d.online || cloudHostBootable(d, seen)));
  if (usable.length === 1) return usable[0].device_id;
  throw new Error(`"${wanted}" names ${matches.length} of your devices — use the device id: ${matches.map((d) => d.device_id).join(", ")}`);
}

export function resolveDeviceSelector(
  devices: DeviceSelectorRow[],
  value: string,
  boxes: DeviceSelectorRow[] = [],
): string {
  const wanted = value.trim();
  const all = [...devices, ...boxes];
  const byId = all.find((d) => d.device_id === wanted);
  if (byId) return byId.device_id;
  const byLabel = all.find((d) => (d.label ?? "").toLowerCase() === wanted.toLowerCase());
  if (byLabel) return byLabel.device_id;
  const wantedName = wanted.toLowerCase();
  const byChosen = all.filter((d) => (d.display_name ?? "").trim().toLowerCase() === wantedName);
  const chosen = onlyDeviceNamed(wanted, byChosen, all);
  if (chosen) return chosen;
  const byDisplayName = devices.filter((d) => shownName(d).toLowerCase() === wantedName);
  const shown = onlyDeviceNamed(wanted, byDisplayName, devices);
  if (shown) return shown;
  const byBoxName = boxes.filter((d) => ownName(d) === wantedName);
  const box = onlyDeviceNamed(wanted, byBoxName, boxes);
  if (box) return box;
  if (wanted.length >= PRINTED_DEVICE_ID_CHARS) {
    const byIdPrefix = all.filter((d) => d.device_id.toLowerCase().startsWith(wantedName));
    if (byIdPrefix.length > 1) {
      throw new Error(`"${wanted}" names ${byIdPrefix.length} of your devices — use the device id: ${byIdPrefix.map((d) => d.device_id).join(", ")}`);
    }
    if (byIdPrefix.length === 1) return byIdPrefix[0].device_id;
  }
  const known = all.map((d) => `${shownName(d)} (${d.device_id.slice(0, PRINTED_DEVICE_ID_CHARS)})`).join(", ") || "(none registered)";
  throw new Error(`Unknown device "${wanted}". Your devices: ${known}`);
}
