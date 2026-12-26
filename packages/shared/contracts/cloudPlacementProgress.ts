/**
 * Where a cloud placement stands, written onto the conversation by the
 * laptop's `cast cloud start` child while it runs (cloud.reportPlacementProgress)
 * and read by the session's placement strip. Without it a placement is a
 * spinner for up to twenty minutes and then, at best, one error line naming a
 * step nobody saw start. Pure data; no runtime imports.
 */

/** The steps of a placement, in order. `launch` happens only when autoscale adds a host; a shared checkout skips `seed`. */
export const CLOUD_PLACEMENT_STEPS = ["host", "launch", "wake", "config", "checkout", "seed", "worktree", "start"] as const;
/** Steps a placement reaches only sometimes: shown once reached, never as a step still to come. */
export const CLOUD_PLACEMENT_OCCASIONAL_STEPS: ReadonlySet<string> = new Set(["launch"]);
export type CloudPlacementStep = (typeof CLOUD_PLACEMENT_STEPS)[number];

export const CLOUD_PLACEMENT_STEP_LABEL: Record<CloudPlacementStep, string> = {
  host: "Pick host",
  launch: "New host",
  wake: "Wake",
  config: "Agent config",
  checkout: "Repo",
  seed: "Your changes",
  worktree: "Worktree + install",
  start: "Start",
};

/** The most log lines a progress record keeps, and the longest one. */
export const CLOUD_PLACEMENT_LINES_MAX = 40;
export const CLOUD_PLACEMENT_LINE_CHARS = 240;

export interface CloudPlacementProgress {
  /** The park this belongs to (cloud_placement_token); a record from an older park is ignored. */
  token: string;
  /** The registry id of the host being prepared (an EC2 instance id). */
  host_id: string;
  /** Its codecast device, once known: the name and load the strip shows. */
  host_device_id?: string;
  /** The host the park asked for, when the placement went elsewhere, and why. */
  moved_from?: { host_id: string; host_device_id?: string; why: string };
  /** Each step reached, with when it began; the last is the current one. */
  steps: Array<{ step: CloudPlacementStep; at: number }>;
  started_at: number;
  /** The child's own progress lines, newest last. */
  lines: string[];
  /** Set by reportPlacementFailure: the last step is the one that failed. */
  failed_at?: number;
  /** The host asked for was full and the session was not to go elsewhere: why, and which hosts have room. */
  no_room?: CloudNoRoom;
  /** Kept after placement only when the session went to another host than the one asked for. */
  placed_at?: number;
  at: number;
}

export interface CloudNoRoom {
  /** What is short there: "2.0 GB of memory free". */
  why: string;
  /** What the repository declares it needs: "6 GB". */
  need?: string;
  /** The host was only a default, and the start brings uncommitted changes, which never go to a machine nobody chose. */
  changes?: boolean;
  /** Awake hosts that can take the session now, the roomiest first. */
  rooms: Array<{ host_id: string; host_device_id?: string; free_gb?: number }>;
}

type PlacedRow = { cloud_placement?: "pending" | null; cloud_placement_progress?: CloudPlacementProgress | null; owner_device_id?: string | null };

/** The machines a refused placement offers instead: only those a person's press can name. */
export function machinesWithRoom(p: CloudPlacementProgress | null | undefined): Array<CloudNoRoom["rooms"][number] & { host_device_id: string }> {
  return p?.failed_at ? (p.no_room?.rooms ?? []).filter((r): r is typeof r & { host_device_id: string } => !!r.host_device_id) : [];
}

/** Whether the session still runs on a host other than the one asked for. Moved again since, where it was once placed says nothing. */
export function runsOnOtherHost(row: PlacedRow | null | undefined): boolean {
  const p = row?.cloud_placement_progress;
  return row?.cloud_placement !== "pending" && !!p?.placed_at && !!p.moved_from && p.host_device_id === row?.owner_device_id;
}

/** A refused placement in words. `nameOf` turns a host into the name a person knows. Clients look for "no room for another session". */
export function noRoomText(asked: string, noRoom: CloudNoRoom, nameOf: (host: { host_id: string; host_device_id?: string }) => string): string {
  const need = noRoom.need ? `, and this repository needs ${noRoom.need}` : "";
  const stayed = noRoom.changes ? " The start brings uncommitted changes, so it was not moved to another machine." : "";
  const rooms = noRoom.rooms.map(nameOf);
  return `${asked} has no room for another session: ${noRoom.why}${need}.${stayed} ${rooms.length ? `Room now: ${rooms.join(", ")}.` : "No other cloud machine that is awake has room now."}`;
}
