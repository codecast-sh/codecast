import { expect, test } from "bun:test";
import { holdRepoLease } from "../../cli/src/land/repoLease";
import { takeTurn } from "../../cli/src/land/passTurn";
import { leaseCore } from "./repoLeases";
import { ME, NOW, runs } from "./repoLeases.testkit";

// Landings CI has not answered on yet, ahead in line of one it has (cli land/passTurn.ts), on the real lease and its
// real client in virtual time. Each that parked its turn and asked again 15 s later came back to the front: with five
// of them the tested one waited until the first CI run ended, and nobody landed meanwhile.

const R = "codecast-sh/codecast";
const MIN = 60_000;

/** `untested` landings, whose own CI takes `ciMs`, then one tested; each lands for two minutes once it has its turn. */
async function line(untested: number, ciMs: number) {
  let now = NOW;
  const timers: Array<{ at: number; go: () => void }> = [];
  const sleep = (ms: number) => new Promise<void>((go) => { timers.push({ at: now + ms, go }); });
  const r = runs(untested + 1);
  const waiting = new Set<number>(), parks = Array(untested + 1).fill(0), starts: Array<number | undefined> = Array(untested + 1).fill(undefined);
  let queue: Promise<unknown> = Promise.resolve();
  const post = (i: number) => async (_: string, body: any) => {
    await sleep(600);
    if (body.op === "park") parks[i]++;
    const answer = queue.then(() => leaseCore(r.ctx, ME as any, { repository: R, op: body.op, token: body.token, holder: body.holder, run_id: r.ids[i] as any }, now));
    queue = answer.catch(() => {});
    return answer;
  };
  const tested = untested;
  const land = async (i: number) => {
    await sleep(i * 1000);
    const answered = i === tested ? 0 : now + ciMs;
    waiting.add(i);
    const lease = await takeTurn({
      take: (token) => holdRepoLease(post(i) as any, { repository: R, holder: `landing ${i}`, runId: r.ids[i], log: () => {}, keepPlace: true, now: () => now, sleep, ...(token ? { token } : {}) }),
      testing: () => now < answered, testedWaits: async () => waiting.has(tested) && i !== tested,
      keep: () => {}, until: NOW + 60 * MIN, now: () => now, sleep, log: () => {},
    });
    waiting.delete(i);
    starts[i] = now - NOW;
    await sleep(2 * MIN);
    await lease.release();
  };
  // Landing 0 waits behind a holder until everyone is in line, so each untested one has its turn before the tested one's.
  const first = holdRepoLease(async (_: string, b: any) => leaseCore(r.ctx, ME as any, { repository: R, op: b.op, token: b.token, holder: b.holder }, now), { repository: R, holder: "a deploy", log: () => {}, now: () => now, sleep });
  const held = await first;
  let open = untested + 2;
  void sleep(untested * 1000 + 30_000).then(() => held.release()).then(() => { open--; });
  const all = Array.from({ length: untested + 1 }, (_, i) => land(i).then(() => { open--; }));
  while (open) {
    for (let i = 0; i < 3; i++) await new Promise((go) => setImmediate(go));
    if (!open) break;
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift();
    if (!next) throw new Error("everyone waits and nothing is due");
    now = next.at;
    next.go();
  }
  await Promise.all(all);
  return { parks, starts: starts as number[], tested: starts[tested]! };
}

for (const untested of [1, 6, 20]) {
  test(`${untested} landings CI still runs on, ahead of a tested one: each gives its turn up once, and the tested one lands long before CI answers on them`, async () => {
    const l = await line(untested, 10 * MIN);
    expect(Math.max(...l.parks)).toBe(1);
    expect(l.tested).toBe(Math.min(...l.starts));
    expect(l.tested).toBeLessThan(4 * MIN);
    // They kept their places: the rest land in the order they came.
    expect([...l.starts.keys()].slice(0, untested).sort((a, b) => l.starts[a]! - l.starts[b]!)).toEqual([...Array(untested).keys()]);
  }, 30_000);
}
