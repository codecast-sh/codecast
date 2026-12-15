// Design-only: words the map needs short, and the onefix Queue step drawn as the queue it is.
// The generated snapshot stays as the generator wrote it.
import type { Accumulator, PathModel } from "../../../lib/line/pathModel";

const TITLES: Record<string, { title: string }> = {
  fixes: { title: "Fixes" , from: "signals and code requests" } as { title: string },
  requests: { title: "Change requests" },
  changes: { title: "Engineers' changes" },
  reverts: { title: "Reverts" },
};

export function tidy(m: PathModel): PathModel {
  const acc = { ...m.accumulators };
  const short = (id: string, patch: Partial<Accumulator>) => { if (acc[id]) acc[id] = { ...acc[id], detail: acc[id].detail ?? acc[id].rule, ...patch }; };
  short("problems", { name: "Below the bar", rule: "Score 60+ or 3 findings", dormant: "Clustering frozen Oct 21" });
  short("onefix-queue", { name: "Over the bar", capacity: undefined, rule: "Worst first, as the build queue frees", next: undefined });
  short("batch", { rule: "Cutoff Monday 8:00", dormant: "Not built yet" });
  short("main", { name: "On main, not live", rule: "Sends when CI on main is green", next: "CI running" });
  const stations = { ...m.stations };
  const q = stations["onefix-queue"];
  if (q) {
    acc["build-queue"] = {
      id: "build-queue", name: "Build queue", holds: "fixes", count: q.now, capacity: 8,
      rule: "4 build at once", detail: "Runs wait here for one of 4 build places; the live flow starts no new run while 8 wait. The live flow's own line says 8 wait; the run list holds 34, most put back by the daily sweep.",
      lastReleasedAt: q.lastRanAt, items: q.runs.map((r) => ({ item: r.item, since: r.since })),
    };
    delete stations["onefix-queue"];
  }
  // Land holds the merge line: a queue, drawn as one.
  const land = stations[m.join.land];
  if (land) {
    const merging = 63;
    acc["merge-line"] = {
      id: "merge-line", name: "Merge line", holds: "fixes", count: merging,
      rule: "One at a time, on green main", detail: "Each change waits its turn to rebase onto main, rerun CI and merge. A lease bug dropped 40 of 67 waiting places until a fix went live at 1:01 PM.",
      lastReleasedAt: land.lastRanAt, items: land.runs.map((r) => ({ item: r.item, since: r.since })),
    };
    stations[m.join.land] = { ...land, now: land.now - merging, runs: land.runs.slice(0, 0) };
  }
  if (stations["onefix-card"]) stations["onefix-card"] = { ...stations["onefix-card"], name: "Decision card" };
  if (stations["change-fix"]) stations["change-fix"] = { ...stations["change-fix"], name: "Fix findings" };
  const REASONS: Record<string, Partial<PathModel["targets"][number]>> = {
    production: { waiting: 20, reason: "running" },
    web: { waiting: 1, reason: "press" },
    "line-flows": { waiting: 1, reason: "failed" },
  };
  return {
    ...m,
    targets: m.targets.map((t) => ({ ...t, ...REASONS[t.name] })),
    join: { ...m.join, mergeLine: "merge-line" } as PathModel["join"],
    stations,
    accumulators: acc,
    entrances: m.entrances.map((e) => ({
      ...e,
      ...TITLES[e.id],
      path: e.path.map((p) => ("station" in p && p.station === "onefix-queue" ? { accumulator: "build-queue" } : p)),
    })),
  };
}
