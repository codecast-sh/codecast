// Deploy's wait on a push target whose record on the server is late (deployStatus.ts).
import { expect, test } from "bun:test";
import { parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { awaitDeploy, deployDuties, type DeployWaitIO } from "./awaitDeploy";
import { statusIn } from "./deployStatus";

const SHA = "1a2b3c4d5e6f7a8b9c0d", HEAD = "9f8e7d6c5b4a39281706";

function wait(passed: (tick: number, sha: string) => boolean, carried = true) {
  let tick = 0;
  const blocks: string[] = [];
  const io: DeployWaitIO = {
    now: () => tick * 60_000, sleep: async () => { tick++; }, mainHead: async () => HEAD,
    targets: async () => [{ name: "web", history: [] }], carries: async () => carried,
    mainCi: async () => ({ state: "none", red: [] }), redSince: async () => null,
    statusPassed: async (sha, context) => context === "acme - web" && passed(tick, sha),
    send: async () => ({ code: 0, last: "" }), progress: () => {}, block: async (t) => { blocks.push(t); },
    clock: { load: () => null, save: () => {} },
  };
  const web = parseDeployTargets({ target: [{ name: "web", runs: "push", when: "web/**", live: "github-status:acme - web" }] }, []);
  return awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(web, ["web/a.tsx"]), intervalMs: 60_000 }, io).then((r) => ({ ...r, blocks }));
}

test("a push deploy GitHub says succeeded is live before the server has a record of it", async () => {
  expect(await wait((tick, sha) => tick >= 2 && sha === SHA)).toEqual({ code: 0, line: "Live: 1a2b3c4 on web 1a2b3c4 (GitHub's status).", blocks: [] });
  // A newer head that went out carries the commit too.
  expect((await wait((_, sha) => sha === HEAD)).line).toBe("Live: 1a2b3c4 on web 9f8e7d6 (GitHub's status).");
});

test("no success, or one on a commit that does not carry the change, still ends as stuck", async () => {
  expect((await wait(() => false)).code).toBe(5);
  expect((await wait(() => true, false)).code).toBe(5);
});

test("only a success of that context counts", () => {
  expect(statusIn({ code: 0, out: "success\tci\nsuccess\tacme - web\n" }, "acme - web")).toBe(true);
  expect(statusIn({ code: 0, out: "pending\tacme - web\nsuccess\tacme - web 2\n" }, "acme - web")).toBe(false);
  expect(statusIn({ code: 1, out: "success\tacme - web" }, "acme - web")).toBe(false);
});
