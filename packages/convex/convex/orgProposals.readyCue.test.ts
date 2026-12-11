import { expect, test } from "bun:test";
import { performCreateProposal } from "./orgProposals";
import { change, spec, fixtures, ME, TEAM } from "./orgProposals.testkit";

// ct-108771: a hire's first review runs for minutes in its role's session, and
// the person browses elsewhere meanwhile. When the role posts its proposals,
// something must reach the person outside that conversation (a bell
// notification, which also drives the phone push) naming the proposal, so they
// know there are changes ready to decide. Today the post creates nothing.
//
// The cue may be written in the same mutation or scheduled from it; either
// counts, as long as it is addressed to the person and points at the proposal.

function recordingCtx(db: any) {
  const scheduled: Array<{ args: any }> = [];
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: "browser" }) },
    scheduler: { runAfter: async (_ms: number, _fn: any, args: any) => { scheduled.push({ args }); }, runAt: async (_t: number, _fn: any, args: any) => { scheduled.push({ args }); } },
  } as any;
  return { ctx, scheduled };
}

test("a role's posted review tells the person its proposal is ready to decide", async () => {
  const db = fixtures({ notifications: [] });
  const { ctx, scheduled } = recordingCtx(db);
  const r = await performCreateProposal(ctx, ME as any, {
    team_id: TEAM,
    from_session: "s_growth",
    spec: spec([change({ kind: "budget", handle: "growth", caps: { wakes_per_day: 12 } }), change({ kind: "retire", handle: "growth" })]),
  });
  expect(r.status).toBe("open");

  const names = (n: any) => JSON.stringify(n).includes(r.short_id) || JSON.stringify(n).includes(String(r.id));
  const rows = (await db.query("notifications").collect()).filter((n: any) => String(n.recipient_user_id) === ME && names(n));
  const queued = scheduled.map((s) => s.args).filter((a: any) => a && String(a.recipient_user_id) === ME && names(a));
  expect({ notifications: rows.length + queued.length }).toEqual({ notifications: 1 });
});
