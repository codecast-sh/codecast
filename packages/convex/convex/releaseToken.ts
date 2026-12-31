// The GitHub token a CLI release writes its tag and GitHub release with (docs/architecture/cli-releases.md "The GitHub
// token"). It goes to the one machine that holds the running `cli-finalize` deploy, for that deploy's repository and an
// hour, and to nobody else: not to another machine or login, not before or after the send, not to a run by hand.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./functions";
import { verifyApiToken } from "./apiTokens";
import { sentThroughGithub } from "./deploySenders";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import { awaitingPublication, finalizeParentOpen } from "./lib/deployFinalize";
import { deployByRef } from "./lib/deployRows";
import { generateAppJWT, mintRepositoryName } from "./lib/githubAppToken";
import { GITHUB, githubHeaders } from "./lib/githubRest";
import { workspaceGrantsAccess } from "./lib/access";

const REPOSITORY = "codecast-sh/codecast";
const TARGET = "cli-finalize";

type Refused = { refused: string };
type Holder = { user_id: Id<"users">; token_id: Id<"api_tokens">; device_id: string; deploy: Doc<"deploys"> };

/** Who holds the release `deploy` right now, when it is the caller, or why the caller gets no token. */
async function holderOf(ctx: { db: any }, args: { api_token: string; deploy: string }): Promise<Holder | Refused> {
  const caller = await verifyApiToken(ctx, args.api_token);
  if (!caller) return { refused: "this machine is not signed in to codecast" };
  // The machine the login itself names. A device id in the request is only a claim.
  const device_id: string | undefined = (await ctx.db.get(caller.tokenId))?.device_id;
  if (!device_id) return { refused: "this machine's login is not bound to it: run cast auth on it" };

  const d = await deployByRef(ctx, args.deploy);
  if (!d || !(await workspaceGrantsAccess(ctx, caller.userId, d.workspace))) return { refused: `no deploy ${args.deploy} you can read` };
  const no = (why: string): Refused => ({ refused: `${d.short_id} ${why}` });
  if (d.repository !== REPOSITORY || d.target !== TARGET || !d.finalize_inputs || !d.team_id) return no("is not the Linux half of a CLI release");
  if (d.device_id !== device_id) return no("is not this machine's to send");
  const command = d.send_command ? await ctx.db.get(d.send_command) : null;
  if (command?.user_id !== caller.userId) return no("was sent for another person");
  if (d.status !== "running" || d.entered !== "send" || d.sent_at || sentThroughGithub(d)) return no("is not being sent");
  const now = Date.now();
  const open = d.send_phase === "preparing" ? await finalizeParentOpen(ctx, d, now) : awaitingPublication(d, now);
  if (!open) return no("has not begun, is closed or is out of time");
  return { user_id: caller.userId, token_id: caller.tokenId, device_id, deploy: d };
}

const asked = { api_token: v.string(), deploy: v.string() };

export const holder = internalQuery({
  args: asked,
  handler: async (ctx, args): Promise<Refused | { team_id: Id<"teams">; dry_run: boolean }> => {
    const held = await holderOf(ctx, args);
    return "refused" in held ? held : { team_id: held.deploy.team_id!, dry_run: held.deploy.finalize_inputs!.dry_run };
  },
});

/** Logs the token about to be handed over, in the transaction that finds the caller still holding the release. */
export const recordGiven = internalMutation({
  args: { ...asked, contents: v.string(), expires_at: v.number() },
  handler: async (ctx, { contents, expires_at, ...args }): Promise<Refused | null> => {
    const held = await holderOf(ctx, args);
    if ("refused" in held) return held;
    const { deploy } = held;
    await recordAuthorityEvent(ctx, {
      kind: "release_token_given", actor_user_id: held.user_id, actor_token_id: held.token_id, team_id: deploy.team_id,
      detail: { after: { deploy: deploy.short_id, repository: REPOSITORY, contents, device_id: held.device_id, phase: deploy.send_phase, expires_at } },
    });
    return null;
  },
});

async function github(path: string, token: string, method: "POST" | "DELETE", body?: object): Promise<Response> {
  return await fetch(`${GITHUB}${path}`, {
    method, redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { ...(await githubHeaders(token)), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/**
 * A new token for the release the caller holds, or why there is none. Always a new one, so it has its whole hour, and
 * never stored. A plain function for the CLI's route, so no client can call it any other way. It throws when GitHub or
 * the key service does not answer.
 */
export async function giveReleaseToken(
  ctx: { runQuery: (ref: any, args: any) => Promise<any>; runMutation: (ref: any, args: any) => Promise<any> },
  body: { api_token?: unknown; deploy?: unknown },
): Promise<Refused | { token: string; expires_at: number }> {
  const args = { api_token: String(body.api_token ?? ""), deploy: String(body.deploy ?? "") };
  const held: Refused | { team_id: Id<"teams">; dry_run: boolean } = await ctx.runQuery(internal.releaseToken.holder, args);
  if ("refused" in held) return held;
  const installation = await ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository: REPOSITORY, team_id: held.team_id });
  if (!installation) return { refused: `the GitHub App is not installed on ${REPOSITORY} for this team` };

  const contents = held.dry_run ? "read" : "write"; // a dry run writes nothing
  const made = await github(`/app/installations/${installation.installation_id}/access_tokens`, await generateAppJWT(), "POST", {
    repositories: [mintRepositoryName(REPOSITORY)], permissions: { contents },
  });
  if (made.status !== 201) throw new Error(`GitHub answered ${made.status} when asked for the release's token`);
  const { token, expires_at, permissions } = (await made.json()) as { token: string; expires_at: string; permissions?: Record<string, string> };
  const giveBack = () => github("/installation/token", token, "DELETE").catch(() => null);
  let refused: Refused | null;
  try {
    // Exactly what was asked for; GitHub adds the right to read the repository's name.
    const { metadata: _, ...rights } = permissions ?? {};
    if (JSON.stringify(rights) !== JSON.stringify({ contents })) throw new Error("GitHub's token for the release has other rights than it was asked for");
    refused = await ctx.runMutation(internal.releaseToken.recordGiven, { ...args, contents, expires_at: Date.parse(expires_at) });
  } catch (error) {
    await giveBack();
    throw error;
  }
  if (refused) {
    await giveBack();
    return refused;
  }
  return { token, expires_at: Date.parse(expires_at) };
}
