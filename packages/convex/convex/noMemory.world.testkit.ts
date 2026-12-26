// The world the no memory tests share: Ana with a session without memory (sess-quiet) and an ordinary one (sess-other),
// and a call helper that sends a request as a session (the header the CLI sends) or as the person's own shell.
import { ANA_TOKEN, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";

export async function world() {
  const w = await seed();
  const quiet = await w.conv({ no_memory: true, title: "Quiet one", session_id: "sess-quiet" });
  const other = await w.conv({ title: "Ordinary one", session_id: "sess-other" });
  const flag = async (id: unknown) => !!((await w.t.run((ctx: any) => ctx.db.get(id))) as any)?.no_memory;
  const call = async (path: string, body: Record<string, unknown>, session?: string) => {
    const res = await w.t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { [CALLER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ api_token: ANA_TOKEN, ...body }),
    });
    return { status: res.status, body: await res.json().catch(() => null) } as { status: number; body: any };
  };
  return { ...w, quiet, other, flag, call };
}

/** The world with both sessions on a team that has the session owners feature (the owners routes refuse without it). */
export async function teamWorld() {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { session_owners: true } });
    await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: team, role: "member", joined_at: 1 });
    for (const id of [w.quiet, w.other]) await ctx.db.patch(id, { team_id: team });
  });
  return w;
}

/** Waits until nothing is scheduled any more: a follow-up runs on a real timer, so a fixed wait is too short on a busy machine. Fails with what is left once `limitMs` has passed. */
export async function drain(w: { t: any }, limitMs = 20000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    await w.t.finishAllScheduledFunctions(() => {});
    const open = (await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.state?.kind === "pending" || f.state?.kind === "inProgress");
    if (!open.length) return;
    if (Date.now() > deadline) throw new Error(`${open.length} scheduled function(s) still not finished after ${limitMs} ms: ${[...new Set(open.map((f: any) => String(f.name)))].join(", ")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
