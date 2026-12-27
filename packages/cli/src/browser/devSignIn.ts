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
import { connectToTab, evaluateOn, type PageCtx } from "./pageEval.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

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

/** Sign the attached page in and wait for it to come back signed in. Null when there was nothing to do; else what to tell the agent. */
export async function signInPage(conn: CdpClient, sessionId: string, origin: string, secret: string, timeoutMs = 45_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  // "wait" until the app has said whether it needs a session: a cold dev server takes a while to get there.
  const probe = `location.origin !== ${JSON.stringify(origin)} ? "elsewhere" : !("${DEV_SIGN_IN_GLOBAL}" in window) ? "wait" : window.${DEV_SIGN_IN_GLOBAL} ? "signed-out" : "ready"`;
  const settled = async () => {
    for (;;) {
      const at = await evaluateOn(conn, sessionId, probe, 5000);
      if (at.ok && at.display !== "wait") return at.display;
      if (Date.now() > deadline) return "wait";
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  if ((await settled()) !== "signed-out") return null;
  const asked = await evaluateOn(conn, sessionId, `window.${DEV_SIGN_IN_GLOBAL}(${JSON.stringify(secret)})`, 100_000);
  if (!asked.ok || asked.display !== "null") return `signed out: ${asked.display ?? asked.output}`;
  // Gone before the reload, so the poll below cannot read the old document.
  await evaluateOn(conn, sessionId, `delete window.${DEV_SIGN_IN_GLOBAL}; location.reload()`, 5000);
  return (await settled()) === "ready" ? "signed in as this machine's cast user" : "signed out: the page did not come back signed in";
}

/** After an `open`: sign this session's tab in when it shows a dev server of this machine's user. */
export async function signInDevPage(o: PageCtx, args: string[], say: (line: string) => void): Promise<void> {
  const typed = args.find((a) => !a.startsWith("--"));
  if (!typed) return;
  const url = /^[a-z]+:\/\//i.test(typed) ? typed : `http://${typed}`;
  const secret = devSessionSecret(url);
  if (!secret) return;
  const at = await connectToTab(o);
  if ("error" in at) return;
  try {
    const outcome = await signInPage(at.conn, at.sessionId, new URL(url).origin, secret);
    if (outcome) say(outcome);
  } finally {
    at.conn.close();
  }
}
