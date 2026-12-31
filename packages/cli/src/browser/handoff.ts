/**
 * `cast browser handoff "<what the human should do>"`: hand the human one step
 * on this session's tab (a sign-in, a 2FA code, a payment) and end the turn.
 *
 * The extension draws a card in the page saying what to do, with one Continue
 * button, and shows WAIT on its toolbar badge for that tab. Nothing is raised
 * unless --show asks. The card is the extension's own (background.js
 * setHandoff, page.js): a closed shadow root in the top layer, put back when
 * the page removes it, completed only by the human's trusted click on
 * Continue or the toolbar popup's Continue.
 *
 * The verb returns at once. It arms the shared browser subscription
 * (subscribe.ts) on the handoff's id, whose check reads the handoff's state
 * from the bridge host's tab list without touching the page, and wakes this
 * session when the human continues, the timeout passes, or the tab goes away.
 */

import type { Command } from "commander";
import { randomBytes } from "node:crypto";
import type { OrgWhere } from "@codecast/shared/contracts/orgWhere";
import { buildEntityUrl, isConvexId } from "@codecast/shared/entities";
import { apiPost, type PublishDeps } from "../castApi.js";
import { webBaseUrl } from "../config/readLocalConfig.js";
import { readLocalConversationMap } from "../localConversationMap.js";
import { fetchOrgWhere } from "../stableContextReads.js";
import { readTitleCache } from "../titleCache.js";
import { CAST_HANDOFF_METHOD, type BridgeHandoffSession } from "./bridge/protocol.js";
import { touchBoundTarget } from "./pinnedTab.js";
import { isRealSession } from "./engine.js";
import { connectToTab } from "./pageEval.js";
import { readHandoffState, subscribeToPage, type BrowserSubDeps } from "./subscribe.js";

export const HANDOFF_DEFAULT_TIMEOUT = "30m";
/** How often the wake's precheck reads the tab list: cheap, no page access. */
export const HANDOFF_CHECK_EVERY = "10s";
const SESSION_LOOKUP_TIMEOUT_MS = 2_500;
const SHORT_CONV_ID_RE = /^jx[0-9a-z]{5,}$/i;

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export type HandoffSessionLookupDeps = {
  publishDeps?: PublishDeps;
  readWhere?: (session: string, cwd?: string) => Promise<OrgWhere | null>;
  readSessionRow?: (session: string) => Promise<{ conversation_id?: string; title?: string } | null>;
  readLocalMap?: () => Record<string, string>;
  readTitles?: () => Record<string, string>;
  webUrl?: () => string;
  cwd?: () => string;
};

/**
 * Best-effort session metadata for the handoff card (title, role, short id,
 * task, and clickable Codecast URL). Reuses `fetchOrgWhere` and `apiPost`
 * (`/cli/sessions`) in parallel under a short timeout with local cache
 * fallbacks, and never throws so an offline or slow server never blocks a
 * handoff.
 */
