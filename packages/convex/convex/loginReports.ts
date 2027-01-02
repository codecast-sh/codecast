/**
 * The logins a person's computer sends to their machines, as its daemon reports them (contracts/loginReport.ts), and the
 * person's presses on one that is about to be removed. A press waits on the computer's row and rides the reply to each
 * of its beats, so one made while the computer is offline is carried out when it is back. Only the owner reads either
 * (devices.listDevices).
 */
import { mutation } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { LOGIN_ANSWERS, type LoginAnswer, type LoginAnswerSays, type LoginReport } from "@codecast/shared/contracts";
import { ownDevice } from "./lib/ownDevice";
import { loginReportValidator } from "./lib/loginReportFields";
import { getAuthenticatedUserId } from "./permissions";

const MAX_LEAVING = 60;
const MAX_REFUSED = 600;

/** The presses the daemon still has to carry out: the login is still leaving, and for a removal it has not begun. */
function openAnswers(answers: LoginAnswer[] | undefined, report: LoginReport): LoginAnswer[] | undefined {
  const open = (answers ?? []).filter((a) => report.leaving.some((l) => l.login === a.login && l.since === a.since && !(a.says === "remove" && l.removing)));
  return open.length ? open : undefined;
}

export const reportLogins = mutation({
  args: { api_token: v.string(), device_id: v.string(), report: loginReportValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const device: Doc<"devices"> | null = await ownDevice(ctx, userId, args.device_id);
    if (!device || device.is_remote) return { recorded: false as const };
    const report = { leaving: args.report.leaving.slice(0, MAX_LEAVING), refused: args.report.refused.slice(0, MAX_REFUSED) };
    const next = {
      login_report: report.leaving.length || report.refused.length ? report : undefined,
      login_answers: openAnswers(device.login_answers, report),
    };
    if (JSON.stringify([device.login_report, device.login_answers]) !== JSON.stringify([next.login_report, next.login_answers])) await ctx.db.patch(device._id, next);
    return { recorded: true as const };
  },
});

/** The store's answerLeavingLogin side effect (dispatch.ts). The last press on a login counts. */
export async function performAnswerLeavingLogin(ctx: { db: any }, userId: Id<"users">, deviceId: string, login: string, since: number, says: LoginAnswerSays) {
  if (!LOGIN_ANSWERS.includes(says)) throw new Error(`unknown answer ${says}`);
  const device: Doc<"devices"> | null = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  if (!device.login_report?.leaving.some((l) => l.login === login && l.since === since)) throw new Error("That login is back on the computer, or gone from the machines already");
  const others = (device.login_answers ?? []).filter((a) => a.login !== login);
  await ctx.db.patch(device._id, { login_answers: [...others, { login, since, says, at: Date.now() }] });
}
