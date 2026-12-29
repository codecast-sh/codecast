// `POST /api/webhooks/kaneo?source=<source id>`: a Kaneo project's outgoing
// webhook (docs/architecture/issue-sync.md S13). Every source has its own
// secret, shown once when the webhook is set up, and Kaneo signs the exact body
// with it (HMAC-SHA256 hex, `X-Kaneo-Signature`). The URL only says which
// secret to judge by: a source that does not exist, or has no secret, gets the
// same status and body as a wrong signature, so the answer says nothing about
// which sources there are (timing is not claimed equal). The adapter verifies;
// this entry only schedules the work and answers fast.
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { kaneoAdapter } from "./issueProviders/kaneo";
import { canStoreCredentials, decryptConnectionSecret } from "../tokenConnectors";
import { webhookSecretPlace } from "./sealedPlaces";
import { orKeyServiceError } from "./keyService";

// Stands in for the secret of a source that has none, so the HMAC runs; nobody can sign with it, since the answer is refused regardless.
const NOBODYS_SECRET = "no-source-no-secret";

export const kaneoWebhook = httpAction(async (ctx, request) => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const rawBody = await request.text();
  const target: { source_id: string; project_id: string; secret_enc: string | null } | null = await ctx.runQuery(
    (internal as any).kaneoWebhooks.webhookTarget,
    { source: (new URL(request.url).searchParams.get("source") ?? "").slice(0, 64) },
  );
  // Our own misconfiguration is told apart (a 500 asks Kaneo to retry once it is fixed), and it is the same for every target.
  if (!canStoreCredentials()) {
    console.error("[kaneo webhook] connection secrets key not configured; refusing webhook");
    return json(500, { error: "Webhook not configured" });
  }
  // A source that is not there, has no secret yet or has one we cannot read fails the signature as a wrong one does:
  // the same status and body, and the same HMAC runs, against a secret nobody holds. The lookups before it differ
  // (an unknown id has no row to read, a source with no secret has nothing to decrypt), so this does not claim equal timing.
  const secret = target?.secret_enc ? await orKeyServiceError(() => decryptConnectionSecret(target.secret_enc!, webhookSecretPlace(target.source_id))) : null;
  // The key service gave no answer: Kaneo asks again, rather than taking the delivery for a forged one.
  if (secret && typeof secret === "object") return json(503, { error: "Try again" });
  const verdict = await kaneoAdapter.verifyWebhook({ rawBody, header: (name) => request.headers.get(name), secret: secret ?? NOBODYS_SECRET });
  if (!target || !secret) return json(401, { error: "Invalid signature" });
  if (!verdict.ok) return json(verdict.status, { error: verdict.error });

  const { event, project, task } = verdict.payload ?? {};
  if (typeof event !== "string" || typeof project?.id !== "string" || typeof task?.id !== "string") return json(200, { skipped: "malformed" });
  // The secret binds a delivery to its source's project: another project's task is not this source's.
  if (project.id !== target.project_id) return json(200, { skipped: "other_project" });
  // Only the ids go on: the delivery is a nudge, and the task is read again from Kaneo.
  await ctx.scheduler.runAfter(0, (internal as any).kaneoWebhooks.onKaneoDelivery, {
    source_id: target.source_id,
    event: event.slice(0, 64),
    task_id: task.id.slice(0, 128),
  });
  return json(200, { ok: true });
});
