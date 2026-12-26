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
