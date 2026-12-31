// A start the work queue sends to a cloud host: whether its machine was named or only a default.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { GB, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);

describe("a queued row that lands on a cloud host", () => {
  test("a machine the queue chose is only a default; the row's own pin, or a machine picked while it waits, is named", async () => {
    const parked = async (extra: Record<string, unknown>, pick?: string) => {
      const w = await world({ machines: [{ id: "mac", free: 2 * GB }, { id: "host", free: 2 * GB }] });
      const a = await w.conv("a");
      await w.start(a, { targetDeviceId: "mac", callerUserId: w.user, ...extra });
      await w.t.run(async (ctx) => {
        const host = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "host")!;
        await ctx.db.patch(host._id, { platform: "linux", is_remote: true, local_project_roots: ["/home/ubuntu/work/app"], cloud_host: { managed_by: "mac", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: w.now } } as any);
        const { startQueued, startQueuedOn } = await import("./lib/startQueue");
        if (pick) await startQueuedOn(ctx as any, a, pick);
        else await startQueued(ctx as any, (await ctx.db.get(a)) as any, "host", [], w.now);
      });
      return await w.row(a);
    };
    const queueChose = await parked({ targetIsDefault: true });
    expect(queueChose).toMatchObject({ owner_device_id: "host", cloud_placement: "pending", cloud_machine_default: true });
    expect((await parked({})).cloud_machine_default).toBeUndefined();
    const picked = await parked({ targetIsDefault: true }, "host");
    expect(picked).toMatchObject({ owner_device_id: "host", cloud_placement: "pending" });
    expect(picked.cloud_machine_default).toBeUndefined();
  });
});
