/**
 * URL comparison for "am I already on this page?".
 *
 * Split out from cli.ts so the rule can be tested directly: cli.ts registers
 * commands on import, so nothing there is reachable from a unit test. The rule
 * is worth pinning because both ways of getting it wrong are bad — too loose
 * and `open` silently refuses to navigate anywhere, too strict and every call
 * reloads a page that was already loaded.
 */

import { BLOCKED_NAV_SCHEMES, navScheme } from "./bridge/guardrails.js";

/**
 * Do these two URLs name the same document?
 *
 * Compared after normalising the parts that do not change what is loaded: a
 * missing scheme, a trailing slash on the root, and the fragment — following
 * `#section` is a scroll, not a load. Query strings DO count, since they
 * routinely select what a page shows.
 */
export function sameDocument(a: string, b: string): boolean {
  const norm = (raw: string): string | null => {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
      u.hash = "";
      const path = u.pathname.replace(/\/$/, "");
      return `${u.protocol}//${u.host}${path}${u.search}`;
    } catch {
      return null;
    }
  };
  const na = norm(a);
  const nb = norm(b);
  return na !== null && na === nb;
}

/** This machine by the names a dev server answers to. */
export const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Schemes written without "//". The blocked ones are among them so that the block list sees them as they were typed. */
const BARE_SCHEMES = new Set(["about", "data", "blob", "javascript", ...BLOCKED_NAV_SCHEMES]);

/**
 * The address `open` goes to for what was typed. Everything that acts on the opened page reads it the same way.
 *
 * One that names a scheme stays as typed. A host with a port names none, though "localhost:" looks like one: on this
 * machine that is a dev server, which speaks http (443 aside), and anywhere else https, like a host without a port.
 * A local server that speaks only https on another port is opened with https:// written out.
 */
export function typedUrl(typed: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) || BARE_SCHEMES.has(navScheme(typed) ?? "")) return typed;
  const [, host, port] = /^(\[[\da-f:.]+\]|[^\s:/?#@\\]+):(\d+)(?=[/?#]|$)/i.exec(typed) ?? [];
  if (host) return `${LOOPBACK.has(host.toLowerCase()) && port !== "443" ? "http" : "https"}://${typed}`;
  return /^[a-z]+:/i.test(typed) ? typed : `https://${typed}`;
}
