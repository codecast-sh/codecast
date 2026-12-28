// Which machine a change run placed by name or by `--device auto` goes to, and the runs that wait because every machine
// they may use is full (ct-120181). The room rule is shared runRoom; the machine's checkout is runDevicePlace's.
//
// What a machine takes is its owner's word, kept on its row and never in code: `run_repos` opens it to `auto` for those
// repositories and closes it to every other; without it, it takes runs by name only. A machine kept for its records, for
// CI or labelled "off", and one closed for runs (line_hold), takes none, however it is asked for.
import { isCiReservation, normalizeGitOrigin, runRoom, runUnseen, type ResourcePoint, type RunRoom } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";
import { recordsRefusal } from "./recordsMachine";
import { placeName, placeRunOnDevice, type DevicePlace } from "./runDevicePlace";

type Ctx = { db: any };
type Device = Doc<"devices">;

/** What `--device auto` sends in a machine's place. */
export const AUTO_DEVICE = "auto";

const GB = 1024 ** 3;

/** A hold on a machine's runs that is still on: one with an end is over at that time, whether or not the row was cleared yet. */
export const runHoldOn = (device: { line_hold?: { why: string; at: number; until?: number } | null }, now: number) =>
  device.line_hold && !(device.line_hold.until !== undefined && device.line_hold.until <= now) ? device.line_hold : null;

/** Why a machine takes no run at all, even one that insists; null when it may. */
export const closedToRuns = (device: Device, now: number): string | null => recordsRefusal(device) ?? closedByOwner(device, now);

