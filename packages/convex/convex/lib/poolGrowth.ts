// A pool of machines that grows by itself. The server asks as it places a change and finds every machine full, so no
// laptop has to be starting a session for it to happen (the laptop's own placement asks in cli cloud/hostHeadroom.ts).
// First a sleeping machine of the pool is woken; then, up to the cap its person set (devices.cloud_autoscale), one is
// added like the template by the computer that manages it (cli `cast hosts grow`). Added machines sleep when idle.
import { normalizeGitOrigin, samePool } from "@codecast/shared/contracts";
import { isDeviceOnline } from "../ccAccountsShared";
import { wakeOfflineDevice } from "../cloudWake";

type Ctx = { db: any; scheduler?: any };

/** How long one machine takes to be added and ready, at most. Nothing else is asked for meanwhile. */
export const GROW_MS = 45 * 60_000;
/** After a try that failed, the next one waits this long: the cause (a payment, a missing permission) rarely passes in minutes. */
export const GROW_RETRY_MS = 30 * 60_000;
/** A machine asked to wake gets this long before another is added beside it. */
const WAKE_MS = 5 * 60_000;

export type Growth = { do: "wake"; device_id: string } | { do: "add"; template: any; manager: string; finish_only?: true } | { do: "nothing"; why: string };

const holds = (d: any, origin: string) => [...(d.line_slots ?? []), ...(d.git_plane ?? [])].some((c: any) => c.origin && normalizeGitOrigin(c.origin) === origin);

/** What a person's machines should do for more room for a repository. Pure. `asleep`: the machines that could carry the
 *  change once woken, as placement judged them (anyMachine.placeAnywhere), so a change never waits for one nothing wakes.
 *  A machine is added only to a pool of the team whose change waits: another team's has its own cap, set for its own work. */
export function planGrowth(devices: any[], o: { team?: string; repository: string; asleep?: readonly string[] }, now: number): Growth {
  const asleep = devices.filter((d) => o.asleep?.includes(d.device_id));
  const waking = asleep.find((d) => (d.wake_requested_at ?? 0) > d.last_seen && now - d.wake_requested_at < WAKE_MS);
  if (waking) return { do: "nothing", why: "a machine is waking" };
  const sleeper = asleep.find((d) => !((d.wake_requested_at ?? 0) > d.last_seen));
  if (sleeper) return { do: "wake", device_id: sleeper.device_id };
  const ours = o.team ? devices.filter((d) => d.routing_pool?.team === o.team && holds(d, o.repository)) : [];
  // The newest word on a pool is the one that counts when two of its machines carry a policy.
  const template = ours.filter((d) => d.cloud_autoscale?.enabled && d.cloud_host).sort((a, b) => b.cloud_autoscale.at - a.cloud_autoscale.at)[0];
  // Nothing else can help, so a wake that did not bring its machine back is asked for again.
  if (!template && asleep[0]) return { do: "wake", device_id: asleep[0].device_id };
  if (!template) return { do: "nothing", why: "no pool that holds this repository may add machines" };
  const last = template.pool_growth;
  if (last?.status === "running" && now - last.at < GROW_MS) return { do: "nothing", why: "a machine is being added" };
  if (last?.status === "failed" && now - last.at < GROW_RETRY_MS) return { do: "nothing", why: "the last try to add one failed" };
  // One in no pool yet counts here, so an addition whose filing failed never frees the cap (hostHeadroom.chooseCloudHost).
  const added = devices.filter((d) => d.cloud_host?.autoscaled && d.cloud_host.state !== "missing" && (!d.routing_pool || samePool(d.routing_pool, template.routing_pool))).length;
  // At the cap, only a machine the last try left half ready may still be finished.
  const full = added >= template.cloud_autoscale.max_extra;
  if (full && last?.status !== "failed") return { do: "nothing", why: `it already added ${added} of ${template.cloud_autoscale.max_extra}` };
  const managers = devices.filter((d) => !d.is_remote && isDeviceOnline(d, now)).sort((a, b) => b.last_seen - a.last_seen);
  const manager = managers.find((d) => d.device_id === template.cloud_host.managed_by);
  return manager ? { do: "add", template, manager: manager.device_id, ...(full ? { finish_only: true as const } : {}) } : { do: "nothing", why: "the computer that manages its machines is offline" };
}

/** Gives a change that waits more room, or leaves it when that is under way or not allowed. */
export async function growPool(ctx: Ctx, userId: any, o: { team?: unknown; origin: string; asleep?: readonly string[] }, now: number): Promise<Growth> {
  const repository = normalizeGitOrigin(o.origin);
  if (!repository) return { do: "nothing", why: "no repository" };
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const plan = planGrowth(devices, { team: o.team ? String(o.team) : undefined, repository, asleep: o.asleep }, now);
  if (plan.do === "wake") await wakeOfflineDevice(ctx, userId, plan.device_id);
  if (plan.do === "add") {
    const { template } = plan;
    await ctx.db.insert("daemon_commands", {
      user_id: userId, command: "cloud_host_action", created_at: now, target_device_id: plan.manager,
      args: JSON.stringify({ host_device_id: template.device_id, action: "grow", pool: template.routing_pool, repository, ...(plan.finish_only ? { finish_only: true } : {}) }),
    });
    await ctx.db.patch(template._id, { pool_growth: { status: "running", at: now } });
  }
  return plan;
}

/** A try to add a machine ended, as the managing computer reports it with the template's row (cloud.reportCloudHost). */
export function growthAfter(growth: { status: string; at: number } | undefined, action: { action: string; status: string; at: number; detail?: string } | undefined) {
  if (growth?.status !== "running" || action?.action !== "grow" || action.status === "running" || action.at < growth.at) return null;
  return { status: action.status === "ok" ? "ok" as const : "failed" as const, at: action.at, ...(action.status !== "ok" && action.detail ? { detail: action.detail.slice(0, 300) } : {}) };
}
