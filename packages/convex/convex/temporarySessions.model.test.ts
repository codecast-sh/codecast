// A small generated test of the one rule. Two or three conversations of one person, some temporary, take random steps (link to an id,
// keep, purge as temporary, ordinary delete, move to another account) through the real mutations. After every step, an id on the list a
// daemon erases files by was only ever held by temporary sessions that were purged. At the end, an id only purged temporary sessions held
// is on the list: the rule keeps too much never.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { performClaimDeviceAccount } from "./devices";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";
import { HOUR, listPages, plain, relink, row, rowOf, setup, temporary, token, type World } from "./temporarySessions.testkit";

const rng = (seed: number) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Conv = { id: any; temporary: boolean; kept: boolean; cur: string; owner: "me" | "mate"; state: "live" | "purged" | "deleted" };

async function playSeed(seed: number, steps: number): Promise<string[]> {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const w: World = await setup();
  const toks = { me: await token(w, w.me, "7"), mate: await token(w, w.mate, "6") };
  const pool = ["A", "B", "C"];
  const convs: Conv[] = [];
  const ever = new Map<string, Set<number>>();
  const held = (id: string, i: number) => { if (!ever.has(id)) ever.set(id, new Set()); ever.get(id)!.add(i); };
  const log: string[] = [];
  const count = 2 + Math.floor(rand() * 3);
  for (let i = 0; i < count; i++) {
    const isTemporary = rand() < 0.7;
    const id = rand() < 0.4 ? `init-${i}` : pick(pool);
    const conv = isTemporary ? await temporary(w, 3 * HOUR, { session_id: id }) : await plain(w, id, { is_private: true, team_visibility: "private", team_id: w.team });
    convs.push({ id: conv, temporary: isTemporary, kept: false, cur: id, owner: "me", state: "live" });
    held(id, i);
    log.push(`create ${i} ${isTemporary ? "temporary" : "ordinary"} ${id}`);
  }
  const purged = () => new Set(convs.flatMap((c, i) => (c.temporary && !c.kept && c.state === "purged" ? [i] : [])));
  const check = async (when: string) => {
    const listed = (await listPages(w)).map((d) => d.session_id);
    const ok = purged();
    for (const id of listed) for (const i of ever.get(id) ?? []) if (!ok.has(i)) throw new Error(`seed ${seed} ${when}: ${id} is listed but conversation ${i} held it and is not a purged temporary session\n${log.join("\n")}`);
    return listed;
  };
  for (let s = 0; s < steps; s++) {
    const live = convs.flatMap((c, i) => (c.state === "live" ? [i] : []));
    if (!live.length) break;
    const i = pick(live);
    const c = convs[i];
    const op = pick(["link", "link", "link", "link", "keep", "purge", "purge", "purge", "delete", "move"]);
    if (op === "link") {
      const id = rand() < 0.3 ? `fresh-${s}` : pick(pool);
      if (id === c.cur) continue;
      await relink(w, toks[c.owner], c.id, id);
      log.push(`link ${i} ${c.cur} -> ${id}`);
      c.cur = id; held(id, i);
    } else if (op === "keep" && c.temporary && !c.kept) {
      await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: c.id } as any);
      c.kept = true; log.push(`keep ${i}`);
    } else if (op === "purge" && c.temporary && !c.kept) {
      await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: c.id } as any);
      for (let n = 0; n < 20; n++) {
        const r = await rowOf(w.t, c.id);
        if (!r) break;
        const out = await w.t.run((ctx: any) => deleteTemporarySessionRows(ctx, r, { left: 1_000_000 }));
        if (out !== "more") break;
      }
      if (!(await rowOf(w.t, c.id))) c.state = "purged";
      log.push(`purge ${i} -> ${c.state}`);
    } else if (op === "delete" && (!c.temporary || c.kept)) {
      await w.as(c.owner === "me" ? w.me : w.mate).mutation(api.sessionDelete.deleteSession, { conversation_id: c.id } as any);
      c.state = "deleted"; log.push(`delete ${i}`);
    } else if (op === "move" && !c.temporary && c.owner === "me") {
      // The account move the daemon asks for when a machine signs in to another account: the machine is online on the second account and gone from the first.
      const device = `dev-${i}-${s}`;
      await w.t.run(async (ctx: any) => {
        await ctx.db.patch(c.id, { owner_device_id: device, is_private: false, team_id: w.team, team_visibility: "team" });
        await row(ctx, "devices", { user_id: w.mate, device_id: device, last_seen: Date.now() });
        return performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: device });
      });
      if (String((await w.t.run((ctx: any) => ctx.db.get(c.id))).user_id) !== String(w.mate)) throw new Error(`move ${i} did not change hands`);
      c.owner = "mate"; log.push(`move ${i}`);
    } else continue;
    await check(`after step ${s}`);
  }
  const listed = await check("at the end");
  const ok = purged();
  for (const [id, holders] of ever) {
    if (holders.size && [...holders].every((i) => ok.has(i)) && !listed.includes(id)) throw new Error(`seed ${seed}: ${id} was held only by purged temporary sessions and is not listed\n${log.join("\n")}`);
  }
  return listed;
}

describe("the one rule, over random steps", () => {
  test("a listed id was only ever held by purged temporary sessions, and an id only they held is listed", async () => {
    let listedSomething = 0;
    for (let seed = 1; seed <= 150; seed++) if ((await playSeed(seed, 14)).length) listedSomething++;
    // The runs are not all empty: the second invariant had something to hold.
    expect(listedSomething).toBeGreaterThan(5);
  }, 600_000);
});