/** The same but for its records: a CI or "off" label, or a hold. */
export function closedByOwner(device: Device, now: number): string | null {
  const label = device.reserved_for?.trim() ?? "";
  if (isCiReservation(device) || /^off\s*(:|$)/i.test(label)) return `${placeName(device)} takes no runs (${label})`;
  const hold = runHoldOn(device, now);
  return hold ? `${placeName(device)} is closed for runs (${hold.why}${hold.until ? `, until ${new Date(hold.until).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""})` : null;
}

/** Why a machine opened for some repositories takes no run of `origin`; null when it may, or was opened for none. */
export function otherRepoRefusal(device: Device, origin: string | null): string | null {
  if (!device.run_repos?.length || (origin && device.run_repos.includes(origin))) return null;
  return `${placeName(device)} takes runs of ${device.run_repos.join(", ")} only, not of ${origin ?? "a folder with no git origin"}`;
}

/** The live runs on a machine whose load its report of `reportedAt` does not show yet: sent and not started, or just started. */
async function unseenRuns(ctx: Ctx, deviceId: string, reportedAt: number): Promise<number> {
  let n = 0;
  for (const status of ["pending", "running"] as const) {
    const runs: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs")
      .withIndex("by_runner_device_status", (q: any) => q.eq("runner_device", deviceId).eq("status", status)).collect();
    for (const r of runs) {
      const starts = r.node_statuses.map((s) => s.started_at).filter((at): at is number => at !== undefined);
      if (runUnseen(status === "pending" ? undefined : starts.length ? Math.min(...starts) : r.created_at, reportedAt)) n++;
    }
  }
  return n;
}

/** A machine's room for one more run, from its last reports and the runs sent there since. */
export async function roomOn(ctx: Ctx, device: Device, now: number): Promise<RunRoom> {
  const row: Doc<"machine_resources"> | null = await ctx.db.query("machine_resources")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", device.user_id).eq("device_id", device.device_id)).first();
  const points: ResourcePoint[] = row ? [...row.history.filter((p) => p.at < row.snapshot.sample.at), row.snapshot.sample] : [];
  const reportedAt = row?.snapshot.sample.at ?? 0;
  return runRoom({
    points,
    justSent: row ? await unseenRuns(ctx, device.device_id, reportedAt) : 0,
    ...(device.run_disk_floor_gb !== undefined ? { diskFloorBytes: device.run_disk_floor_gb * GB } : {}),
  }, now);
}

export type RunAsk = {
  /** A device id of the caller's, or AUTO_DEVICE. */
  target: string;
  asker?: string;
  project_path?: string;
  origin?: string;
  /** Start on the named machine, room or not. It never opens a closed one. */
  insist?: boolean;
  /** The run waits already: a machine whose numbers went missing since is no reason to start there. */
  waiting?: boolean;
  /** What else keeps a machine from this run (runPlacement.unfitFor): no sign-in for one of its agents. */
  unfit: (device: Device) => string | null;
};

type Placed = Extract<DevicePlace, { device: string }>;
/** `note`: what to tell the caller about the choice. `waits`: no machine has room; the run waits and starts by itself. */
export type RunChoice = (Placed & { note?: string }) | { refusal: string } | { waits: string };

/** The machine a run starts on now, that it waits for one, or why it starts nowhere. */
export async function chooseRunMachine(ctx: Ctx, userId: Id<"users">, ask: RunAsk, now: number): Promise<RunChoice> {
  const devices: Device[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const origin = ask.origin ? normalizeGitOrigin(ask.origin) : null;
  const placeOn = (target: string) => placeRunOnDevice({ devices, target, asker: ask.asker, project_path: ask.project_path, origin: ask.origin, now });
  const repo = origin ?? "this folder";

  let named: (Placed & { room: RunRoom }) | null = null;
  if (ask.target !== AUTO_DEVICE) {
    const row = devices.find((d) => d.device_id === ask.target);
    const closed = row ? (closedToRuns(row, now) ?? otherRepoRefusal(row, origin)) : null;
    if (closed) return { refusal: closed };
    const place = placeOn(ask.target);
    if ("refusal" in place) return place;
    const unfit = ask.unfit(row!);
    if (unfit) return { refusal: unfit };
    const room = await roomOn(ctx, row!, now);
    if (room.state === "room") return place;
    if (room.state === "unknown" && !ask.waiting) return { ...place, note: `${placeName(row!)} ${room.why}, so whether it has room is not known; the run goes there` };
    if (ask.insist) return { ...place, note: `${placeName(row!)} is full (${room.why}); the run starts there because you insisted` };
    named = { ...place, room };
  }

  // Every machine opened for the repository that can do this run, with its room.
  const opened = devices.filter((d) => d.run_repos?.length && origin && d.run_repos.includes(origin));
  const out: string[] = [];
  const able: Array<{ place: Placed; row: Device; room: RunRoom }> = [];
  for (const row of opened) {
    if (row.device_id === ask.target) continue;
    const place = placeOn(row.device_id);
    const why = closedToRuns(row, now) ?? ("refusal" in place ? place.refusal : null) ?? ask.unfit(row) ?? noRoundsOn(row) ?? cannotPush(row, origin!);
    if (why || "refusal" in place) { out.push(why ?? (place as { refusal: string }).refusal); continue; }
    able.push({ place, row, room: await roomOn(ctx, row, now) });
  }
  const free = able.flatMap((m) => (m.room.state === "room" ? [{ ...m, room: m.room }] : [])).sort((a, b) => b.room.spare - a.room.spare)[0];
  if (free) {
    const has = `${placeName(free.row)} has room (${free.room.numbers})`;
    return { ...free.place, note: named ? `${placeName(named.row)} is full (${fullWhy(named.room)}); ${has}, so the run goes there` : has };
  }

  // No other machine is opened for this repository, so there is nowhere to send it and nothing to wait for but this one: it starts as named.
  if (named && !opened.length) {
    return { ...named, note: `${placeName(named.row)} is full (${fullWhy(named.room)}), and no machine is opened for runs of ${repo}, so the run starts there` };
  }
  if (!named && !opened.length) return { refusal: `no machine is opened for runs of ${repo}, so auto has none to choose from: name one with --device, or open one (cast devices runs-of <device> ${repo.replace(/^github\.com\//, "")})` };
  const full = [...(named ? [{ row: named.row as Device, room: named.room }] : []), ...able].filter((m) => m.room.state === "full");
  const unknown = able.filter((m) => m.room.state === "unknown").map((m) => `${placeName(m.row)} ${m.room.state === "unknown" ? m.room.why : ""}`);
  // Auto takes only a machine known to have room. With none even known to be full, waiting could last for ever.
  if (!full.length && !(ask.waiting && (named || unknown.length))) return { refusal: `auto found no machine for this run: ${[...unknown, ...out].join("; ")}. Name one with --device` };
  return { waits: `every machine for this run is full: ${full.map((m) => `${placeName(m.row)} (${fullWhy(m.room)})`).join("; ")}. The run waits and starts by itself on the first one with room` };
}

const fullWhy = (room: RunRoom): string => (room.state === "room" ? room.numbers : room.why);

/** A machine set to run no check round (its change_checks cap at 0) takes no change run by itself. */
const noRoundsOn = (row: Device): string | null =>
  ((row.settings as { change_checks_per_machine?: number } | undefined)?.change_checks_per_machine === 0 ? `${placeName(row)} is set to take no change runs` : null);

/** Auto needs a machine that says it can push to the repository; one that has not said so yet is not used. */
function cannotPush(row: Device, origin: string): string | null {
  const said = (row.git_plane ?? []).filter((g) => g.origin && normalizeGitOrigin(g.origin) === origin).map((g) => g.push_ok);
  if (said.includes(true)) return null;
  return said.includes(false) ? `${placeName(row)} cannot push to ${origin}` : `${placeName(row)} has not said yet whether it can push to ${origin}`;
}
