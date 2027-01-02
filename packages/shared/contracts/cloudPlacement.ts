/**
 * Cloud placement: ONE predicate deciding whether a launch aimed at the cloud
 * host needs a laptop to prepare the host first, shared by the web composer
 * (createSessionFromStub / handleSwitch) and the Convex chokepoint
 * (enqueueStartSession). Two copies of this rule disagreed once — the web
 * asked "does the target see the path?" while the server asked "is the path
 * under a host root?" — and the web's answer failed with "not on this
 * machine". Pure data in, verdict out; no runtime imports.
 */

/**
 * The most files a "leave these out and start" answer may name. The list rides
 * a Convex argument (arrays cap at 8192) and a button the human reads; a
 * context that needs more left out than this is a project the mirror walks
 * wrongly, reported as plain error text, never as an offer.
 */
export const CLOUD_LEAVE_OUT_MAX = 200;

/**
 * How long one `cast cloud start` may run: a cold EC2 boot, a clone, an
 * install and the home mirror, on a laptop that may be heavily loaded, and
 * when autoscale adds a host, its launch and provisioning (10 to 20 min). The
 * daemon kills its child past this, the server keeps a claimed cloud_spawn
 * live this long, and a placement waits this long for another push to the
 * same host to release the mirror lock.
 */
export const CLOUD_START_RUN_MS = 45 * 60 * 1000;

export function deviceWakesOnUse(d: { is_remote?: boolean; platform?: string }): boolean {
  return d.is_remote === true && /^(linux|darwin|macos)$/i.test(d.platform ?? "");
}

/**
 * A cloud host some laptop manages: a remote that laptop reports on
 * (cloud_host), so it can prepare it, wake it and place sessions there. The
 * one test for "this launch parks for placement": the composer and the
 * server's start chokepoint both ask it. Every other remote machine (a team
 * machine member's daemon, a peer server) gets a plain start.
 */
export function cloudHostManaged(d: { is_remote?: boolean; platform?: string; cloud_host?: unknown }): boolean {
  return deviceWakesOnUse(d) && !!d.cloud_host;
}

/**
 * How far a host's last report may trail the newest report from the same
 * laptop before the laptop is taken to have dropped it. The laptop reports
 * every host in its registry each pass (every 15 minutes, cloud/hostReports).
 */
export const CLOUD_HOST_REPORT_GAP_MS = 60 * 60 * 1000;

type RetiredProbe = {
  is_remote?: boolean;
  platform?: string;
  online?: boolean;
  cloud_host?: { managed_by: string; state: string; at: number } | null;
};

/**
 * A cloud host that is gone, not asleep: offline, and its managing laptop
 * either reports the instance missing or has reported on its other hosts
 * well after it last mentioned this one (the instance was terminated or
 * replaced and left the registry). A row with no report at all counts as
 * gone once some laptop reports on another host. Its device row outlives the
 * instance, and without this rule it reads exactly like a sleeping host that
 * "boots when the session starts", so a launch parks on it and waits forever.
 */
export function cloudHostRetired(d: RetiredProbe, roster: RetiredProbe[]): boolean {
  if (!deviceWakesOnUse(d) || d.online) return false;
  const own = d.cloud_host;
  if (own?.state === "missing") return true;
  let newest = 0;
  for (const o of roster) {
    if (o === d || !o.cloud_host || !deviceWakesOnUse(o)) continue;
    if (own && o.cloud_host.managed_by !== own.managed_by) continue;
    newest = Math.max(newest, o.cloud_host.at);
  }
  return newest - (own?.at ?? 0) > CLOUD_HOST_REPORT_GAP_MS;
}

/**
 * A cloud host that queued work can boot: a laptop reports it (cloud_host),
 * and its instance still exists. Any other remote that sleeps stays asleep.
 */
export function cloudHostBootable(d: RetiredProbe, roster: RetiredProbe[]): boolean {
  return deviceWakesOnUse(d) && !!d.cloud_host && !cloudHostRetired(d, roster);
}

/**
 * Quiet this long, a machine that nothing can wake has gone, as opposed to
 * slept: the clutter in a real roster is short lived VMs and containers that
 * each mint a device id and die within hours, while a laptop closed overnight
 * is back inside the window.
 */
export const STALE_MACHINE_MS = 24 * 60 * 60 * 1000;

/**
 * Gone quiet: no report for a day from a machine that does not boot itself on
 * use. A cloud host's long silence means "unused", never "gone"; whether one
 * is gone is cloudHostRetired's call.
 */
