// SCRATCH: cost of buildDecisionQueue / sig recompute over the decision page's store.
process.env.DEC_MODE = "x";
const h = await import("./_scratch_harness");
await h.setup("decision:session-status" as any);
const { buildDecisionQueue } = await import("../hooks/useDecisionQueue");
const { useInboxStore, sessionsWakeSig } = await import("../store/inboxStore");
const s = useInboxStore.getState() as any;
for (let i = 0; i < 3; i++) {
  let t = performance.now();
  const q = buildDecisionQueue(s.sessionDecisions, s.sessions, s.questionResolutions, s.currentUser?._id);
  const tq = performance.now() - t;
  t = performance.now();
  sessionsWakeSig({ ...s.sessions });
  console.log("queue items", q.length, "buildDecisionQueue ms", tq.toFixed(1), "sessionsWakeSig(2000) ms", (performance.now() - t).toFixed(1));
}
const { server } = await import("./prioritiesHarness");
for (const [name, v] of server.answers) {
  const json = JSON.stringify(v);
  let t = performance.now();
  for (let i = 0; i < 5; i++) JSON.parse(json);
  const parse = (performance.now() - t) / 5;
  t = performance.now();
  for (let i = 0; i < 5; i++) structuredClone(v);
  console.log(name, "bytes", json.length, "JSON.parse ms", parse.toFixed(2), "structuredClone ms", ((performance.now() - t) / 5).toFixed(2));
}
const many = server.answers.get("sessionDecisions:getWithDocMany") as any[];
for (let i = 0; i < 3; i++) {
  const rows = structuredClone(many).map((p: any) => ({ _id: p.decision._id, ...p }));
  const t = performance.now();
  useInboxStore.getState().syncTable("decisionDetails", rows);
  console.log("syncTable decisionDetails (no-op, 75 deep rows) ms", (performance.now() - t).toFixed(2));
}
process.exit(0);
