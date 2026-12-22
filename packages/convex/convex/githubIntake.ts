// GitHub App deliveries that arrive in batches.
//
// A service on the backend's host (infra/convex-host/github-intake) answers
// GitHub, keeps each delivery on disk and hands them here many at a time. One
// mutation for 50 deliveries takes one of the backend's 128 request slots; the
// webhook route takes 50, each an HTTP action that looks up every module in the
// deployment (ct-114283).
//
// This is a public function, so it trusts nothing the service says: each
// delivery carries GitHub's own signature and is checked as the route checks
// it. The service therefore holds no admin key.
import { v } from "convex/values";
import { internalQuery, mutation } from "./functions";
import { storeDelivery } from "./githubWebhooks";
import { isInstallationEvent, isStoredAppEvent } from "./lib/githubAppEvents";
import { verifyGithubSignature } from "./lib/hmac";

/** What became of one delivery. The service deletes its copy of the first three and keeps the others. */
export type DeliveryOutcome = "stored" | "duplicate" | "ignored" | "bad_signature" | "refused";

export const storeDeliveries = mutation({
  args: {
    deliveries: v.array(v.object({
      delivery_id: v.string(),
      event_type: v.string(),
      signature: v.string(),
      body: v.string(),
    })),
  },
  handler: async (ctx, args): Promise<DeliveryOutcome[]> => {
    const secret = process.env.GITHUB_APP_WEBHOOK_SECRET;
    // Thrown, not returned: nothing here can be judged, so the service keeps the whole batch.
    if (!secret) throw new Error("GITHUB_APP_WEBHOOK_SECRET not configured; refusing deliveries");
    const outcomes: DeliveryOutcome[] = [];
    // In order: a delivery is stored after the ones that arrived before it.
    for (const delivery of args.deliveries) {
      outcomes.push(await storeOne(ctx, secret, delivery));
    }
    return outcomes;
  },
});

/** How many deliveries were stored between two times, by the route or in batches. switch.sh compares before with after. */
export const storedBetween = internalQuery({
  args: { from: v.number(), to: v.number() },
  handler: async (ctx, args): Promise<number> => {
    let count = 0;
    const rows = ctx.db.query("github_webhook_events").withIndex("by_creation_time", (q) => q.gte("_creationTime", args.from).lt("_creationTime", args.to));
    for await (const _ of rows) count++;
    return count;
  },
});

async function storeOne(
  ctx: any,
  secret: string,
  delivery: { delivery_id: string; event_type: string; signature: string; body: string },
): Promise<DeliveryOutcome> {
  if ((await verifyGithubSignature(secret, delivery.body, delivery.signature)) !== "ok") return "bad_signature";
  if (isInstallationEvent(delivery.event_type)) return "refused";
  if (!isStoredAppEvent(delivery.event_type)) return "ignored";
  const result = await storeDelivery(ctx, {
    delivery_id: delivery.delivery_id,
    event_type: delivery.event_type,
    action: JSON.parse(delivery.body).action,
    payload: delivery.body,
  });
  return result.duplicate ? "duplicate" : "stored";
}
