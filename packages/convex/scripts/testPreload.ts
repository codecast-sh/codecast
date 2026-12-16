import { beforeEach, mock } from "bun:test";
import * as convexTestModule from "convex-test";

// A CI shard runs its test files one after another in one process, and
// convex-test runs a scheduled function on a real setTimeout. A job a file
// schedules and never runs (a session's idle summary, a settle classifier)
// fires minutes later inside some later file, into whatever model or fetch
// stub that file installed, and fails its counts. So each world remembers the
// file that made it, and when a new file starts, every job still pending in
// an earlier file's world is cancelled.
type World = ReturnType<typeof convexTestModule.convexTest>;
const realConvexTest = convexTestModule.convexTest;
let worlds: { file: string; t: World }[] = [];

async function cancelEarlierFilesJobs() {
  const earlier = worlds.filter((w) => w.file !== Bun.main);
  if (earlier.length === 0) return;
  worlds = worlds.filter((w) => w.file === Bun.main);
  await Promise.all(
    earlier.map(({ t }) =>
      t
        .run(async (ctx: any) => {
          for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
            if (job.state.kind === "pending") { await ctx.scheduler.cancel(job._id); console.error("FENCE cancelled", job.name, "now in", Bun.main.split("/").pop()); }
          }
        })
        .catch(() => {}),
    ),
  );
}

mock.module("convex-test", () => ({
  ...convexTestModule,
  convexTest: ((...args: Parameters<typeof realConvexTest>) => {
    void cancelEarlierFilesJobs();
    const t = realConvexTest(...args);
    worlds.push({ file: Bun.main, t });
    return t;
  }) as typeof realConvexTest,
}));

beforeEach(cancelEarlierFilesJobs);
