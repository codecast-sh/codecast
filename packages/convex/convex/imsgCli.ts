// `cast imsg`: the person's own iMessage (docs/proposals/personal-integrations.md,
// section 3). The messages never pass through here: the CLI reads and sends
// through the Messages service on the person's Mac, locally or routed to it
// over the laptop link. The server answers only the two questions the Mac
// cannot answer for itself, and the Mac asks them before every call:
//
//   - /cli/imsg/access: may the calling session hold the person's texts?
//     (personalCli.checkCaller, the same check `cast mail` runs.)
//   - /cli/imsg/send: has the person approved exactly this message? The first
//     call files the decision card (personalCli.requireApproval); a call that
//     names the card answered Send gets back the key the Mac sends it under,
//     one key per card, so one approval sends one message.

import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { checkCaller, fenced, requireApproval } from "./personalCli";
import { registerCliRoute } from "./lib/cliRoute";

/** The word refusals use for this kind of data. */
const WHAT = "Messages";

export type OutgoingText = {
  /** The recipient as the person knows them: a name with its handle, or a group's name. */
  to: string;
  /** The handles a group send reaches, shown on the card; absent for a direct chat. */
  members?: string[];
  text: string;
};

/** The card's text: exactly the message, so an approval holds for it alone. */
export function approvalContext(message: OutgoingText): string {
  return [
    `**To:** ${message.to}`,
    ...(message.members?.length ? [`**Members:** ${message.members.join(", ")}`] : []),
    "**Via:** iMessage on your Mac",
    "",
    fenced(message.text),
  ].join("\n");
}

export function approvalQuestion(message: OutgoingText): string {
  return `Send this iMessage to ${message.to}?`;
}

/** The send key for an approved card: the Mac sends each key once. */
export async function sendKeyFor(decisionId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`codecast-imsg:${decisionId}`));
  return `ci${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40)}`;
}

type Ctx = { runQuery: (ref: any, args: any) => Promise<any>; runMutation: (ref: any, args: any) => Promise<any> };

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

export async function imsgAccess(ctx: Ctx, body: any): Promise<any> {
  const who = await checkCaller(ctx, internal, body, WHAT);
  if ("error" in who) return who;
  return { ok: true };
}

export async function imsgSend(ctx: Ctx, body: any): Promise<any> {
  const who = await checkCaller(ctx, internal, body, WHAT);
  if ("error" in who) return who;
  const to = text(body.to)?.trim();
  const message = typeof body.text === "string" ? body.text : "";
  if (!to) return { error: "send needs a recipient", code: "INVALID" };
  if (!message.trim()) return { error: "send needs a message", code: "INVALID" };
  const members = Array.isArray(body.members) ? body.members.map((m: unknown) => String(m).trim()).filter(Boolean) : [];
  const shown: OutgoingText = { to, ...(members.length ? { members } : {}), text: message };
  const expected = { question: approvalQuestion(shown), context_md: approvalContext(shown) };
  const approval = await requireApproval(ctx, internal, who, expected, text(body.approval)?.trim(), "send it in Messages yourself");
  if (!("approved" in approval)) return approval;
  return { approved: approval.ref, key: await sendKeyFor(approval.approved._id) };
}

/** /cli/imsg/access and /cli/imsg/send on the CLI router (http.ts). */
export function registerImsgRoutes(http: HttpRouter): void {
  registerCliRoute(http, "/cli/imsg/access", imsgAccess);
  registerCliRoute(http, "/cli/imsg/send", imsgSend);
}
