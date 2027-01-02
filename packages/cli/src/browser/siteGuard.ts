/**
 * The two site-policy hooks every browser driver path calls.
 *
 * `cast browser` can drive Chrome through more than one engine (the built-in
 * CDP driver, the agent-browser engine, the extension bridge). The allowlist
 * and the audit trail must behave identically on all of them, so the decision
 * lives here and each driver adds exactly two calls:
 *
 *   1. `refuseNavigation(url, ...)` BEFORE an explicit navigation. Non-null
 *      means "do not navigate": the caller prints/throws the message and stops.
 *      The refused attempt is already on the audit trail by the time it
 *      returns.
 *   2. `auditLanding(...)` AFTER any step that can move the page — same call
 *      the built-in driver makes after `settle`. It records the origin and
 *      returns a warning when the page is somewhere the policy would not have
 *      allowed (an in-page click, a redirect).
 *
 * In the human's own Chrome the bridge host enforces the same policy for
 * every client, raw CDP included (bridge/host.ts): it refuses an off-list
 * `Page.navigate` and sends a tab that lands off the list back to
 * about:blank. Its cookie, storage and method guardrails live in
 * bridge/guardrails.ts.
 *
 * Both take the current URL as a string, so an engine only has to be able to
 * say where its tab is — nothing about CDP leaks through this seam.
 */

import { denyNavigation, loadSitePolicy, type SitePolicy } from "./policy.js";
import { auditLanding, recordBlocked, type AuditVia } from "./audit.js";
import { DEFAULT_WEB_URL, webBaseUrl } from "../config/readLocalConfig.js";
import { readSigninState, resaveSigninCommand, unapprovedSignins, type SigninMemory } from "../secrets/signin.js";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { isWebAuthnMethod, WEBAUTHN_REFUSAL } from "./bridge/protocol.js";

export { auditLanding };
export type { AuditVia, SitePolicy };

/** Normalise the way `open` does, so a bare host is checked as https. */
export function withScheme(url: string): string {
  return /^[a-z]+:\/\//i.test(url) ? url : `https://${url}`;
}

/**
 * The pre-navigation gate. Returns the refusal to show, or null to proceed.
 * Loads the policy itself unless one is passed (a batch loads once).
 */
export function refuseNavigation(
  url: string,
  session: string | null,
  via: AuditVia,
  policy: SitePolicy | null = loadSitePolicy(),
): { message: string; hint: string } | null {
  const target = withScheme(url);
  const deny = vaultPageRefusal(target) ?? denyNavigation(policy, target);
  if (!deny) return null;
  recordBlocked(target, session, via);
  return deny;
}

/** The web dev server, where agents verify UI: in an agent's tab its Vault page shows a sample, never the person's secrets. */
const DEV_WEB_HOSTS = new Set(["localhost:3200", "127.0.0.1:3200"]);

/** Where codecast's own web app answers: the public app, the local proxy, the dev server, and the web_url this machine is configured with. */
function codecastHosts(): Set<string> {
  const hosts = new Set(["codecast.sh", "www.codecast.sh", "local.codecast.sh", ...DEV_WEB_HOSTS]);
  for (const base of [DEFAULT_WEB_URL, webBaseUrl()]) {
    try {
      hosts.add(new URL(base).host.toLowerCase());
    } catch { /* a malformed web_url names no host */ }
  }
  return hosts;
}

/**
 * codecast's Vault page is a person's: from it an agent driving their signed-in
 * browser could reveal an Ask first value, approve its own read or switch Ask
 * first off, and the backend cannot tell those clicks from theirs. The team's
 * Vault groups page (Settings, /settings/vault-groups) is a person's too, on every codecast
 * host: a membership edit gives people restricted secrets. The rest of the app
 * stays open for agents to verify, and so does the dev server's Vault page,
 * which shows an agent's tab a sample Vault.
 */
