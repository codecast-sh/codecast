import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { clientIp, keyRateLimited } from "./lib/httpRateLimit";

const text = (x: unknown, max = 200): x is string => typeof x === "string" && !!x && x.length <= max;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** POST /cli/page-shots/worker: the drawing worker presents a pass, or reports the seconds a drawing used (pageShots.ts). */
export const worker = httpAction(async (ctx, request) => {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const limited = await keyRateLimited(ctx, `page-shot-worker:${clientIp(request)}`, 600, 60_000);
  if (limited) return limited;
  if (body?.op === "admit" && text(body.pass) && text(body.receipt_hash) && (body.k === undefined || text(body.k))) {
    return json(200, await ctx.runMutation(internal.pageShots.admit, { pass: body.pass, k: body.k, receipt_hash: body.receipt_hash }));
  }
  if (body?.op === "settle" && text(body.pass) && text(body.receipt) && typeof body.seconds === "number") {
    return json(200, await ctx.runMutation(internal.pageShots.settle, { pass: body.pass, receipt: body.receipt, seconds: body.seconds }));
  }
  return json(400, { error: "Bad request" });
});
