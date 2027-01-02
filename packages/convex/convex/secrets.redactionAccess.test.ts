// The feed judges a person's entries side by side. Who holds what must come out exactly as when each was judged after the last.
import { expect, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, CAT_TOKEN, api, daemonFeed, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { feedRow, stillInFeed } from "./lib/secretFeed";
import { vaultAccessFor } from "./lib/secretAccess";

useVaultTestEnv();

test("every mix of access, Ask first, kept values and lost roles gives the same rows, in the same order", async () => {
  const { t, as, ana, ben, cat, acme } = await seed();
  const { internal } = await import("./_generated/api");
  const fns = (internal as any).secrets;
  const ok = (r: any) => { expect(r?.error).toBeUndefined(); return r; };
  const only = (user: string, role = "use") => ({ team: "none", grants: [{ to: { user: ana }, role: "manage" }, ...(user === ana ? [] : [{ to: { user }, role }])] });
  for (let i = 0; i < 48; i++) {
    const name = `e${i}`;
    ok(await as(ana).action(api.secrets.create, { name, kind: "key", payload: { value: `invented-first-${i}` }, ...(i % 8 === 7 ? { personal: true } : { team_id: acme }) }));
    // A restricted one that Ben's daemon had loaded before, one it had not, and one of his own agents read.
    if (i % 12 === 0) await daemonFeed(t, BEN_TOKEN);
    if (i % 3 === 0) ok(await as(ana).action(api.secrets.rotate, { ref: name, payload: { value: `invented-second-${i}` } }));
    if (i % 5 === 0) ok(await as(ana).mutation(api.secrets.setAskFirst, { ref: name, ask_first: true }));
    if (i % 5 === 1 && i % 8 !== 7) await read(t, [name]);
    if (i % 4 === 2 && i % 8 !== 7) ok(await as(ana).mutation(api.vaultAccess.setAccess, { ref: name, access: only(i % 8 === 2 ? ben : ana) }));
  }
  const shapes = new Set<string>();
  for (const [user, token] of [[ana, ANA_TOKEN], [ben, BEN_TOKEN], [cat, CAT_TOKEN]] as const) {
    const got: any = await t.query(fns.redactionRows, { user_id: user });
    const { want, refs, held, heldNow } = await t.run(async (ctx: any) => {
      const now = Date.now();
      const judge = await vaultAccessFor(ctx, user);
      const all = await ctx.db.query("secrets").collect();
      const want: any[] = [];
      const places = new Map(all.map((r: any) => [String(r._id), r]));
      for (const row of all) { const f = await feedRow(ctx, row, user, judge, now); if (f) want.push(f); }
      // Every stored value there is, this person's or not, asked about in one go and one at a time.
      const refs: any[] = [];
      for (const r of places.values() as Iterable<any>) {
        const base = { id: r._id, name: r.name, kind: r.kind, workspace: r.workspace };
        refs.push({ ...base, value_id: r.value_id });
        for (const ver of await ctx.db.query("secret_versions").withIndex("by_secret", (q: any) => q.eq("secret_id", r._id)).collect()) refs.push({ ...base, value_id: ver.value_id });
      }
      const held: boolean[] = [];
      for (const ref of refs) held.push((await stillInFeed(ctx, user, [ref]))[0]!);
      return { want, refs, held, heldNow: await stillInFeed(ctx, user, refs) };
    });
    const byId = (rows: any[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(byId(got.rows)).toEqual(byId(want));
    // Within a workspace the rows keep the order they are stored in.
    for (const workspace of new Set(want.map((r) => r.workspace))) {
      const ids = (rows: any[]) => rows.filter((r) => r.workspace === workspace).map((r) => r.id);
      expect(ids(got.rows)).toEqual(ids(want));
    }
    expect(heldNow).toEqual(held);
    expect(await t.query(fns.redactionHeld, { user_id: user, refs })).toEqual(held);
    for (const r of got.rows) shapes.add(`${r.values.length > 1} ${r.unsent} ${r.byRole} ${r.ifDropped.length > 0}`);
    if (user === cat) expect(got.rows).toEqual([]);
    if (user === ben) { expect(held).toContain(true); expect(held).toContain(false); }
  }
  // The mix reaches the branches, or equality would prove little.
  expect(shapes.size).toBeGreaterThanOrEqual(5);
}, 60_000);