export function vaultPageRefusal(url: string): { message: string; hint: string } | null {
  let u: URL;
  try {
    u = new URL(withScheme(url));
  } catch {
    return null;
  }
  const host = u.host.toLowerCase();
  if (!codecastHosts().has(host)) return null;
  // Groups decide who reaches restricted secrets, so a membership edit is an access change. The dev server has no sample of it.
  if (/^\/settings\/vault-groups(\/|$)/i.test(u.pathname)) {
    return {
      message: `refusing to open ${u.origin}/settings/vault-groups: only a person edits the groups that decide who uses restricted secrets`,
      hint: "A secret your task needs and cannot use is asked for with cast vault request <name> --why; its managers decide.",
    };
  }
  if (!/^\/vault(\/|$)/i.test(u.pathname) || DEV_WEB_HOSTS.has(host)) return null;
  return {
    message: `refusing to open ${u.origin}/vault: only a person uses the Vault page`,
    hint: "Read a secret with cast vault get or run, and ask for a missing one with cast vault request. To check the Vault page itself, open http://localhost:3200/vault: the dev server shows an agent's tab a sample Vault. An old /vault?f= Files link opens as /files.",
  };
}

/**
 * The refusal for an engine command that names a CDP WebAuthn method
 * (`WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator`, …) anywhere in its
 * arguments, or null to proceed. The bridge refuses the same methods on the
 * wire; this names the reason before the engine runs.
 */
export function webAuthnRefusal(verb: string, args: readonly string[]): { message: string; hint: string } | null {
  if (![verb, ...args].some(isWebAuthnMethod)) return null;
  return { message: WEBAUTHN_REFUSAL, hint: "A passkey confirms a Vault action only from the person; hand them the step." };
}

/** An argument that reads as a URL: an explicit scheme, or a bare host (`x.com`, `localhost:3200/vault`). */
function urlShaped(arg: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) || /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:[/?#]|$)/i.test(arg);
}

/**
 * The URLs an engine command loads by itself, each to pass the gate `open`
 * passes: `open`, `goto` and `navigate <url>`, `read <url>`, `tab new <url>`,
 * `diff url <a> <b>`, and `pushstate <url>`, read against the page the tab is
 * on (`pageUrl`, else the web app), since a client-side push reaches a route
 * without loading it.
 *
 * Which positional the engine takes as the URL depends on which flags take a
 * value, and this file does not know the engine's flag table: in
 * `open --wait-until load x.com/vault` the first positional is `load`. So the
 * expected slot is gated and so is every other argument shaped like a URL,
 * including a `--flag=<url>` value. A flag value that merely looks like a
 * host is gated too; refusing one command too many is the safe side.
 */
export function urlsLoadedBy(verb: string, args: readonly string[], pageUrl: () => string | null = () => null): string[] {
  const pos = args.filter((a) => !a.startsWith("-"));
  const withUrlShaped = (expected: string[]): string[] => {
    const flagValues = args.filter((a) => a.startsWith("-") && a.includes("=")).map((a) => a.slice(a.indexOf("=") + 1));
    return [...new Set([...expected, ...[...pos, ...flagValues].filter(urlShaped)])];
  };
  if (verb === "open" || verb === "goto" || verb === "navigate" || verb === "read") return withUrlShaped(pos.slice(0, 1));
  if (verb === "tab") return pos[0] === "new" ? withUrlShaped(pos.slice(1, 2)) : [];
  if (verb === "diff") return pos[0] === "url" ? withUrlShaped(pos.slice(1, 3)) : [];
  if (verb === "pushstate" && pos[0]) {
    const resolve = (raw: string): string => {
      try {
        return new URL(raw, pageUrl() ?? webBaseUrl()).href;
      } catch {
        return raw;
      }
    };
    return [...new Set([resolve(pos[0]), ...pos.slice(1).filter(urlShaped).map(resolve)])];
  }
  return [];
}

/**
 * The audit row for a page a command loaded by naming its URL, for the verbs
 * NAVIGATING_VERBS does not cover (`tab new <url>`, `read <url>`,
 * `navigate`, `pushstate`, `diff url`): their landing is not read off the
 * session's tab afterwards, so the URL asked for is what gets recorded.
 */
