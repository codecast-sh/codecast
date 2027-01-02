// `POST /api/webhooks/jira?source=<source id>`: a Jira admin webhook
// (docs/architecture/issue-sync.md S15). Every source has its own secret, shown
// once when the webhook is set up, and Jira signs the exact body with it
// (`X-Hub-Signature: sha256=<hex>`). The URL only says which secret to judge by:
// a source that does not exist, or has no secret, gets the same status and body
// as a wrong signature, so the answer says nothing about which sources there
// are (timing is not claimed equal). A delivery with no signature is refused. The
// adapter verifies; this entry only schedules the work and answers fast.
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { jiraAdapter } from "./issueProviders/jira";
import { canStoreCredentials, decryptConnectionSecret } from "../tokenConnectors";
import { webhookSecretPlace } from "./sealedPlaces";
import { orKeyServiceError } from "./keyService";

// Stands in for the secret of a source that has none, so the HMAC runs; nobody can sign with it, since the answer is refused regardless.
const NOBODYS_SECRET = "no-source-no-secret";

/** The issue a comment event belongs to, when the delivery does not name it: the comment's own address ends `/issue/<id>/comment/<id>`. */
function issueIdOf(payload: any): string | undefined {
  const direct = payload?.issue?.id;
  // Digits only: the id is put in a path, and a Jira id is a number.
  if ((typeof direct === "string" || typeof direct === "number") && /^\d{1,18}$/.test(String(direct))) return String(direct);
  const fromComment = /\/issue\/(\d{1,18})\/comment\//.exec(String(payload?.comment?.self ?? ""));
  return fromComment?.[1];
}

export const jiraWebhook = httpAction(async (ctx, request) => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const rawBody = await request.text();
  const target: { source_id: string; project_id: string; secret_enc: string | null } | null = await ctx.runQuery(
    (internal as any).kaneoWebhooks.webhookTarget,
    { source: (new URL(request.url).searchParams.get("source") ?? "").slice(0, 64), provider: "jira" },
  );
  // Our own misconfiguration is told apart (a 500 asks Jira to retry once it is fixed), and it is the same for every target.
  if (!canStoreCredentials()) {
    console.error("[jira webhook] connection secrets key not configured; refusing webhook");
    return json(500, { error: "Webhook not configured" });
  }
  const secret = target?.secret_enc ? await orKeyServiceError(() => decryptConnectionSecret(target.secret_enc!, webhookSecretPlace(target.source_id))) : null;
  // The key service gave no answer: Jira asks again, rather than taking the delivery for a forged one.
  if (secret && typeof secret === "object") return json(503, { error: "Try again" });
  const verdict = await jiraAdapter.verifyWebhook({ rawBody, header: (name) => request.headers.get(name), secret: secret ?? NOBODYS_SECRET });
  if (!target || !secret) return json(401, { error: "Invalid signature" });
  if (!verdict.ok) return json(verdict.status, { error: verdict.error });

  const payload = verdict.payload ?? {};
  const event = payload.webhookEvent;
  const issueId = issueIdOf(payload);
  if (typeof event !== "string" || !issueId) return json(200, { skipped: "malformed" });
  // Only ids go on: the delivery is a nudge, and the issue is read again from Jira. The project it names rides along, since an
  // issue that was moved arrives naming its new one, and only the handler knows whether we hold it under the old.
  const project = payload.issue?.fields?.project?.id;
  await ctx.scheduler.runAfter(0, (internal as any).kaneoWebhooks.onJiraDelivery, {
    source_id: target.source_id,
    event: event.slice(0, 64),
    issue_id: issueId,
    ...(project !== undefined && /^\d{1,18}$/.test(String(project)) ? { project: String(project) } : {}),
    ...(payload.comment?.id !== undefined ? { comment_id: String(payload.comment.id).slice(0, 32) } : {}),
  });
  return json(200, { ok: true });
});