export function machineGoneQuiet(d: { is_remote?: boolean; platform?: string; online?: boolean; last_seen: number }, now: number): boolean {
  return d.online !== true && !deviceWakesOnUse(d) && now - d.last_seen >= STALE_MACHINE_MS;
}

/**
 * Out of service: gone quiet, or a cloud host that no longer exists. Nothing
 * routes work to such a machine on its own and the machine pickers leave it
 * out; it stays reachable by an explicit pick, and Settings → Devices removes
 * it.
 */
export function machineOutOfService<T extends RetiredProbe & { last_seen: number }>(d: T, roster: T[], now: number): boolean {
  return machineGoneQuiet(d, now) || cloudHostRetired(d, roster);
}

/**
 * The machines a machine list or a bulk move shows: every one still
 * in service, plus the ones named in `keep` (the machine a session runs on,
 * has picked or is moving to), so their rows still say where it is. A dead VM,
 * a laptop's old install that has not reported in a day, or a cloud host whose
 * instance is gone stays out; Settings → Devices shows it as inactive and
 * removes it. Everyday pickers show fewer: everydayMachines.
 */
export function listedMachines<T extends RetiredProbe & { device_id: string; last_seen: number }>(
  machines: readonly T[],
  keep?: MachinesToKeep,
  now = Date.now(),
): T[] {
  const kept = keptIds(keep);
  return machines.filter((d) => kept.has(d.device_id) || !machineOutOfService(d, machines as T[], now));
}

/**
 * The machines offered when a person chooses where a session runs: the listed
 * ones without dedicated workers and held machines (isInfrastructureMachine), plus the
 * ones named in `keep`. Pass the machine the session resolves to, whether or
 * not it was picked by hand, so the person always sees where it runs.
 */
export function everydayMachines<T extends RetiredProbe & InfrastructureProbe & MachineRow & { last_seen: number }>(
  machines: readonly T[],
  keep?: MachinesToKeep,
  now = Date.now(),
): T[] {
  const kept = keptIds(keep);
  return listedMachines(machines, keep, now).filter((d) => kept.has(d.device_id) || !(isInfrastructureMachine(d) || isInfrastructureMachine(machineHoldRow(d, machines))));
}

type MachinesToKeep = string | null | ReadonlyArray<string | null | undefined>;

function keptIds(keep: MachinesToKeep | undefined): Set<string> {
  return new Set(typeof keep === "string" ? [keep] : (keep ?? []).filter((id): id is string => !!id));
}

type InfrastructureProbe = { infrastructure?: boolean; is_remote?: boolean; line_host?: boolean; reserved_for?: string | null };

/** Dedicated workers and held machines stay in administration, outside everyday machine choices: CI machines, line hosts,
 * and remote machines kept for their records or switched off, where no session may move (convex lib/machineChange.ts).
 * A CI machine is one reserved as "ci: ...", or a remote one whose reservation names CI as its job ("Union CI (own runner)").
 * The second kind may still carry logins, so isCiReservation does not count it.
 * A machine reserved for any other job stays a choice: naming it is how it takes work (isReservedDevice).
 * This hides a choice and refuses nothing: the server refuses new work on a machine kept for its records (convex lib/recordsMachine.ts).
 * A machine's own name never decides. Existing sessions can always keep their host.
 */
export function isInfrastructureMachine(d: InfrastructureProbe): boolean {
  if (d.infrastructure === true || isCiReservation(d)) return true;
  if (d.is_remote !== true) return false;
  return d.line_host === true || isRecordsReservation(d) || isOffReservation(d) || /\bci\b/i.test(d.reserved_for?.split(/[(;,:]/)[0] ?? "");
}

/** True if `p` is at or below a known project root (`root` or a child of it). */
export function pathUnderRoot(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith("/") ? root : root + "/");
}

/**
 * False only when the path lives in a directory namespace the device's platform
 * provably does not have — `/Users/...` on Linux, `/home/...` on a Mac. Anything
 * shared (`/opt`, `/tmp`, `/srv`, unknown platforms, relative paths) stays true:
 * this exists to stop an obviously-impossible route, not to guess at checkouts.
 */
export function platformCanOpenPath(platform: string | undefined, p: string): boolean {
  if (!platform) return true;
  if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(p) || !p.startsWith("/");
  if (!p.startsWith("/")) return true;
  if (platform === "darwin") return !p.startsWith("/home/") && !p.startsWith("/root/");
  if (platform === "linux") return !p.startsWith("/Users/");
  return true;
}

