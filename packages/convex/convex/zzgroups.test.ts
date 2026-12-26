import { afterEach, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { finishBackends } from "./originator.testkit";
import { openPostRoutes, personShows } from "./noMemory.openRoutes.testkit";
setDefaultTimeout(900_000);
afterEach(finishBackends);
test("groups", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("no network"); }) as any;
  const out: any[] = [];
  try { for (const p of openPostRoutes()) out.push(await personShows(p)); } finally { globalThis.fetch = realFetch; }
  writeFileSync("/tmp/claude-1000/ws/groups.json", JSON.stringify(out.map((p) => ({ path: p.path, group: p.group, status: p.status, note: p.note })), null, 1));
});