export function auditExplicitLoads(verb: string, args: readonly string[], tab: string, session: string | null, pageUrl: () => string | null = () => null): void {
  if (NAVIGATING_VERBS.has(verb)) return;
  for (const url of urlsLoadedBy(verb, args, pageUrl)) auditLanding({ url: withScheme(url), tab, session, via: "open" });
}

/**
 * Verbs that can change which page a tab is on. Drivers with a passthrough
 * shape (one engine call per verb) audit after any of these; drivers with
 * per-verb code call `auditLanding` where they already settle.
 */
export const NAVIGATING_VERBS: ReadonlySet<string> = new Set([
  "open", "goto", "click", "type", "fill", "press", "select", "back", "forward", "reload", "do", "batch",
]);

/** Which audit `via` label a passthrough verb maps to. */
export function viaFor(verb: string): AuditVia {
  if (verb === "open" || verb === "goto") return "open";
  if (verb === "back" || verb === "forward") return "history";
  if (verb === "reload") return "reload";
  if (verb === "do" || verb === "batch") return "batch";
  return "action";
}

// ---------------------------------------------------------------------------
// Sign-in landings
// ---------------------------------------------------------------------------

/**
 * Identity hosts a page redirects to when the browser is signed out. Named
 * because they never host the work itself: landing on one means "sign in",
 * whatever the agent asked for.
 */
const SIGN_IN_HOSTS = [
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "auth.atlassian.com",
  "id.atlassian.com",
  "login.salesforce.com",
  "signin.aws.amazon.com",
];

/** Hosts whose first label says "this is the sign-in front door". */
const SIGN_IN_LABELS = /^(accounts|account|login|signin|sign-in|sso|auth|id|idp|identity)$/;
/** Paths that are a sign-in form wherever they live. */
const SIGN_IN_PATHS = /\/(login|signin|sign-in|sign_in|log-in|auth\/login|users\/sign_in|session\/new|oauth2\/v2\/auth|o\/oauth2)(\/|$|\?)/i;

/**
 * Is this URL a sign-in page? Returns the identity host to name, or null.
 * A hostname or path pattern is enough — the cost of a false positive is one
 * advisory line, the cost of a miss is an agent that reads a login form as
 * the page it asked for and reports "the site is empty".
 */