/** The home a path lives in (`/Users/<name>` or `/home/<name>`), or null. */
export function pathHome(p: string): string | null {
  const parts = p.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] !== "Users" && parts[0] !== "home") return null;
  return `/${parts[0]}/${parts[1]}`;
}

/**
 * Is this machine kept for one job (devices.reserved_for)? Every automatic
 * placement skips a reserved machine; it takes work only when named (a
 * --device pick, a move, a line slot) or when the work already runs there.
 */
export function isReservedDevice(d: { reserved_for?: string | null }): boolean {
  return !!d.reserved_for?.trim();
}

/**
 * Is this machine kept for CI (a reservation whose purpose starts "ci:", as a CI pool host's does)? A CI machine
 * holds no one's credentials: no laptop pushes it the Claude login or provider keys, and the account pool seals
 * nothing to it, so its daemon draws no account. Its runs get per-job secrets instead. It is also the opt-out for
 * a personal machine that should carry none of these.
 */
export function isCiReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^ci:/i.test(d?.reserved_for?.trim() ?? "");
}

/**
 * Is this machine kept for its records (a reservation whose purpose starts "records", set while what a machine holds
 * is being kept)? A laptop's automatic copies only renew the sign-ins it already has (machineCopies).
 */
export function isRecordsReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^records/i.test(d?.reserved_for?.trim() ?? "");
}

/**
 * A machine a person switched off: its reservation is "off", alone or with why or until when after it ("off: disk full",
 * "off (disk full)", "off until Friday"). A purpose that only begins with those letters ("office", "offline tests",
 * "off-peak builds") is a job like any other. Nothing wakes the machine by itself while that stands; its wake stamp,
 * messages and sessions stay for when it is lifted.
 */
export function isOffReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^off(\s*[:(]|\s+until\b|$)/i.test(d?.reserved_for?.trim() ?? "");
}

/**
 * A machine set aside only because it was overloaded ("load too high, new runs elsewhere until it is under 40", "busy")
 * or because an account there ran out ("its Claude account is used up, new runs elsewhere").
 * Work goes elsewhere while anywhere else can take it. A change's start still takes the machine when nowhere else can:
 * a busy machine is slow, one account used up leaves the other agent's, and a refused start stands still. On 2027-01-01
 * no change could start for hours while the one open machine had its Codex week unused.
 */
export function isBusyReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return isLoadReservation(d) || /^(its |the )?(claude|codex) (account|login|usage) is (used up|spent)\b/i.test(d?.reserved_for?.trim() ?? "");
}

/** The busy notes that speak of the machine's load, which its own readings answer. */
export function isLoadReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^(load|busy|overloaded)\b(?!\s+test)/i.test(d?.reserved_for?.trim() ?? "");
}

/**
 * A machine set aside only for the state it is in: overloaded or out of usage (isBusyReservation), or short of disk or
 * memory ("short of memory, new runs elsewhere", "low disk: ..."). Such a note is true when it is written and nobody
 * takes it off, so a machine that reports its own readings is judged by those. On 2027-01-02 every codecast change ran
 * on one machine while three others that could have taken them stood behind notes like these.
 */
export function isConditionReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return isBusyReservation(d) || /^((short|out) of|low( on)?) (disk|memory)\b(?! tests?\b)/i.test(d?.reserved_for?.trim() ?? "");
}

/** What holds this machine, to follow its name in a sentence, or null: kept for its records, or switched off, with the
 *  reservation as the person wrote it when that says more than "off". */
export function machineHoldText(d: { reserved_for?: string | null } | null | undefined): string | null {
  if (isRecordsReservation(d)) return "is kept for its records";
  if (!isOffReservation(d)) return null;
  const label = d!.reserved_for!.replace(/\s+/g, " ").trim();
  return `is switched off on purpose${/^off$/i.test(label) ? "" : ` (reserved as "${label}")`}`;
}

type MachineRow = { device_id: string; reserved_for?: string | null; cloud_host?: { instance_id?: string } | null };

/**
 * The row that says whether this machine is held (kept for its records, or switched off). A cloud machine set up again
 * gets a new device id and can leave its old row behind, so one instance can have several rows, and a hold on any of
 * them holds the machine. When its rows differ, `first` says which hold counts: switched off, which no move may undo,
 * unless the caller asks whether the machine takes new work, which one kept for its records never does. The row itself
 * when none of its machine is held.
 */
