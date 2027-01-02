// `cast decide --run` (shared/contracts/commandRun.ts): a decision whose card
// shows a cast command. A signed-in person's Run sends it to the asking
// session's machine (daemon run_cast), which runs it outside the session and
// reports back; the result is delivered to the session as the answer. A leaf:
// sessionDecisions calls in and hands over its delivery, so this file never
// imports that module graph.

import { RUN_ON_LAPTOP, RUN_OPTION, approvesCommandRun, clipRunOutput, commandLine, runResultText, type CommandRun } from "@codecast/shared/contracts/commandRun";
import { decisionAnswerClientId, parseDecisionAnswer } from "@codecast/shared/contracts/decisionAnswers";
import type { Doc, Id } from "../_generated/dataModel";
import { isSessionOwner } from "../sessionOwners";
import { resolveDeviceSelector, type DeviceSelectorRow } from "./deviceSelector";
import { deviceDisplayName } from "@codecast/shared/contracts";

type Ctx = { db: any };
type Row = { _id: Id<"session_decisions">; conversation_id: Id<"conversations">; options: Array<{ label: string }>; run?: CommandRun };
type Verdict = { status: string; answer_index?: number };
type By = { kind: string; user_id?: Id<"users">; signed_in?: boolean };
/** Delivers the answer into the asking session, with the run's result after the tag. */
export type DeliverRunAnswer = (detail: string) => Promise<void>;

/**
 * The machine a run card's command runs on, from `--on`. Absent, the asking session's own. `laptop`, the person's
 * own computer: from a cloud host the laptop that manages it, from a laptop itself. Anything else names one of the
 * person's devices by label, name or id (resolveDeviceSelector). A value that names no machine is
 * refused when the card is asked, so the agent hears it then rather than after the person's Yes.
 */
