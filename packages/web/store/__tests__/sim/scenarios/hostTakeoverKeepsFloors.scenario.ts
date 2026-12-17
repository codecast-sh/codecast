// hostTakeoverKeepsFloors (ct-112518): a follower window that takes over as
// sync host already holds every row the old host floored, replicated to it,
// so its takeover must not cut those bootstrap floors again. Recutting them is
// what froze the surviving tab for seconds at a time: every feed's full
// snapshot (tasks:webList and the rest) fetched and applied at once on the
// main thread right after the Web Lock changed hands.
//
// ada's device has a host and one follower. The host floors her tasks, the
// follower replicates them, the host closes and the follower is promoted
// through the replication runtimes' own path (device.closeHost). The promoted
// window then mounts the host feeders as HostFeeders does, the tasks floor
// included, and must send no tasks:webList query: the rows are already in
// its store and the sync log carries everything after.

import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { scenario } from "../dsl";

const TASKS_ARGS = { workspace: "personal", include_derived: true };
const selectTasks = (r: any) => r?.items ?? r;

scenario({ name: "hostTakeoverKeepsFloors" }, async (w) => {
  w.user("ada", []);
  const s = w.session("ada", "s");
  const t1 = w.task("t1", { owner: "ada", session: s });
  w.task("t2", { owner: "ada" });
  const dev = await w.device("ada", { followers: 1 });
  await dev.host.bootstrap("tasks", api.tasks.webList, TASKS_ARGS, { select: selectTasks });
  await w.settle();

  const follower = dev.followers[0];
  const replicated = Object.keys((follower.store.getState() as any).tasks ?? {});
  if (!replicated.includes(w.idOf(t1))) {
    w.fail({ ...w.reportBase("follower replicated"), invariant: { id: "expect.replicated", meaning: "the follower holds the host's floored tasks before the takeover" }, message: `follower ${follower.name} holds ${replicated.length} tasks, not ${t1}` });
  }

  // Count the full list loads the promoted window sends from here on.
  const webList = getFunctionName(api.tasks.webList);
  const floorCalls: string[] = [];
  const query = follower.client.query;
  (follower.client as any).query = (ref: any, args: any) => {
    const name = typeof ref === "string" ? ref : getFunctionName(ref);
    if (name === webList) floorCalls.push(JSON.stringify(args));
    return query(ref, args);
  };

  const promoted = await dev.closeHost();
  if (promoted !== follower) throw new Error("sim: closeHost did not promote the follower");
  // HostFeeders mounts on the new host: the tasks floor's hook runs again.
  await promoted.bootstrap("tasks", api.tasks.webList, TASKS_ARGS, { select: selectTasks });
  await w.settle();

  if (floorCalls.length) {
    w.fail({
      ...w.reportBase("after takeover"),
      invariant: { id: "expect.noRefloorOnTakeover", meaning: "a follower promoted to host does not reload the floors the old host already cut; it holds their rows" },
      message: `the promoted window ${promoted.name} re-cut the tasks floor: ${floorCalls.length} tasks:webList quer${floorCalls.length === 1 ? "y" : "ies"} (${floorCalls.join(", ")}) for rows it already held`,
    });
  }
  await w.expect(promoted).shows(s);
});