export function machineHoldRow<T extends MachineRow>(d: T, devices: ReadonlyArray<T>, first: "off" | "records" = "off"): T {
  const instance = d.cloud_host?.instance_id;
  if (!instance) return d;
  const rows = [d, ...devices.filter((r) => r !== d && r.cloud_host?.instance_id === instance)];
  const [hold, other] = first === "off" ? [isOffReservation, isRecordsReservation] : [isRecordsReservation, isOffReservation];
  return rows.find(hold) ?? rows.find(other) ?? d;
}

/** Whether automatic placement skips this machine: reserved itself, or held under another of its ids. */
export function isReservedMachine<T extends MachineRow>(d: T, devices: ReadonlyArray<T>): boolean {
  return isReservedDevice(machineHoldRow(d, devices));
}

/** The cleaned purpose a person typed for a reservation, or null to clear it. */
export function cleanReservationPurpose(raw: string | null | undefined): string | null {
  const purpose = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  return purpose || null;
}

/**
 * Does this machine have the files behind one of these paths: a project root
 * covering it, or the same home as one of its projects (a worktree under
 * ~/.intern-data while the machine reports ~/src/<repo>)? A machine that runs
 * the same platform under another home has none of them.
 */
export function deviceServesPath(d: { local_project_roots?: string[] }, paths: string[]): boolean {
  const roots = d.local_project_roots ?? [];
  if (paths.some((p) => roots.some((r) => pathUnderRoot(p, r)))) return true;
  const homes = new Set(roots.map(pathHome).filter((h): h is string => !!h));
  return paths.some((p) => {
    const home = pathHome(p);
    return !!home && homes.has(home);
  });
}

/**
 * Can we tell that this machine does NOT have the folder? Only for a path in
 * somebody's home, on a machine whose projects are all in other homes. A
 * machine that reported no projects, or a path outside any home, says nothing.
 */
export function deviceLacksPath(d: { local_project_roots?: string[] }, paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => !!pathHome(p)) && (d.local_project_roots ?? []).some((r) => !!pathHome(r)) && !deviceServesPath(d, paths);
}

/**
 * Did `cast cloud start` fail because it ran on the wrong laptop: one without
 * the folder, or one that does not manage the host (the CLI's cloud/cli.ts
 * prints both)? Another machine may take such a start.
 */
export function cloudStartWrongLaptop(error: string): boolean {
  return /the conversation's project\b.* is not on this machine|is not a cloud host registered on this machine/.test(error);
}

export type PlacementDevice = { platform?: string; local_project_roots?: string[] };

export type CloudPlacement = "park" | "native" | "ambiguous";

/**
 * Does a launch aimed at `target` (a wake-on-use host) need preparation?
 *
 *   native    — the host already holds the folder (some target root covers a
 *               path), or no local machine could open it at all (a `/home`
 *               path on a Mac-only account): a plain start on the host. An
 *               account with NO local device gets no such shortcut: only a
 *               host-root path is native there, anything else parks.
 *   park      — the host cannot open the path (a `/Users` folder on Linux),
 *               or a local machine's roots cover it: the folder lives on a
 *               laptop, so the laptop prepares the host and places the row.
 *   ambiguous — nobody claims the path (`/opt/x` with a Linux laptop around).
 *               The web maps this to park (the user picked the host from a
 *               laptop folder list and sends an explicit cloud_device_id); the
 *               server chokepoint leaves the launch untouched.
 *
 * Empty `paths` is ambiguous: a pathless eager row carries no evidence.
 */
export function cloudPlacementFor(opts: {
  target: PlacementDevice;
  locals: PlacementDevice[];
  paths: Array<string | null | undefined>;
}): CloudPlacement {
  const paths = opts.paths.filter((p): p is string => !!p);
  if (paths.length === 0) return "ambiguous";
  const targetRoots = opts.target.local_project_roots ?? [];
  if (paths.some((p) => targetRoots.some((r) => pathUnderRoot(p, r)))) return "native";
  // Only with a laptop to compare against: with NO local device the rule
  // would be vacuously true and a stale `/Users` recent would start as a
  // plain session on the host (remapped into its main checkout). Falling
  // through parks it instead, and the server then says plainly that no
  // laptop can prepare the host.
  if (opts.locals.length > 0
    && paths.every((p) => opts.locals.every((d) => !platformCanOpenPath(d.platform, p)))) return "native";
  if (paths.some((p) => !platformCanOpenPath(opts.target.platform, p))) return "park";
  if (paths.some((p) => opts.locals.some((d) => (d.local_project_roots ?? []).some((r) => pathUnderRoot(p, r))))) {
    return "park";
  }
  return "ambiguous";
}
