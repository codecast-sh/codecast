/**
 * Sign a dev page in as the person this machine's `cast` is signed in as.
 *
 * The page's own dev server mints the session (packages/web/plugins/devSignIn),
 * for a request that carries the secret it left in a file only this user can
 * read. The secret goes to the page over the debugging socket: a URL or an
 * argument would show it to every account on the machine, and printing it
 * would put it in a transcript.
 */

import * as fs from "node:fs";
import { DEV_SIGN_IN_GLOBAL, devSessionFile, type DevSessionRecord } from "@codecast/shared/contracts/devSession";
import { codecastDir } from "../codecastDir.js";
import type { CdpClient } from "./cdp.js";
import { remainingMs, setStage } from "./deadline.js";
import { connectToTab, evaluateOn, type PageCtx } from "./pageEval.js";
import { LOOPBACK, typedUrl } from "./url.js";

/** The local port a dev URL is served from: a loopback one, or the names dev.sh proxies (local.codecast.sh is 3200, local.N is 3200 + N). */
function devPort(url: URL): number | null {
  const named = /^local(?:\.(\d))?\.codecast\.sh$/.exec(url.hostname);
  if (named) return 3200 + Number(named[1] ?? 0);
  return url.protocol === "http:" && LOOPBACK.has(url.hostname) && url.port ? Number(url.port) : null;
}

/** The secret of the running dev server behind `url`, or null when it is not one of ours. */
export function devSessionSecret(url: string, dir = codecastDir()): string | null {
  try {
    const port = devPort(new URL(url));
    if (port === null) return null;
    const rec = JSON.parse(fs.readFileSync(devSessionFile(dir, port), "utf8")) as DevSessionRecord;
    process.kill(rec.pid, 0);
    return rec.secret || null;
  } catch {
    return null;
  }
}

/** How long a loaded page has to say whether it takes a session. One that never does is another app, or broken. */
const ANSWER_MS = 15_000;
/** The most the whole exchange may take, and what it leaves of the verb's budget for the steps after it. */
const SIGN_IN_MS = 45_000;
const LEAVE_MS = 15_000;

/** What signing in may spend: every wait in it together, inside the verb's own budget (deadline.ts). */
export const signInBudgetMs = (left = remainingMs()): number => Math.min(SIGN_IN_MS, Math.max(0, (left ?? Infinity) - LEAVE_MS));

/**
 * Sign the attached page in and wait for it to come back signed in. Null when
 * there was nothing to do; else what to tell the agent. `budgetMs` covers every
 * wait together.
 */
export async function signInPage(conn: CdpClient, sessionId: string, origin: string, secret: string, budgetMs: number, answerMs = ANSWER_MS): Promise<string | null> {
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(1, deadline - Date.now());
  // "wait" until the app has said whether it needs a session.
  const probe = `location.origin !== ${JSON.stringify(origin)} ? "elsewhere" : !("${DEV_SIGN_IN_GLOBAL}" in window) ? "wait" : window.${DEV_SIGN_IN_GLOBAL} ? "signed-out" : "ready"`;
  const settled = async (until: number) => {
    while (Date.now() < until) {
      const at = await evaluateOn(conn, sessionId, probe, Math.min(5000, left()));
      if (at.ok && at.display !== "wait") return at.display;
      await new Promise((r) => setTimeout(r, Math.min(150, left())));
    }
    return "wait";
  };
  const first = await settled(Math.min(deadline, Date.now() + answerMs));
  if (first === "wait") return "signed out: the page did not say whether it takes a dev session";
  if (first !== "signed-out") return null;
  const asked = await evaluateOn(conn, sessionId, `window.${DEV_SIGN_IN_GLOBAL}(${JSON.stringify(secret)})`, left());
  if (!asked.ok || asked.display !== "null") return `signed out: ${asked.display ?? asked.output}`;
  // Gone before the reload, so the poll below cannot read the old document.
  await evaluateOn(conn, sessionId, `delete window.${DEV_SIGN_IN_GLOBAL}; location.reload()`, Math.min(5000, left()));
  return (await settled(deadline)) === "ready" ? "signed in as this machine's cast user" : "signed out: the page did not come back signed in";
}

/** After an `open`: sign this session's tab in when it shows a dev server of this machine's user. */
export async function signInDevPage(o: PageCtx, args: string[], say: (line: string) => void, connect = connectToTab): Promise<void> {
  const typed = args.find((a) => !a.startsWith("--"));
  if (!typed) return;
  const url = typedUrl(typed);
  const secret = devSessionSecret(url);
  const budget = signInBudgetMs();
  if (!secret || !budget) return;
  setStage("signing in to the dev page");
  // The page is open by now, so nothing here may fail the open.
  const failed = (why: string) => say(`the page is open, but signing in to it failed: ${why}`);
  try {
    const at = await connect(o);
    if ("error" in at) return failed(at.error);
    try {
      const outcome = await signInPage(at.conn, at.sessionId, new URL(url).origin, secret, budget);
      if (outcome) say(outcome);
    } finally {
      at.conn.close();
    }
  } catch (err) {
    failed(err instanceof Error ? err.message : String(err));
  }
}