export async function resolveHandoffSession(
  session: string,
  deps: HandoffSessionLookupDeps = {},
): Promise<BridgeHandoffSession | undefined> {
  const localMap = safeCall(() => (deps.readLocalMap ?? readLocalConversationMap)()) ?? {};
  const localTitles = safeCall(() => (deps.readTitles ?? readTitleCache)()) ?? {};
  const localConvId = localMap[session] || (isConvexId(session) ? session : undefined);
  const localTitle = localTitles[session]?.trim() || undefined;

  const cwd = safeCall(() => (deps.cwd ?? process.cwd)());
  const publishDeps = deps.publishDeps;
  const endpoint = safeCall(() => publishDeps?.getCliEndpoint());

  const readWhere =
    deps.readWhere ??
    (endpoint?.siteUrl && endpoint?.apiToken
      ? (s: string, dir?: string) => fetchOrgWhere(endpoint.siteUrl, endpoint.apiToken, s, dir, SESSION_LOOKUP_TIMEOUT_MS)
      : undefined);

  const readSessionRow =
    deps.readSessionRow ??
    (publishDeps && endpoint?.siteUrl && endpoint?.apiToken
      ? async (s: string) => {
          const res = await apiPost(
            publishDeps,
            "/cli/sessions",
            { session_ids: [s] },
            { read: true, exitOnError: false, retries: 0, timeoutMs: SESSION_LOOKUP_TIMEOUT_MS },
          );
          return (res?.conversations?.[0] ?? null) as { conversation_id?: string; title?: string } | null;
        }
      : undefined);

  const [where, sessRow] = await Promise.all([
    readWhere ? readWhere(session, cwd).catch(() => null) : Promise.resolve(null),
    readSessionRow ? readSessionRow(session).catch(() => null) : Promise.resolve(null),
  ]);

  const conversationId =
    sessRow?.conversation_id ||
    localConvId ||
    where?.session?.short_id ||
    (SHORT_CONV_ID_RE.test(session) ? session : undefined);

  const shortId =
    where?.session?.short_id ||
    (conversationId && (isConvexId(conversationId) || SHORT_CONV_ID_RE.test(conversationId))
      ? conversationId.slice(0, 7)
      : undefined);

  const title = (where?.session?.title || sessRow?.title || localTitle || "").trim() || undefined;

  let roleHandle: string | undefined;
  let role: string | undefined;
  if (where && where.seat.how !== "none" && where.seat.handles.length > 0) {
    if (where.seat.how === "shared" && where.seat.handles.length > 1) {
      roleHandle = where.seat.handles.slice(0, 2).map((h) => `@${h}`).join(", ");
    } else {
      const handle = where.seat.handles[0];
      if (handle) {
        roleHandle = `@${handle}`;
        const matchedName = where.card?.name || where.roles.find((r) => r.handle === handle)?.name;
        if (matchedName?.trim()) role = matchedName.trim();
      }
    }
  }

  const task = where?.work?.task?.short_id?.trim() || undefined;
  const baseUrl = safeCall(() => (deps.webUrl ?? webBaseUrl)());
  const url = conversationId ? buildEntityUrl("session", conversationId, baseUrl) ?? undefined : undefined;

  const info: BridgeHandoffSession = {
    ...(title ? { title } : {}),
    ...(shortId ? { shortId } : {}),
    ...(role ? { role } : {}),
    ...(roleHandle ? { roleHandle } : {}),
    ...(task ? { task } : {}),
    ...(url ? { url } : {}),
  };
  return Object.keys(info).length ? info : undefined;
}

/** "90s", "30m", "2h" as milliseconds, or null. Bounded to the extension's 10 s .. 24 h. */
export function parseHandoffTimeout(text: string): number | null {
  const m = /^(\d+)\s*(s|m|h)$/.exec(text.trim());
  if (!m) return null;
  const ms = Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
  return ms >= 10_000 && ms <= 24 * 3_600_000 ? ms : null;
}

/** The subscription's window in whole hours (cli-kit reads "m" as months): the timeout plus a margin. */
export function subscriptionWindow(timeoutMs: number): string {
  return `${Math.ceil((timeoutMs + 10 * 60_000) / 3_600_000)}h`;
}