export function signInHost(url: string): string | null {
  let u: URL;
  try {
    u = new URL(withScheme(url));
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (SIGN_IN_HOSTS.includes(host)) return host;
  if (SIGN_IN_LABELS.test(host.split(".")[0]) && host.split(".").length > 2) return host;
  // A single-page app routes in the hash: Apollo's form is `/#/login?redirectTo=`.
  if (SIGN_IN_PATHS.test(u.pathname) || SIGN_IN_PATHS.test(u.hash.replace(/^#!?/, ""))) return host;
  return null;
}

/**
 * The advisory an agent reads after landing on a sign-in page: what happened
 * and who fixes it. In the human's own Chrome (`real`) the sign-in is theirs:
 * `login` and `sync` refuse there (cliEngine CLONE_ONLY), so the note must
 * never name them. In the agent browser, `keepsOwn` says whether this host's
 * login is one it holds for itself (profile.ts); then it was never carried
 * from the human's Chrome, and a person signing in once is the whole answer.
 */
export function signInLandingNote(
  url: string,
  keepsOwn: (host: string) => boolean,
  o: { real: boolean; realHint?: string | null },
): string | null {
  const host = signInHost(url);
  if (!host) return null;
  if (o.real) {
    return `landed on a sign-in page (${host}) in the human's own Chrome: they are signed out of this site there. ${VAULT_SIGN_IN} Otherwise the sign-in is theirs: \`cast browser handoff "Sign in to ${host}" --sign-in ${host}\` and continue in this same tab when it wakes you. Never type a credential as an argument, copy cookies or move to another browser.`;
  }
  const why = keepsOwn(host)
    ? "the agent browser keeps its own login for this site (never copied from your Chrome — a shared one signs both out; Chrome normally signs it in from your account on launch)"
    : "your Chrome's cookies for it were carried, so this site keeps its session elsewhere or you are signed out there too";
  const fix = o.realHint ? ` Or ${o.realHint}` : "";
  return `landed on a sign-in page (${host}) — ${why}. ${VAULT_SIGN_IN} Otherwise run \`cast browser login\` yourself now: it brings this tab to the front for the human and waits while they sign in. Report blocked only if it times out.${fix}`;
}

/**
 * A login page right after a saved Vault sign-in went in (or was already in
 * the browser): the saved session itself no longer signs in, so carrying,
 * restarting or reopening changes nothing. The fix is the person saving it
 * again from their Chrome, which the save command asks them for as a Yes card.
 */
export function savedSigninFailedNote(url: string, signin: Pick<SecretMeta, "name" | "workspace">): string | null {
  const host = signInHost(url);
  if (!host) return null;
  return `landed on a sign-in page (${host}) with vault sign-in ${signin.name} in this browser: the saved session no longer signs in (expired, signed out, or saved without every cookie the site needs). \`${resaveSigninCommand(host, signin)}\` asks your person with a Yes card to save it again from their Chrome; end your turn dormant naming the card, and open the page again when it wakes you. ${VAULT_SIGN_IN} Never copy cookies or type a credential as an argument.`;
}

/** Signing in from the Vault: the one way an agent types a person's credentials (secretInput.ts). */
const VAULT_SIGN_IN =
  "If the Vault holds a login for this site (`cast vault ls <site> --kind login`), sign in with it: " +
  "`cast browser fill <user field> --vault <name>/username`, then `cast browser fill <password field> --vault <name> --submit`; " +
  "a 2FA code goes in with `--vault <name>/otp`, or read the texted code with `imsg` and type it.";

// ---------------------------------------------------------------------------
// Ask first sign-ins in the shared agent browser
// ---------------------------------------------------------------------------

/**
 * What an engine command reads out of the browser: "jar" for every cookie
 * (`cookies`, `state save`), "page" for the current page's storage
 * (`storage`), null for anything else. Anything that is not plainly a write
 * (`set`, `clear`) counts as a read, so a stray flag value cannot slip a read
 * past.
 */
export function browserJarRead(verb: string, args: readonly string[]): "jar" | "page" | null {
  const ops = args.filter((a) => !a.startsWith("-"));
  const writes = (op: string | undefined) => op === "set" || op === "clear";
  if (verb === "cookies") return writes(ops[0]) ? null : "jar";
  if (verb === "storage") return writes(ops[1]) ? null : "page";
  if (verb === "state") return ops.includes("save") ? "jar" : null;
  return null;
}

/**
 * The refusal for a cookie or storage read that would hand this session an
 * Ask first sign-in it holds no approval for, or null to proceed. `pageUrl`
 * is the page a "page" read reads; the memory is this machine's
 * (secrets/signin.ts).
 */
export function vaultJarRefusal(
  read: "jar" | "page",
  pageUrl: string | null,
  conversation: string | null,
  state: Record<string, SigninMemory> = readSigninState(),
  now = Date.now(),
): { message: string; hint: string } | null {
  // A page read whose page is unknown is checked against every sign-in.
  let host: string | null = null;
  if (read === "page") {
    try {
      host = new URL(pageUrl ?? "").hostname;
    } catch { /* unknown page */ }
  }
  const held = unapprovedSignins(state, host, conversation, now);
  if (!held.length) return null;
  const site = held[0].ask_first!.sites[0];
  return {
    message: `refusing to read ${read === "jar" ? "the browser's cookies" : `storage on ${host}`}: Ask first sign-in ${held.map((m) => m.name).join(", ")} is in the agent browser and this session has no approval for it`,
    hint: site ? `cast browser open https://${site} asks a person to approve this session.` : "A person approves this session's read when it opens the site.",
  };
}
