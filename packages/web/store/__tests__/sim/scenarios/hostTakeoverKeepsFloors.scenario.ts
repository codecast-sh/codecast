// hostTakeoverKeepsFloors (ct-112518): a follower window that takes over as
// sync host already holds every row the old host floored, replicated to it,
// so its takeover must not cut those bootstrap floors again. Recutting them is
// what froze the surviving tab for seconds at a time: every feed's full
// snapshot (tasks:webList and the rest) fetched and applied at once on the
// main thread right after the Web Lock changed hands.
//
// ada's device has a host and two followers. The host floors her tasks, the
// followers replicate them, the host closes and the first follower is promoted
// through the replication runtimes' own path (device.closeHost). The promoted
// window then mounts the host feeders as HostFeeders does, the tasks floor
// included, and must send no tasks:webList query: the rows are already in
// its store and the sync log carries everything after.
//
// Keeping the floor must lose nothing: the server renames a task and a
// session before the host closes, as it closes, and after, and the promoted
// window and the follower that stays one must both end on the server's latest
// rows (the settle invariants, INV-followers among them, run at each settle).

import { api } from "@codecast/convex/convex/_generated/api";
import { getFunctionName } from "convex/server";
import { scenario } from "../dsl";
import type { SimWindow } from "../window";

const TASKS_ARGS = { workspace: "personal", include_derived: true };
const selectTasks = (r: any) => r?.items ?? r;

scenario({ name: "hostTakeoverKeepsFloors" }, async (w) => {
  w.user("ada", []);
  const s = w.session("ada", "s");
  const t1 = w.task("t1", { owner: "ada", session: s });
  w.task("t2", { owner: "ada" });
  const dev = await w.device("ada", { followers: 2 });
  await dev.host.bootstrap("tasks", api.tasks.webList, TASKS_ARGS, { select: selectTasks });
  await w.settle();

  // The server renames a task and a session; every window named must end on
  // the server's own titles once the world settles.
  const shortId = (await w.row(t1)).short_id;
  const rename = async (when: string) => {
    await w.clientAs("ada").mutation("tasks:webUpdate", { short_id: shortId, title: `t1 ${when}` });
    await w.clientAs("ada").mutation("conversations:updateTitle", { conversation_id: w.idOf(s), title: `s ${when}` });
  };
  const holdLatest = async (wins: SimWindow[], when: string) => {
    await w.settle();
    const latest = { task: (await w.row(t1)).title, session: (await w.row(s)).title };
    for (const win of wins) {
      const state = win.store.getState() as any;
      const held = { task: state.tasks?.[w.idOf(t1)]?.title, session: state.sessions?.[w.idOf(s)]?.title };
      if (held.task === `t1 ${when}` && held.session === `s ${when}` && latest.task === held.task && latest.session === held.session) continue;
      w.fail({
        ...w.reportBase(when),
        invariant: { id: "expect.nothingLostOnTakeover", meaning: "every open window holds the server's latest task and session across a takeover that kept its floors" },
        message: `window ${win.name} holds ${JSON.stringify(held)}, the server ${JSON.stringify(latest)}`,
      });
    }
  };

  // While the old host still syncs.
  await rename("before the takeover");
  await holdLatest(dev.windows, "before the takeover");
  const [follower, stays] = dev.followers;

  // Count the full list loads the promoted window sends from here on.
  const webList = getFunctionName(api.tasks.webList);
  const floorCalls: string[] = [];
  const query = follower.client.query;
  (follower.client as any).query = (ref: any, args: any) => {
    const name = typeof ref === "string" ? ref : getFunctionName(ref);
    if (name === webList) floorCalls.push(JSON.stringify(args));
    return query(ref, args);
  };

  // A write the old host never sees: it commits as the host closes, between
  // the last cursor the old host replicated and the new host's first log read.
  await rename("as the host closes");
  const promoted = await dev.closeHost();
  if (promoted !== follower) throw new Error("sim: closeHost did not promote the follower");
  // HostFeeders mounts on the new host: the tasks floor's hook runs again.
  await promoted.bootstrap("tasks", api.tasks.webList, TASKS_ARGS, { select: selectTasks });
  await holdLatest([promoted, stays], "as the host closes");

  if (floorCalls.length) {
    w.fail({
      ...w.reportBase("after takeover"),
      invariant: { id: "expect.noRefloorOnTakeover", meaning: "a follower promoted to host does not reload the floors the old host already cut; it holds their rows" },
      message: `the promoted window ${promoted.name} re-cut the tasks floor: ${floorCalls.length} tasks:webList quer${floorCalls.length === 1 ? "y" : "ies"} (${floorCalls.join(", ")}) for rows it already held`,
    });
  }

  // And once the promoted window syncs alone.
  await rename("after the takeover");
  await holdLatest([promoted, stays], "after the takeover");
  await w.expect(promoted).shows(s);
  await w.expect(stays).shows(s);
});