export function runDeviceFor(on: string | undefined, asking: string | undefined, devices: DeviceSelectorRow[]): { device_id?: string } | { error: string } {
  const wanted = on?.trim();
  if (!wanted) return { device_id: asking };
  if (wanted === RUN_ON_LAPTOP) {
    const own = devices.find((d) => d.device_id === asking);
    if (!own) return { error: "--on laptop: this session runs on no machine of yours, so there is no laptop to send it to. Name the machine instead." };
    if (!own.is_remote) return { device_id: own.device_id };
    const laptop = own.cloud_host?.managed_by;
    if (laptop && devices.some((d) => d.device_id === laptop)) return { device_id: laptop };
    return { error: "--on laptop: no laptop of yours manages this cloud host. Name the machine instead." };
  }
  try {
    return { device_id: resolveDeviceSelector(devices, wanted) };
  } catch (e) {
    return { error: `--on: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * The run a run card carries while it waits: the command, the machine it runs on (runDeviceFor), named when it is not the
 * asking session's own so the card can say so, and the session's folder only on that session's machine (it does not exist elsewhere).
 */
export async function waitingRun(ctx: Ctx, userId: Id<"users">, conversation: Pick<Doc<"conversations">, "owner_device_id" | "git_root" | "project_path">, argv: string[], on: string | undefined, now: number): Promise<CommandRun | { error: string }> {
  const devices: DeviceSelectorRow[] = on?.trim() ? await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect() : [];
  const target = runDeviceFor(on, conversation.owner_device_id, devices);
  if ("error" in target) return target;
  const home = target.device_id === conversation.owner_device_id;
  const cwd = home ? conversation.git_root ?? conversation.project_path : undefined;
  const away = home ? undefined : devices.find((d) => d.device_id === target.device_id);
  const machine = away ? deviceDisplayName({ ...away, label: away.label ?? away.device_id, platform: away.platform ?? "" }) : undefined;
  return { argv, state: "waiting", device_id: target.device_id, ...(machine ? { machine } : {}), ...(cwd ? { cwd } : {}), at: now };
}

const approves = (row: Row, verdict: Verdict) => verdict.status === "answered" && approvesCommandRun(row, verdict.answer_index ?? -1);

/** Who may press Run: the account the asking session runs as, or one of its owners (a session a bot account runs is answered by its owner). */
async function mayRun(ctx: Ctx, conversation: Doc<"conversations"> | null, userId: Id<"users"> | undefined): Promise<boolean> {
  if (!conversation || !userId) return false;
  return String(conversation.user_id) === String(userId) || (await isSessionOwner(ctx, conversation._id, userId));
}

/**
 * Why `by` may not resolve this run decision, or null. Run executes a command
 * in the person's name, so it is the asking session's person's, signed in to
 * the app (never an api token, which the asking agent holds too). A press
 * from a tab an agent drives is refused here (`routeRefused`: the caller's
 * reading of the route, lib/answerRoute.ts, which stays out of this leaf), and every
 * surface that answers it holds the press before that (web
 * hooks/useDecisionAnswer, lib/agentTabGuard). Every answer is one press. With
 * no verdict the answer is taken to run.
 */
export async function commandRunRefusal(ctx: Ctx, row: Row, by: By, routeRefused: string | null, verdict?: Verdict): Promise<string | null> {
  if (!row.run || (verdict && !approves(row, verdict))) return null;
  if (by.kind !== "user" || !by.signed_in) return `${RUN_OPTION} runs a command in your name: press it on the web or the phone, where you are signed in`;
  if (routeRefused) return routeRefused;
  if (!(await mayRun(ctx, await ctx.db.get(row.conversation_id), by.user_id))) return `Only the person whose session asked can press ${RUN_OPTION}`;
  return null;
}

/**
 * What an older client's passkey confirmation for Run names: the command,
 * when the run still waits and `userId` may press it; else null. Run takes no
 * passkey now, but a phone or tab from before still asks for one before it
 * answers, so the challenge opens and the answer ignores its grant. Removed
 * once the phone update has gone out and old tabs have reloaded (ct-111135).
 */
export async function runPresenceLabel(ctx: Ctx, row: Row, userId: Id<"users">): Promise<string | null> {
  if (row.run?.state !== "waiting") return null;
  return (await mayRun(ctx, await ctx.db.get(row.conversation_id), userId)) ? commandLine(row.run.argv) : null;
}

/**
 * A run decision was resolved. Returns true when the answer's delivery is
 * this file's: a Run that went to the machine is delivered with its result
 * when the machine reports (applyCommandRunReport), and one that cannot start
 * is delivered here with why. Don't run, a dismissal or a withdrawal mark the
 * command skipped and leave the ordinary delivery alone. A Run by anyone the
 * refusal would stop runs nothing (the belt to that brace).
 */
export async function settleCommandRun(ctx: Ctx, row: Row, verdict: Verdict, by: By, now: number, deliver: DeliverRunAnswer): Promise<boolean> {
  const run = row.run;
  if (!run || run.state !== "waiting") return false;
  if (!approves(row, verdict)) {
    await ctx.db.patch(row._id, { run: { ...run, state: "skipped", at: now } });
    return false;
  }
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  if (by.kind !== "user" || !by.signed_in || !(await mayRun(ctx, conversation, by.user_id))) return false;
  const device_id = run.device_id ?? conversation?.owner_device_id;
  if (!conversation || !device_id) {
    const failed: CommandRun = { ...run, state: "failed", output: "No machine runs this session, so the command did not run.", at: now };
    await ctx.db.patch(row._id, { run: failed });
    await deliver(runResultText(failed));
    return true;
  }
  await ctx.db.patch(row._id, { run: { ...run, state: "queued", device_id, at: now } });
  await ctx.db.insert("daemon_commands", {
    user_id: conversation.user_id,
    command: "run_cast" as const,
    args: JSON.stringify({ decision_id: String(row._id), argv: run.argv, ...(run.cwd ? { cwd: run.cwd } : {}) }),
    created_at: now,
    target_device_id: device_id,
  });
  return true;
}

/**
 * The machine that took a run_cast reports it: `running` when it starts, then
 * `done` or `failed` with the exit and output, which reach the asking session
 * as the answer. Only the session's account reports, and only a run that was
 * sent (a stale or repeated report changes nothing).
 */
export async function applyCommandRunReport(
  ctx: Ctx,
  userId: Id<"users">,
  args: { decision_id: Id<"session_decisions">; state: "running" | "done" | "failed"; exit_code?: number; output?: string },
  deliver: (row: Row & Doc<"session_decisions">, detail: string) => Promise<void>,
): Promise<{ ok: boolean }> {
  const row: (Row & Doc<"session_decisions">) | null = await ctx.db.get(args.decision_id);
  const conversation: Doc<"conversations"> | null = row ? await ctx.db.get(row.conversation_id) : null;
  if (!row?.run || !conversation || String(conversation.user_id) !== String(userId)) throw new Error("Run not found");
  const open = args.state === "running" ? row.run.state === "queued" : row.run.state === "queued" || row.run.state === "running";
  if (!open) return { ok: false };
  const now = Date.now();
  const next: CommandRun = {
    ...row.run,
    state: args.state,
    at: now,
    ...(args.exit_code !== undefined ? { exit_code: args.exit_code } : {}),
    ...(args.output !== undefined ? { output: clipRunOutput(args.output) } : {}),
  };
  await ctx.db.patch(row._id, { run: next });
  if (args.state !== "running") await deliver(row, runResultText(next));
  return { ok: true };
}

/**
 * Whether `decisionId` is a card whose approved command, sent to its machine and not yet finished, is exactly
 * `cast restore <session>`, asked by a session of this account. Only a signed-in person's press gets a run that far
 * (settleCommandRun), so a caller can name a card but cannot make one count.
 */
export async function approvedRestore(ctx: Ctx, userId: Id<"users">, decisionId: string | undefined, session: string): Promise<boolean> {
  const id = decisionId ? ctx.db.normalizeId("session_decisions", decisionId) : null;
  const row: Row | null = id ? await ctx.db.get(id) : null;
  if (!row?.run || (row.run.state !== "queued" && row.run.state !== "running")) return false;
  const [verb, ref, ...rest] = row.run.argv;
  if ((verb !== "restore" && verb !== "undismiss") || ref !== session || rest.length > 0) return false;
  const asking: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  return !!asking && String(asking.user_id) === String(userId);
}

/**
 * Why a message may not enter a session, when it claims a Run on a run card:
 * that answer is the server's alone, delivered with the command's output once
 * the machine ran it (its client id is the decision's own). A client built
 * before run cards sends a bare "Decision: Run" whether or not anything ran,
 * which would tell the agent its command ran when it did not.
 */
export async function clientRunAnswerRefusal(ctx: Ctx, content: string, clientId: string | undefined): Promise<string | null> {
  const answer = parseDecisionAnswer(content);
  if (!answer?.id || answer.answer !== RUN_OPTION) return null;
  if (clientId === decisionAnswerClientId(answer.id)) return null;
  const id = ctx.db.normalizeId?.("session_decisions", answer.id);
  const row = id ? await ctx.db.get(id) : null;
  return row?.run ? "This app is out of date: Run on this card needs the current version, which returns the command's output" : null;
}