/** The bare host of a site as someone may write it ("https://codecast.sh/inbox", "www.codecast.sh"), or null. */
export function siteHost(site: string): string | null {
  try {
    const host = new URL(site.includes("://") ? site : `https://${site}`).hostname.replace(/^www\./, "");
    return /^[a-z0-9.-]+$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** What each state the extension reports (background.js handoffs) means, said whole. */
export const HANDOFF_STATE_LINE: Record<string, string> = {
  none: "No handoff on this session's tab.",
  waiting: "The handoff is still waiting for the human.",
  done: "The human pressed Continue: the step is done.",
  answered: "The human finished a sign-in to the same site from another session's card: check that your tab is signed in as the account you need.",
  expired: "The handoff timed out before the human pressed Continue.",
  cancelled: "The handoff was cancelled.",
  gone: "The tab with the handoff is gone.",
};

type HandoffReply = { id: string; state: string; shown?: boolean; expires?: number };

/** Send `Cast.handoff` over this session's tab; the extension answers it without involving Chrome. */
async function sendHandoff(deps: BrowserSubDeps, params: Record<string, unknown>): Promise<HandoffReply> {
  const tab = await deps.currentTab();
  if (!isRealSession(tab.session)) throw new Error("a handoff needs the human's Chrome: the extension draws the card (cast browser target real)");
  const c = await connectToTab(tab);
  if ("error" in c) throw new Error(c.hint ? `${c.error} (${c.hint})` : c.error);
  try {
    const reply = await c.conn.send<HandoffReply>(CAST_HANDOFF_METHOD, params, c.sessionId, 20_000);
    if (params.text) touchBoundTarget(tab.session);
    return reply;
  } catch (err) {
    const msg = (err as Error).message;
    // An extension from before handoffs passes the method on to Chrome, which does not know it.
    if (/wasn't found|not found|unknown method/i.test(msg)) throw new Error("the Codecast extension in this Chrome predates handoffs; update it (or reload it from chrome://extensions)");
    throw err;
  } finally {
    c.conn.close();
  }
}

export function registerHandoffCommand(
  br: Command,
  deps: BrowserSubDeps & {
    session: () => string | undefined;
    resolveSession?: (session: string) => Promise<BridgeHandoffSession | undefined>;
  },
): void {
  br.command("handoff [words...]")
    .description("Hand the human a step on this session's tab (a card with Continue); returns at once and wakes this session when they continue, so end your turn")
    .option("--timeout <duration>", "give up after this long (90s, 30m, 2h); the wake says it timed out", HANDOFF_DEFAULT_TIMEOUT)
    .option("--show", "also bring the tab to the front of the human's screen")
    .option("--note <text>", "what to do when it wakes you; the wake prompt carries it")
    .option("--sign-in <site>", "the step is signing in to this site: the human does it once, and every session waiting on it in the same Chrome wakes")
    .option("--status", "say where this tab's handoff stands, then exit")
    .option("--cancel", "take this tab's handoff card down")
    .action(async (words: string[] | undefined, o: { timeout: string; show?: boolean; note?: string; signIn?: string; status?: boolean; cancel?: boolean }) => {
      try {
        if (o.status) {
          const state = await readHandoffState(await deps.currentTab());
          if (typeof state !== "string") fail(state.error);
          console.log(HANDOFF_STATE_LINE[state] ?? `This tab's handoff is ${state}.`);
          return;
        }
        if (o.cancel) {
          const r = await sendHandoff(deps, { cancel: true });
          console.log(r.id ? `Handoff ${r.id} is ${r.state}.` : "No handoff was waiting on this tab.");
          return;
        }
        const text = (words ?? []).join(" ").trim();
        if (!text) fail('say what the human should do: cast browser handoff "Sign in with your work account, then press Continue"');
        const timeoutMs = parseHandoffTimeout(o.timeout);
        if (timeoutMs === null) fail(`--timeout takes 10s to 24h, like 90s, 30m or 2h, not "${o.timeout}"`);
        const site = o.signIn ? siteHost(o.signIn) : null;
        if (o.signIn && !site) fail(`--sign-in takes a site, like codecast.sh, not "${o.signIn}"`);
        const session = deps.session();
        if (!session) fail("only an agent session can hand off: the wake goes back into the session that owns the tab");
        const id = randomBytes(6).toString("hex");
        const sessionInfo = deps.resolveSession ? await deps.resolveSession(session).catch(() => undefined) : undefined;
        const shown = await sendHandoff(deps, {
          text,
          id,
          timeoutMs,
          raise: !!o.show,
          ...(site ? { signIn: site } : {}),
          ...(sessionInfo ? { session: sessionInfo } : {}),
        });
        const r = await subscribeToPage(deps, { handoff: id, ...(site ? { signIn: site } : {}) }, { note: o.note, every: HANDOFF_CHECK_EVERY, for: subscriptionWindow(timeoutMs), session });
        if ("already" in r) {
          console.log(`The handoff ended at once (${r.already.handoff}); carry on.`);
          return;
        }
        console.log(`Handed off on this tab: "${text}". The card waits ${o.timeout}${o.show ? "; the tab is in front" : "; nothing was raised (the human sees WAIT on the Codecast icon, or --show)"}.`);
        if (shown.shown === false) console.log("! This page cannot show the card (a Chrome page or the Web Store); the toolbar badge and popup still carry it.");
        console.log(`${r.sub.trigger} wakes this session when they continue or it times out. End your turn now (cast state --status dormant naming ${r.sub.id}). Cancel: cast browser handoff --cancel`);
      } catch (err) {
        fail((err as Error).message);
      }
    });
}

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}
