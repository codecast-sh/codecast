/**
 * `cast resume` runs the agent in the foreground on THIS machine, so the
 * conversation must be owned by this machine too. The server routes every
 * message and restart sent from the web to `owner_device_id`, and the daemon on
 * any other machine refuses to deliver (the single-owner guard). A resume that
 * left ownership behind kept the old machine as the delivery target: once it
 * slept, messages from the web waited on a daemon that was gone while the
 * session ran fine here, and the old machine's copy kept answering in parallel
 * when it woke.
 *
 * Adopting goes through moveSessionToDevice with resume:false, the same flip a
 * web move makes minus the daemon resume (this process is the resume): it
 * restamps the owner, writes the machine-switch divider, and tells the old
 * machine to release its copy.
 */

import { serverErrorLine } from "./serverError.js";
import { QUEUED_RESUME_REFUSAL } from "@codecast/shared/contracts";
import * as fs from "node:fs";
import { deviceId } from "./remote/device.js";

export interface ResumeOwnershipDeps {
  thisDeviceId: string;
  /** The conversation's current owner device, or null when it has none. Throws on a failed lookup. */
  getOwnerDeviceId: () => Promise<string | null>;
  /** Make this machine the owner and release the previous one. */
  moveHere: (projectPath: string) => Promise<unknown>;
}

export type ResumeOwnershipResult =
  | { kind: "already_here" }
  | { kind: "adopted"; from: string | null }
  // Still waiting in the work queue: the resume must not run an agent at all.
  | { kind: "queued" }
  // The server keeps it where it is (a machine kept for its records or switched off, a role's own machine): running it here would be a second copy.
  | { kind: "held"; why: string }
  // The server could not say whether the session may leave its machine.
  | { kind: "unchecked"; error: string }
  | { kind: "failed"; error: string };

/** The owner lookup's or the move's refusal of a session still waiting in the work queue. */
const isQueuedRefusal = (err: unknown) => (err instanceof Error ? err.message : String(err)).includes(QUEUED_RESUME_REFUSAL);

/** The start of every refusal the server gives when a session has to stay on its machine (devices.ts). */
const STAYS = "This session can't move: ";

export async function adoptConversationForResume(
  deps: ResumeOwnershipDeps,
  projectPath: string,
): Promise<ResumeOwnershipResult> {
  let owner: string | null;
  try {
    owner = await deps.getOwnerDeviceId();
  } catch (err) {
    return isQueuedRefusal(err) ? { kind: "queued" } : { kind: "failed", error: errorText(err) };
  }
  if (owner === deps.thisDeviceId) return { kind: "already_here" };
  try {
    await deps.moveHere(projectPath);
  } catch (err) {
    if (isQueuedRefusal(err)) return { kind: "queued" };
    const error = errorText(err);
    return error.startsWith(STAYS) ? { kind: "held", why: error } : { kind: "failed", error };
  }
  return { kind: "adopted", from: owner };
}

/** The line `cast resume` prints for a result, or null when there is nothing to say. */
export function describeResumeOwnership(result: ResumeOwnershipResult, sessionRef: string): string | null {
  switch (result.kind) {
    case "already_here":
      return null;
    case "queued":
      return QUEUED_RESUME_REFUSAL;
    case "held":
      return `${result.why}. Nothing was started here.`;
    case "unchecked":
      return `Couldn't check whether this session may run on this machine (${result.error}), so nothing was started here. Try again in a moment.`;
    case "adopted":
      return result.from
        ? "Moved this session to this machine: messages sent from codecast now come here, and the other machine stops its copy."
        : null;
    case "failed":
      return `Couldn't move this session to this machine (${result.error}). Messages sent from codecast may still go to the machine it ran on before; run \`cast pull ${sessionRef}\` to move it here.`;
  }
}

function errorText(err: unknown): string {
  return serverErrorLine(err instanceof Error ? err.message : String(err));
}

/** The server's side of a foreground resume. */
export interface ResumeServer {
  /** Why the session may not run on this machine, or null. */
  refusal: () => Promise<string | null>;
  getOwnerDeviceId: ResumeOwnershipDeps["getOwnerDeviceId"];
  moveHere: ResumeOwnershipDeps["moveHere"];
}

async function resumeServer(conversationId: string): Promise<ResumeServer> {
  const { convexClient } = await import("./remote/convexClient.js");
  const { client, token, api } = await convexClient({ timeoutMs: 10_000 });
  const me = { api_token: token, conversation_id: conversationId };
  return {
    refusal: () => client.query(api.moveRefusals.resumeRefusal, { ...me, device_id: deviceId() }),
    getOwnerDeviceId: async () => {
      const info = await client.query(api.devices.getConversationOwner, me);
      if (!info) throw new Error("conversation not found");
      if (info.start_queued) throw new Error(QUEUED_RESUME_REFUSAL);
      return info.owner_device_id ?? null;
    },
    moveHere: (path) => client.mutation(api.devices.moveSessionToDevice, { ...me, owner_device_id: deviceId(), project_path: path, resume: false }),
  };
}

/** The server once it has said the session may run here, or why this resume stops before it writes anything. */
async function askToResume(connect: () => Promise<ResumeServer>): Promise<ResumeServer | ResumeOwnershipResult> {
  try {
    const server = await connect();
    let owner: string | null = null;
    try {
      owner = await server.getOwnerDeviceId();
    } catch (err) {
      if (isQueuedRefusal(err)) return { kind: "queued" };
      // An owner it could not name is asked about as if it were elsewhere.
    }
    const why = owner === deviceId() ? null : await server.refusal();
    return why ? { kind: "held", why: `${STAYS}${why}` } : server;
  } catch (err) {
    return { kind: "unchecked", error: errorText(err) };
  }
}

/**
 * Get a session ready to run here (`prepare`: its transcript placed or rebuilt, its mapping written), then make this
 * machine its owner and say what happened. The server is asked first, so a session it keeps where it is, or in the
 * work queue, leaves nothing written here. Without its answer only a session known to be on this machine goes on.
 * `projectPath`: where it will run (this directory, when that path is not on this machine).
 */
export async function resumeHere<T>(
  conversationId: string,
  projectPath: string | null | undefined,
  prepare: () => Promise<T>,
  connect: (conversationId: string) => Promise<ResumeServer> = resumeServer,
): Promise<T> {
  // An agent beside the one the queue starts, or beside the one on the machine that keeps it, would be a second copy.
  const stop = (result: ResumeOwnershipResult): never => {
    console.error(describeResumeOwnership(result, conversationId));
    process.exit(1);
  };
  const asked = await askToResume(() => connect(conversationId));
  if ("kind" in asked) return stop(asked);

  const prepared = await prepare();
  const cwd = projectPath && fs.existsSync(projectPath) ? projectPath : process.cwd();
  const result = await adoptConversationForResume({ thisDeviceId: deviceId(), getOwnerDeviceId: asked.getOwnerDeviceId, moveHere: asked.moveHere }, cwd);
  if (result.kind === "queued" || result.kind === "held") return stop(result);
  if (result.kind === "failed") {
    // A session another account runs cannot be taken over, and that refusal says nothing about a hold begun meanwhile.
    const why = await asked.refusal().catch(() => null);
    if (why) return stop({ kind: "held", why: `${STAYS}${why}` });
  }
  const line = describeResumeOwnership(result, conversationId);
  if (line) console.log(result.kind === "failed" ? `! ${line}` : line);
  return prepared;
}
