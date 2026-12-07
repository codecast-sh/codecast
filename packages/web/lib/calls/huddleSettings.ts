// How a person's huddles start in each workspace: with Scribe invited, the
// agent that keeps the call's board. Per person (the clientState.ui bag, so it follows them to
// every device) and per workspace (keyed by workspace key: "team:<id>", or
// "user:<id>" for the person's own huddles). Absent means the key's default:
// Scribe joins every huddle unless the person turned it off for that workspace.
import { parseRoomKey } from "@codecast/shared/contracts";
import { useInboxStore } from "../../store/inboxStore";

export type HuddleSettingKey = "huddleAutoScribe";

const HUDDLE_SETTING_DEFAULTS: Record<HuddleSettingKey, boolean> = { huddleAutoScribe: true };

/** A huddle's workspace. One person's own huddle (a solo huddle, a private
 *  session's room: the server's `personal`, or a room of only `me` before the
 *  record loads) is their personal workspace, though it bills to a team it
 *  borrowed; any other huddle is its team's. Null until it can be told. */
export type HuddleWorkspace = { key: string; teamId: string | null; personal: boolean };

export function huddleWorkspace(
  roomKey: string | null | undefined,
  live: { team_id?: string | null; personal?: boolean } | null | undefined,
  me: string | null | undefined,
): HuddleWorkspace | null {
  if (!me) return null;
  const room = roomKey ? parseRoomKey(roomKey) : null;
  const mine = room?.kind === "dm" && room.users.length === 1 && room.users[0] === me;
  if (live?.personal || mine) return { key: `user:${me}`, teamId: null, personal: true };
  return live?.team_id ? { key: `team:${live.team_id}`, teamId: live.team_id, personal: false } : null;
}

/** What the person calls a huddle's workspace: Personal, or its team's name. */
export function huddleWorkspaceName(ws: HuddleWorkspace | null, teams: ReadonlyArray<{ _id?: unknown; name?: string }> | null | undefined): string {
  if (ws?.personal) return "Personal";
  return (teams ?? []).find((t) => String(t?._id) === ws?.teamId)?.name ?? "this workspace";
}

export function readHuddleSetting(ui: unknown, key: HuddleSettingKey, workspace: string | null): boolean {
  if (!workspace) return false;
  const stored = (ui as { [k in HuddleSettingKey]?: Record<string, boolean> } | undefined)?.[key]?.[workspace];
  return typeof stored === "boolean" ? stored : HUDDLE_SETTING_DEFAULTS[key];
}

export function useHuddleSetting(key: HuddleSettingKey, workspace: string | null): boolean {
  return useInboxStore((s) => readHuddleSetting(s.clientState?.ui, key, workspace));
}

/** Write any of the settings for one workspace, leaving the other workspaces' as they are. */
export function setHuddleSettings(workspace: string, values: Partial<Record<HuddleSettingKey, boolean>>): void {
  const s = useInboxStore.getState();
  const ui = s.clientState.ui;
  const patch: { [k in HuddleSettingKey]?: Record<string, boolean> } = {};
  for (const [k, v] of Object.entries(values) as Array<[HuddleSettingKey, boolean]>) {
    if (readHuddleSetting(ui, k, workspace) !== v) patch[k] = { ...ui?.[k], [workspace]: v };
  }
  if (Object.keys(patch).length) s.updateClientUI(patch);
}
