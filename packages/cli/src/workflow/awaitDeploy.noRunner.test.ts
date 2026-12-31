// A change run's wait on a deploy GitHub never gave a runner (convex deployDispatch.ts noRunnerTook): the server sends
// the commit again by itself, so the run waits on. ct-116576's run stopped at Deploy failed on such a one (dp-7978).
import { describe, expect, test } from "bun:test";
import { parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { awaitDeploy, deployDuties, type TargetDeploy } from "./awaitDeploy";

const SHA = "1a2b3c4d5e6f7a8b9c0d";
const dp = (short_id: string, status: string, over: Partial<TargetDeploy> = {}): TargetDeploy => ({ short_id, status, sha: SHA, created_at: Number(short_id.slice(3)), ...over });
const NO_RUNNER = { no_runner: true, note: "GitHub had no runner free for Cut release: the run ended before any of its jobs started, so nothing was tried." };

async function wait(policy: string, history: (minute: number) => TargetDeploy[]) {
  let minute = 0;
  const lines: string[] = [];
  const plan = deployDuties(parseDeployTargets({ target: [{ name: "cli", run: "cut.sh $sha", policy, when: "cli/**" }] }, []), ["cli/a.ts"], { send: false });
  const r = await awaitDeploy({ sha: SHA, base: "main", plan, intervalMs: 60_000 }, {
    now: () => minute * 60_000,
    sleep: async () => { minute++; },
    mainHead: async () => SHA,
    targets: async () => [{ name: "cli", history: history(minute) }],
    carries: async (deployed) => deployed === SHA,
    mainCi: async () => ({ state: "passed", red: [] }),
    redSince: async () => null,
    send: async () => new Promise(() => {}),
    progress: (l) => lines.push(l),
    block: async () => {},
    clock: { load: () => null, save: () => {} },
  });
  return { r, lines };
}

describe("a deploy no GitHub runner took", () => {
  test("an auto target's: the run waits for the server's next send and ends Live on it", async () => {
    const { r, lines } = await wait("auto", (m) => [...(m >= 2 ? [dp("dp-2", m >= 3 ? "live" : "running")] : []), dp("dp-1", "failed", NO_RUNNER)]);
    expect(lines[0]).toStartWith("cli: GitHub had no runner free for dp-1; waiting for the server to send 1a2b3c4 again (0m of ");
    expect(r).toEqual({ code: 0, line: "Live: 1a2b3c4 on cli dp-2." });
  });

  // The server still holds the commit on the older failure (convex deploySendHold.ts lastTriedDeploy), so nothing is coming.
  test("a retry no runner took does not hide an older failure that ran: the run ends on that one", async () => {
    const { r } = await wait("auto", () => [dp("dp-3", "failed", NO_RUNNER), dp("dp-2", "failed", NO_RUNNER), dp("dp-1", "failed", { note: "Cut release run ended failure." })]);
    expect(r.code).toBe(1);
    expect(r.line).toContain("cli dp-1 (Cut release run ended failure.)");
  });

  test("a failure that ran, or one on a target nothing sends again, still ends the run", async () => {
    expect((await wait("auto", () => [dp("dp-1", "failed", { note: "Cut release run ended failure." })])).r).toMatchObject({ code: 1 });
    const { r } = await wait("release", () => [dp("dp-1", "failed", NO_RUNNER)]);
    expect(r.code).toBe(1);
    expect(r.line).toContain("GitHub had no runner free");
  });
});
