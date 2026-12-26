import { afterEach, setDefaultTimeout, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { MARK_PLAIN, MARK_QUIET, reach } from "./noMemory.openRoutes.testkit";
setDefaultTimeout(300_000);
afterEach(finishBackends);
const ROUTES = (process.env.PROBE ?? "").split(",").filter(Boolean);
test("probe", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("no network"); }) as any;
  try {
    for (const path of ROUTES) {
      const person = await reach(path, { name: "person", caller: "", forbidden: "", target: "quiet" });
      const agent = await reach(path, { name: "agent", caller: "sess-caller", forbidden: MARK_QUIET, target: "quiet" });
      const quiet = await reach(path, { name: "quiet", caller: "sess-quietCaller", forbidden: MARK_PLAIN, target: "plain" });
      if (process.env.CTX) { const t = (agent as any).full as string; let i = -1; const hits: string[] = []; while ((i = t.indexOf(MARK_QUIET, i + 1)) >= 0 && hits.length < 6) hits.push(t.slice(Math.max(0, i - 90), i + 40)); console.log("CTX", hits.join("\n    ~~ ")); }
      console.log("PROBE", path, "| person", person.status, (person as any).full.slice(0, 160).replace(/\s+/g, " "), "| agent", agent.status, "leak=" + agent.leaked, "| quiet", quiet.status, "leak=" + quiet.leaked);
    }
  } finally { globalThis.fetch = realFetch; }
});
