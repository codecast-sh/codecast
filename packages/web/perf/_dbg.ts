const { reset, run, setup } = await import("./harness");
await setup("switch");
for (let i=0;i<2;i++){ const r = await run(); console.log(JSON.stringify({f:r.detail.frameForcedLayouts, reads:r.detail.frameLayoutReads, c:r.counts.frameForcedLayouts, m:r.counts.domMutations},null,1)); await reset(); }
process.exit(0);
