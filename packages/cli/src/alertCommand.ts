// `cast alert "<title>" "<body>" [--urgent] [--link <url>]`: an agent alerts
// the person who owns its session, on their phone and in the bell. The backend
// (/cli/alert, convex notificationRouter.alertFromCli) sends only to the owner
// of the calling session, so there is no recipient to name, and it limits how
// many alerts one session may send. It refuses outside a session of your own,
// and this command prints the refusal as it came.

import type { Command } from "commander";
import { checkAgentNotice } from "@codecast/shared/contracts/agentNotice";
import { apiPost, type PublishDeps } from "./castApi.js";
import { fmt } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";

export const ALERT_PATH = "/cli/alert";

type Post = (path: string, body: Record<string, unknown>) => Promise<any>;

export type AlertOptions = { urgent?: boolean; link?: string };

/** Sends the alert and says what happened: the line to print, and whether it was refused. */
export async function sendAlert(
  post: Post,
  args: { title: string; body?: string } & AlertOptions,
  sessionId: string | null,
): Promise<{ ok: boolean; line: string }> {
  if (!sessionId) return { ok: false, line: "Not sent: cast alert runs inside an agent session, and alerts the person who owns it" };
  const checked = checkAgentNotice(args);
  if (!checked.ok) return { ok: false, line: `Not sent: ${checked.error}` };
  let result: any;
  try {
    result = await post(ALERT_PATH, {
      session_id: sessionId,
      title: checked.title,
      ...(checked.body ? { body: checked.body } : {}),
      ...(args.urgent ? { urgent: true } : {}),
      ...(checked.link ? { link: checked.link } : {}),
    });
  } catch (err) {
    // A backend without the route, or one that did not answer (castApi says which).
    return { ok: false, line: `Not sent: ${(err as Error)?.message ?? String(err)}` };
  }
  if (result?.ok && result.delivered) return { ok: true, line: args.urgent ? "alerted your person (urgent)" : "alerted your person" };
  if (result?.ok) return { ok: true, line: "Not delivered: your person turned agent alerts off, or muted this session" };
  return { ok: false, line: `Not sent: ${result?.error ?? "the server gave no reason"}` };
}

export function registerAlertCommand(program: Command, deps: PublishDeps): void {
  program
    .command("alert")
    .argument("<title>", "One line: what the person needs to know")
    .argument("[body]", "A few sentences more: what is blocked and what you need")
    .option("--urgent", "Break through Focus on their phone (time-sensitive)")
    .option("--link <url>", "Where a tap lands: an https URL or a codecast path such as /tasks/ct-12")
    .description(commandGroup("alert").description)
    .action(async (title: string, body: string | undefined, opts: AlertOptions) => {
      const post: Post = (path, payload) => apiPost(deps, path, payload, { exitOnError: false });
      const { ok, line } = await sendAlert(post, { title, body, urgent: opts.urgent, link: opts.link }, deps.detectCurrentSessionId());
      if (!ok) {
        console.error(line);
        process.exit(1);
      }
      console.log(fmt.muted(line));
    });
}
