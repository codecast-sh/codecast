// The web app's hot paths, timed with strobe (perf/README.md). Each case runs
// perf/harness.tsx in a fresh Bun process per block: the real components in
// jsdom over a synthetic cache. The primary is cpu.work, the CPU the action
// costs on the JS thread (React, the store, the app's own code; no style,
// layout or paint, which jsdom does not do). Every count the harness reports
// is compared exactly between base and head; perf/budgets.ts asserts the
// ones with a known right value.
import { bench, script, type Case } from "@hona/strobe";

type Report = { counts: Record<string, number> };

const COUNTS = ["commits", "storeWrites", "domMutations", "layoutReads", "convexSubscribes", "convexQueries", "convexMutations", "convexActions"];

function harnessCase(extra: string[] = []): Case<{}> {
  return {
    primary: "cpu.work",
    metrics: ["run.duration", ...[...COUNTS, ...extra].map((name) => `count.${name}`)],
    async run(ctx) {
      const report = await ctx.call<Report>("run");
      for (const [name, n] of Object.entries(report.counts)) ctx.count(name, n);
    },
    reset: (ctx) => ctx.call("reset"),
  };
}

// Case names hold no comma: strobe's --filter splits its list on commas.
const WORKLOAD: Record<string, string> = {
  // Two conversations of 200 messages, both cached and visited, over 2,000
  // sessions: switch to the other until its last answer is on screen.
  "switch conversation (warm)": "switch",
  // One message arriving in an open conversation of 200, until it is drawn.
  "a message arrives in an open conversation": "append",
  // 60 messages written into an open conversation of 200, each pushed as the
  // live tail's whole answer (conversations.listMessagesTail).
  "the live tail of an open conversation": "tail-push",
  // The inbox's session list mounting over 5,000 cached sessions.
  "load an inbox of 5000 sessions": "inbox-load",
  // One drawn session's heartbeat through the liveness overlay.
  "heartbeat in an inbox of 5000 sessions": "inbox-heartbeat",
  // A 1,560-line diff shown whole, highlighted, in a warm app.
  "open a long diff": "diff",
  // The command palette opening over a busy account's cache (32k sessions,
  // 52k tasks, 20k docs), with heartbeats and a task edit between opens.
  "open the command palette": "palette-open",
  // Typing "sync review" into it, a key at a time.
  "type into the command palette": "palette-type",
  // /priorities over 150 priorities in four workspaces with 300 linked
  // sessions beside 2,000 unrelated ones (prioritiesHarness setupPriorities).
  "load priorities": "priorities-load",
  "priorities chip toggle": "priorities-chip",
  "priorities group by switch": "priorities-groupby",
  "priorities compact toggle": "priorities-compact",
  "priorities compact off": "priorities-compact-off",
  "priorities heartbeat on an unrelated session": "priorities-heartbeat",
  "priorities heartbeat on a linked session": "priorities-heartbeat-linked",
  "priorities clock tick": "priorities-clock",
  "priorities push of one renamed row": "priorities-push",
  "priorities push nothing drawn changed": "priorities-push-unseen",
  "priorities filter by a person": "priorities-filter",
  "priorities sort change": "priorities-sort",
  "priorities typing a search": "priorities-type",
  // A session line picked in the pinned, unfocused Priorities pane beside a
  // conversation: press, release, click, until it opens in that pane.
  "priorities pick into the pane beside": "priorities-pick",
};

export default bench({
  targets: {
    // A git ref's worktree has no node_modules until this runs; a checkout
    // that has them (head, usually a shared tree) is left alone.
    web: script("./harness.tsx", { build: "test -d node_modules || bun install --frozen-lockfile" }),
  },
  async setup(ctx) {
    await ctx.call("setup", WORKLOAD[ctx.case]);
  },
  cases: {
    "switch conversation (warm)": harnessCase(),
    "a message arrives in an open conversation": harnessCase(),
    "the live tail of an open conversation": harnessCase(["tailPushRowsMax"]),
    "load an inbox of 5000 sessions": harnessCase(["cards"]),
    "heartbeat in an inbox of 5000 sessions": harnessCase(),
    "open a long diff": harnessCase(["diffLines"]),
    "open the command palette": harnessCase(),
    "type into the command palette": harnessCase(),
    "load priorities": harnessCase(["priorities", "domNodes"]),
    "priorities chip toggle": harnessCase(["priorities", "domNodes"]),
    "priorities group by switch": harnessCase(["priorities", "domNodes"]),
    "priorities compact toggle": harnessCase(["priorities", "domNodes"]),
    "priorities heartbeat on an unrelated session": harnessCase(),
    "priorities heartbeat on a linked session": harnessCase(),
    "priorities clock tick": harnessCase(),
    "priorities push of one renamed row": harnessCase(),
    "priorities push nothing drawn changed": harnessCase(),
    "priorities filter by a person": harnessCase(["priorities", "domNodes"]),
    "priorities sort change": harnessCase(["priorities", "domNodes"]),
    "priorities typing a search": harnessCase(["priorities", "domNodes"]),
    "priorities pick into the pane beside": harnessCase(["pressCommits", "pressStoreWrites"]),
  },
});
