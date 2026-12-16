const { reset, run, setup } = await import("./harness");
await setup("priorities-pick" as any);
const ROWS = ["PrioritiesView", "PriorityBlock", "ItemRow", "DayStrip", "StageSplitView", "StageCell", "SessionPane"];
const renders = (xs: string[] = []) => Object.fromEntries(ROWS.map((n) => [n, Number(xs.find((x) => x.startsWith(`${n} x`))?.split(" x")[1] ?? 0)]));
const out: any[] = [];
for (let i = 0; i < 6; i++) {
  const c0 = process.cpuUsage();
  const r = await run();
  const c = process.cpuUsage(c0);
  out.push({ cpuMs: Math.round((c.user + c.system) / 1000), commits: r.counts.commits, pressCommits: r.counts.pressCommits, pressStoreWrites: r.counts.pressStoreWrites, renderMs: r.detail.renderMs[0], click: renders(r.detail.rendered), press: renders(r.detail.pressRendered) });
  await reset();
}
for (const o of out) console.log(JSON.stringify(o));
process.exit(0);
