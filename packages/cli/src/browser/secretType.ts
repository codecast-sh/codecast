/**
 * `cast browser type-secret`: type a Vault value into a page field without the
 * agent ever holding it.
 *
 * The value goes from the Vault read straight into CDP `Input.insertText` on
 * the session's tab. It is never printed, logged, written to a file or put in
 * an argument; what the command reports is `{typed, name, origin, field}`.
 *
 * Where it may go: any https page (or loopback) inside the session's site
 * allowlist when one is set. A secret's Sites (`cast vault add --site`, or the
 * Vault page) bind it only with `cast config vault_sites strict`; then a page
 * outside them, or a secret with none, is refused. Sign-in forms routinely
 * live on a host the saved login does not name (authenticate2.example.gov for
 * a login saved on myaccount.example.gov), so binding is opt-in.
 *
 * The origin is the browser's, never the page's word for it: a frame's URL
 * and security origin come from `Page.getFrameTree`, and the focused field is
 * found from an isolated world, whose DOM prototypes the page cannot patch.
 * The origin checked is that of the document holding the field. For a field
 * inside a cross-origin iframe (a payment or sign-in frame) it is the frame's
 * own: the frame holding focus is found by probing each cross-origin frame in
 * a world of its own (an out-of-process one through its child session,
 * oopif.ts), and the value goes in only when the secret's Sites name that
 * frame's origin; the top page must still be inside the session allowlist.
 * Any change of the top page's origin or the field's between the first check
 * and the insert (a redirect, or a page that navigated when the field took
 * focus) is refused. The checks run again right before the value is inserted.
 *
 * The frame holding focus is the one the focused frame element leads into,
 * followed down from the top with its frame id from the DOM agent, never
 * document.hasFocus(). A CSS selector target is looked up in every document
 * of the tab, frames included (findSelector).
 *
 * Only values the transcript redaction knows (redactionValuesOf: a key, a
 * login's password) are typed as secrets, so if one ever shows up in output
 * (a snapshot of a text field, a page echoing it) the daemon's known-value
 * redaction scrubs it before the transcript syncs. A login's username is not
 * secret and a 2FA code is single use; both are typed the same way.
 */

import {
  SECRET_REDACTION_MIN,
  redactionValuesOf,
  type LoginPayload,
  type SecretKind,
  type SecretMeta,
} from "@codecast/shared/contracts/secrets";
import { freshTotp, type ReadSecret } from "../secrets/inject.js";
import { checkUrl, isInternalUrl, loadSitePolicy, parsePattern, type SitePolicy } from "./policy.js";
import type { CdpClient } from "./cdp.js";
import { childFrames } from "./oopif.js";
import type { Command } from "commander";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import type { PublishDeps } from "../castApi.js";
import { fmt, icons } from "../colors.js";
import { fail } from "../externalDataCli.js";
import { metasOnce, readSecrets } from "../secrets/command.js";
import { targetFlags } from "./bridge/commands.js";
import type { TargetChoice } from "./cliEngine.js";
import { openSessionTab, type SessionTab } from "./sessionTab.js";

/** What `type-secret --field` takes. The default is the one value a kind is about. */
export const SECRET_TYPE_FIELDS = ["value", "password", "username", "otp"] as const;
export type SecretTypeField = (typeof SECRET_TYPE_FIELDS)[number];

export interface SecretTypeResult {
  typed: true;
  name: string;
  origin: string;
  field: SecretTypeField;
}

/** A refusal: nothing was typed. `hint` is the one thing to do about it. */
export class SecretTypeRefusal extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "SecretTypeRefusal";
  }
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** `https://host[:port]` of a URL, or null for one with no web origin (about:, data:, file:). */
export function webOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** A secret's site as patterns: a named host and its subdomains; an IP, a port or a `*.` pattern as written. */
export function withSubdomains(site: string): string[] {
  const p = parsePattern(site);
  if (!p || p.wildcard || p.port !== null || p.scheme || !/[a-z]/i.test(p.host.split(".").pop() ?? "") || !p.host.includes(".")) return [site];
  return [site, `*.${p.host}`];
}

/** The field a kind types by default, or why `field` does not fit it. */
export function fieldFor(kind: SecretKind, field: SecretTypeField | undefined, name: string): SecretTypeField {
  if (kind === "signin") throw new SecretTypeRefusal(`${name} is a saved sign-in: cast browser open <site> loads it, there is no value to type`);
  if (kind === "file") throw new SecretTypeRefusal(`${name} is a file secret: type-secret types a key or a login`);
  const fits = kind === "key" ? ["value"] : ["password", "username", "otp"];
  const chosen = field ?? (kind === "key" ? "value" : "password");
  if (!fits.includes(chosen)) throw new SecretTypeRefusal(`${name} is a ${kind}: use --field ${fits.join(", ")}`);
  return chosen;
}

/** `cast config vault_sites strict` binds every secret to its Sites. */
export function strictSitesConfigured(configDir = defaultConfigDir()): boolean {
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf-8")).vault_sites === "strict";
  } catch {
    return false;
  }
}

/**
 * May `name`'s value go to `url`? With `strictSites`, its Sites as policy patterns, a named host
 * covering its subdomains too (`example.com` takes `www.example.com` and
 * `sso.example.com`, never `example.com.evil.test`), an IP or `host:port`
 * site exact; https only except on loopback, then the session allowlist when
 * there is one.
 */
export function originVerdict(
  secret: Pick<SecretMeta, "name" | "sites">,
  url: string,
  session: SitePolicy | null,
  strictSites = false,
): { origin: string } {
  const name = secret.name;
  const sites = (secret.sites ?? []).filter((s) => {
    const p = parsePattern(s);
    return p && !p.matchAll;
  });
  if (strictSites && !sites.length) {
    throw new SecretTypeRefusal(
      `${name} names no site it belongs to, so it is typed nowhere`,
      `A person adds the site on the Vault page (Sites), or stores it with \`cast vault add ${name} --site <host>\``,
    );
  }
  const origin = webOrigin(url);
  if (!origin || isInternalUrl(url)) throw new SecretTypeRefusal(`the page is ${url || "blank"}, which is no site ${name} belongs to`);
  const u = new URL(url);
  if (u.protocol !== "https:" && !LOOPBACK.test(u.hostname)) {
    throw new SecretTypeRefusal(`${origin} is not https, so ${name} is not typed there`);
  }
  if (strictSites && !checkUrl({ sources: [{ file: "the Vault", key: name, patterns: sites.flatMap(withSubdomains) }], errors: [] }, url).allowed) {
    throw new SecretTypeRefusal(`${origin} is not a site of ${name} (${sites.join(", ")})`, "Open the secret's own site, or ask a person to add this one to its Sites");
  }
  const allow = checkUrl(session, url);
  if (!allow.allowed) throw new SecretTypeRefusal(`${origin} is outside this session's site allowlist: ${allow.reason}`);
  return { origin };
}

/**
 * The text to insert for `field`. A key's value or a login's password must be
 * one the transcript redaction holds (redactionValuesOf), so it is scrubbed
 * wherever it might surface later; a shorter one than SECRET_REDACTION_MIN is
 * refused for that reason.
 */
export async function valueFor(s: ReadSecret, field: SecretTypeField, otp = freshTotp): Promise<string> {
  const p = s.payload as LoginPayload & { value?: string };
  if (field === "otp") {
    if (!p.totp_seed) throw new SecretTypeRefusal(`${s.name} has no 2FA seed`, `A person adds one with \`cast vault rotate ${s.name} --totp\``);
    return (await otp(p.totp_seed)).code;
  }
  if (field === "username") {
    if (!p.username) throw new SecretTypeRefusal(`${s.name} has no username`);
    return p.username;
  }
  const value = field === "value" ? p.value : p.password;
  if (!value) throw new SecretTypeRefusal(`${s.name} has no ${field}`);
  if (value.length < SECRET_REDACTION_MIN || !redactionValuesOf(s.kind, s.payload).includes(value)) {
    throw new SecretTypeRefusal(`${s.name}'s ${field} is too short to redact from transcripts, so it is not typed`, `Store one of at least ${SECRET_REDACTION_MIN} characters`);
  }
  return value;
}

// ── The page ────────────────────────────────────────────────────────────────

/** What has focus, as seen from an isolated world. */
export interface FocusProbe {
  /** top: a field in the top document; same: inside a same-origin iframe; cross: inside a frame the top cannot read. */
  frame: "top" | "same" | "cross";
  editable: boolean;
  /** The origin of the document holding the field. */
  docOrigin?: string;
  /** Enough to tell one field from another between two probes. */
  key?: string;
}

/** The focus probe. Runs in an isolated world, so a page cannot fake activeElement or contentDocument. */
export const FOCUS_PROBE = `(() => {
  let doc = document, el = doc.activeElement, frame = "top";
  while (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
    let inner = null;
    try { inner = el.contentDocument; } catch (e) {}
    if (!inner) return { frame: "cross", editable: false };
    doc = inner; el = inner.activeElement; frame = "same";
  }
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  const docOrigin = doc.location.origin;
  if (!el || el === doc.body || el === doc.documentElement) return { frame, editable: false, docOrigin };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  const texty = ["", "text", "password", "email", "tel", "number", "search", "url"].includes(type);
  const editable = !!el.isContentEditable || ((tag === "textarea" || (tag === "input" && texty)) && !el.readOnly && !el.disabled);
  const key = [frame, tag, type, el.id || "", el.getAttribute("name") || "", el.getAttribute("autocomplete") || ""].join("|");
  return { frame, editable, docOrigin, key };
})()`;

/** Select whatever the focused field holds, so the insert replaces it. */
export const SELECT_FOCUSED = `(() => {
  let doc = document, el = doc.activeElement;
  while (el && (el.tagName === "IFRAME" || el.tagName === "FRAME") && el.contentDocument) { doc = el.contentDocument; el = doc.activeElement; }
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return false;
  if (typeof el.select === "function") { el.select(); return true; }
  if (el.isContentEditable) { const sel = doc.getSelection(); sel && sel.selectAllChildren(el); return true; }
  return false;
})()`;

/** A document type-secret can probe and type into: the top page, or the cross-origin frame holding focus. */
export interface SecretTypeDoc {
  /** Which frame this is, the same between two lookups of it. */
  id?: string;
  /** The document's URL, from the browser's frame tree ("" once it is gone). */
  url(): Promise<string>;
  probe(): Promise<FocusProbe>;
  selectAll(): Promise<void>;
  insertText(text: string): Promise<void>;
}

/** The page operations type-secret needs; injectable so the flow is tested without Chrome. */
export interface SecretTypePage extends Omit<SecretTypeDoc, "url"> {
  /** The top frame's URL, from the browser's frame tree. */
  topUrl(): Promise<string>;
  /** Give the target field focus (a snapshot ref or a CSS selector). */
  focus(): Promise<void>;
  /** The cross-origin frame whose document holds focus on an editable field, or null when none does. */
  focusedFrame?(): Promise<SecretTypeDoc | null>;
}

export interface SecretTypeDeps {
  /** The secret's metadata (sites, kind), read without its value. */
  meta(name: string): Promise<SecretMeta | null>;
  /** The value: a recorded Vault read. Only called once every check has passed. */
  read(name: string, field: SecretTypeField): Promise<ReadSecret>;
  policy: SitePolicy | null;
  /** Bind the secret to its Sites. Unset reads `cast config vault_sites strict`; off by default. */
  strictSites?: boolean;
  page: SecretTypePage;
  otp?: typeof freshTotp;
}

/** The checks on what has focus: an editable field, in a document of the checked origin. */
function checkFocus(probe: FocusProbe, origin: string): void {
  if (probe.frame === "cross") throw new SecretTypeRefusal("the field is inside a cross-origin iframe, so nothing is typed there");
  if (probe.docOrigin !== origin) throw new SecretTypeRefusal(`the field's frame is ${probe.docOrigin ?? "unknown"}, not ${origin}`);
  requireEditable(probe);
}

function requireEditable(probe: FocusProbe): void {
  if (!probe.editable) throw new SecretTypeRefusal("the target is not an editable text field (or did not take focus)", "Point it at the input itself: a ref from `cast browser snapshot -i`, or a CSS selector");
}

/**
 * Put a value the caller already holds (`type`/`fill --stdin`) into the
 * target, by the same CDP insert as a Vault value, so it never becomes an
 * engine argument. No Sites check: the value is not the Vault's.
 */
export async function typeText(text: string, opts: { append?: boolean }, page: SecretTypePage): Promise<{ typed: true; origin: string }> {
  await page.focus();
  const frame = (await page.probe()).frame === "cross" ? await focusedFrame(page) : null;
  const target: SecretTypeDoc = frame ?? { ...page, url: page.topUrl };
  const probe = await target.probe();
  if (probe.frame === "cross") throw new SecretTypeRefusal("the field is inside a cross-origin iframe, so nothing is typed there");
  requireEditable(probe);
  if (!opts.append) await target.selectAll();
  await target.insertText(text);
  return { typed: true, origin: probe.docOrigin ?? webOrigin(await target.url()) ?? "" };
}

/** Type `name` into the target. Every refusal is thrown before the value is read or inserted. */
export async function typeSecret(name: string, opts: { field?: SecretTypeField; append?: boolean }, d: SecretTypeDeps): Promise<SecretTypeResult> {
  const meta = await d.meta(name);
  if (!meta) throw new SecretTypeRefusal(`no secret named ${name}`, "cast vault ls lists the ones you can use");
  if (meta.status !== "ready") throw new SecretTypeRefusal(`${name} is requested and has no value yet`);
  const field = fieldFor(meta.kind, opts.field, name);
  const strict = d.strictSites ?? strictSitesConfigured();
  const first = await d.page.topUrl();
  const top = webOrigin(first) ?? first;

  await d.page.focus();
  // The top frame first: a page that navigated on focus would otherwise read as a field in a foreign frame.
  const afterFocus = await d.page.topUrl();
  if ((webOrigin(afterFocus) ?? afterFocus) !== top) throw new SecretTypeRefusal(`the page moved from ${top} to ${webOrigin(afterFocus) ?? afterFocus} when the field took focus, so nothing is typed`);
  // The document holding the field: the top page, or the cross-origin frame that has focus.
  const frame = (await d.page.probe()).frame === "cross" ? await focusedFrame(d.page) : null;
  // With strict Sites they guard every field, the username included: they say which account, on which site.
  const fieldUrl = frame ? await frame.url() : afterFocus;
  const { origin } = originVerdict(meta, fieldUrl, d.policy, strict);
  if (frame) inAllowlist(first, d.policy);
  const target: SecretTypeDoc = frame ?? { ...d.page, url: d.page.topUrl };
  checkFocus(await target.probe(), origin);

  const secret = await d.read(name, field);
  const text = await valueFor(secret, field, d.otp);

  // Again, right before the insert: the read and a 2FA wait take time a page can use.
  const last = await d.page.topUrl();
  if ((webOrigin(last) ?? last) !== top) throw new SecretTypeRefusal(`the page moved from ${top} to ${webOrigin(last) ?? last} before the value went in, so nothing is typed`);
  const lastField = frame ? await frame.url() : last;
  if (webOrigin(lastField) !== origin) throw new SecretTypeRefusal(`the field's frame moved from ${origin} to ${webOrigin(lastField) ?? (lastField || "nowhere")} before the value went in, so nothing is typed`);
  originVerdict(secret, lastField, d.policy, strict);
  // Focus must still sit inside that frame, seen from the top as well as from the frame.
  if (frame && ((await d.page.probe()).frame !== "cross" || (await d.page.focusedFrame?.())?.id !== frame.id)) {
    throw new SecretTypeRefusal("focus left the frame before the value went in, so nothing is typed");
  }
  checkFocus(await target.probe(), origin);
  if (!opts.append) await target.selectAll();
  await target.insertText(text);
  return { typed: true, name: meta.name, origin, field };
}

/** The cross-origin frame holding focus, or the refusal for a field the browser shows in no frame we can read. */
async function focusedFrame(page: SecretTypePage): Promise<SecretTypeDoc> {
  const frame = page.focusedFrame ? await page.focusedFrame() : null;
  if (!frame) throw new SecretTypeRefusal("the field is inside a cross-origin iframe whose document could not be read, so nothing is typed there");
  return frame;
}

/** A field in a frame still lives on the top page, which answers to the session allowlist. */
function inAllowlist(topUrl: string, session: SitePolicy | null): void {
  const allow = checkUrl(session, topUrl);
  if (!allow.allowed) throw new SecretTypeRefusal(`the page ${webOrigin(topUrl) ?? topUrl} is outside this session's site allowlist: ${allow.reason}`);
}

// ── CDP ─────────────────────────────────────────────────────────────────────

interface FrameNode {
  id: string;
  url: string;
  urlFragment?: string;
  securityOrigin?: string;
}
interface FrameTree {
  frame: FrameNode;
  childFrames?: FrameTree[];
}

/** A frame's URL as the browser knows it; a document whose security origin disagrees with its URL (opaque, sandboxed) is no site. */
function browserUrl(f: FrameNode): string {
  if (f.securityOrigin && webOrigin(f.url) !== f.securityOrigin) return f.securityOrigin === "null" ? "about:blank" : f.securityOrigin;
  return f.url;
}

const treeOf = async (conn: CdpClient, sessionId: string) => (await conn.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId)).frameTree;
const flatten = (t: FrameTree): FrameNode[] => [t.frame, ...(t.childFrames ?? []).flatMap(flatten)];

/**
 * Script in an isolated world of one frame (found by `frame` each call), made
 * once and made again if the frame navigated.
 */
function frameWorld(conn: CdpClient, sessionId: string, frame: () => Promise<FrameNode | undefined>) {
  let world: { frameId: string; contextId: number } | null = null;
  const run = async (expression: string, retried = false, object = false): Promise<any> => {
    const f = await frame();
    if (!f) throw new SecretTypeRefusal("the field's frame is gone from the page, so nothing is typed");
    if (!world || world.frameId !== f.id) {
      const { executionContextId } = await conn.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: f.id, worldName: "cast-secret-type" }, sessionId);
      world = { frameId: f.id, contextId: executionContextId };
    }
    const ev = async () => conn.send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>(
      "Runtime.evaluate", { expression, contextId: world!.contextId, returnByValue: !object }, sessionId,
    );
    let res;
    try {
      res = await ev();
    } catch (err) {
      // The context went with a navigation: make a fresh world, once.
      world = null;
      if (retried) throw err;
      return run(expression, true, object);
    }
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || "the page probe failed");
    return object ? res.result : res.result.value;
  };
  return run;
}

/** The frame element focus passes through out of this document's reach (a cross-origin iframe), or null. */
const FOCUS_OWNER = `(() => {
  let el = document.activeElement;
  while (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
    let inner = null;
    try { inner = el.contentDocument; } catch (e) {}
    if (!inner) return el;
    el = inner.activeElement;
  }
  return null;
})()`;

type World = ReturnType<typeof frameWorld>;

/**
 * The id of the cross-origin frame focus passes into from this document, read
 * the way the browser records it: the focused frame element, and its frame id
 * from the DOM agent. Not document.hasFocus(), which Chrome leaves false in an
 * out-of-process frame focused by DOM.focus until the first input reaches it.
 */
async function focusOwner(conn: CdpClient, sessionId: string, run: World): Promise<string | null> {
  const obj = (await run(FOCUS_OWNER, false, true)) as { objectId?: string } | undefined;
  if (!obj?.objectId) return null;
  const { node } = await conn.send<{ node: { frameId?: string } }>("DOM.describeNode", { objectId: obj.objectId }, sessionId);
  return node.frameId ?? null;
}

interface FrameDoc extends SecretTypeDoc {
  id: string;
  frameId: string;
  focusOwner(): Promise<string | null>;
}

/**
 * Every cross-origin frame of the tab, each with a world of its own: frames in
 * the tab's renderer through the tab's session, out-of-process ones through
 * their child sessions (oopif.ts).
 */
async function crossFrames(conn: CdpClient, sessionId: string): Promise<FrameDoc[]> {
  const docs: FrameDoc[] = [];
  const add = (sid: string, frameId: string) => {
    const frame = async () => flatten(await treeOf(conn, sid)).find((f) => f.id === frameId);
    const run = frameWorld(conn, sid, frame);
    docs.push({
      id: `${sid}|${frameId}`,
      frameId,
      focusOwner: () => focusOwner(conn, sid, run),
      url: async () => {
        const f = await frame().catch(() => undefined);
        return f ? browserUrl(f) : "";
      },
      probe: async () => (await run(FOCUS_PROBE)) as FocusProbe,
      selectAll: async () => void (await run(SELECT_FOCUSED)),
      insertText: async (text) => void (await conn.send("Input.insertText", { text }, sid)),
    });
  };
  const top = await treeOf(conn, sessionId);
  const children = await childFrames({ conn, sessionId, targetId: "" }).catch(() => []);
  const remote = new Set(children.map((c) => c.targetId));
  // An out-of-process frame shows in the tab's tree too, but only its own session can run script in it.
  for (const f of flatten(top).slice(1)) if (!remote.has(f.id)) add(sessionId, f.id);
  for (const c of children) {
    const own = await treeOf(conn, c.sessionId).catch(() => null);
    if (own) for (const f of flatten(own)) add(c.sessionId, f.id);
  }
  return docs;
}

interface DomNode {
  nodeId: number;
  nodeName: string;
  frameId?: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

/** One document's matches for a selector: the session it lives in and its first matching node. */
export interface SelectorHit {
  sessionId: string;
  nodeId: number;
  /** The document's URL (a frame's, or the top page's). */
  url: string;
  top: boolean;
}

/**
 * Which match a selector focuses: the top document's when it has one (what
 * `document.querySelector` always meant), else the one frame that has a match.
 * Matches in several frames, or none while some frame could not be read, are
 * refused rather than guessed at.
 */
export function pickSelectorHit(target: string, hits: SelectorHit[], unreachable: string[]): SelectorHit {
  const top = hits.find((h) => h.top);
  if (top) return top;
  if (hits.length === 1) return hits[0];
  const host = (u: string) => webOrigin(u) ?? (u || "blank");
  if (hits.length > 1) {
    throw new SecretTypeRefusal(
      `${target} matches in ${hits.length} frames (${hits.map((h) => host(h.url)).join(", ")}), so nothing is typed`,
      "Point it at one field: its ref from `cast browser snapshot`",
    );
  }
  if (unreachable.length) {
    throw new SecretTypeRefusal(
      `nothing on the page matches ${target}, and ${unreachable.length} cross-origin frame${unreachable.length > 1 ? "s" : ""} (${unreachable.map(host).join(", ")}) could not be searched`,
      "The Codecast Chrome extension is too old to reach cross-origin frames: `cast browser extension status` says which version is connected; update it, then try again",
    );
  }
  throw new SecretTypeRefusal(`nothing on the page matches ${target}`);
}

/**
 * Where `selector` matches in every document of the tab: the top page and its
 * same-process frames through the tab's session, each cross-origin frame
 * through its own child session (oopif.ts). Browser-side DOM queries, which a
 * page cannot patch. `unreachable` names the frames whose document no session
 * holds (an extension too old for child sessions).
 */
export async function findSelector(conn: CdpClient, sessionId: string, selector: string): Promise<{ hits: SelectorHit[]; unreachable: string[] }> {
  const children = await childFrames({ conn, sessionId, targetId: "" }).catch(() => []);
  const tree = await treeOf(conn, sessionId);
  const urls = new Map(flatten(tree).map((f) => [f.id, browserUrl(f)]));
  const hits: SelectorHit[] = [];
  const remote: Array<{ frameId: string; src: string }> = [];
  const search = async (sid: string, topUrl: string, isTop: boolean) => {
    const { root } = await conn.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, sid);
    const docs: Array<{ node: DomNode; url: string; top: boolean }> = [{ node: root, url: topUrl, top: isTop }];
    const walk = (n: DomNode) => {
      if (n.contentDocument) {
        docs.push({ node: n.contentDocument, url: (n.frameId && urls.get(n.frameId)) || "", top: false });
        walk(n.contentDocument);
      } else if ((n.nodeName === "IFRAME" || n.nodeName === "FRAME") && n.frameId) {
        const a = n.attributes ?? [];
        const i = a.findIndex((v, k) => k % 2 === 0 && v === "src");
        remote.push({ frameId: n.frameId, src: i >= 0 ? a[i + 1] ?? "" : "" });
      }
      for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c);
    };
    walk(root);
    for (const d of docs) {
      const { nodeId } = await conn.send<{ nodeId: number }>("DOM.querySelector", { nodeId: d.node.nodeId, selector }, sid).catch(() => ({ nodeId: 0 }));
      if (nodeId) hits.push({ sessionId: sid, nodeId, url: d.url, top: d.top });
    }
  };
  await search(sessionId, browserUrl(tree.frame), true);
  for (const c of children) await search(c.sessionId, urls.get(c.targetId) ?? c.url, false).catch(() => {});
  const reached = new Set(children.map((c) => c.targetId));
  return { hits, unreachable: remote.filter((r) => !reached.has(r.frameId)).map((r) => urls.get(r.frameId) || r.src) };
}

/**
 * SecretTypePage over a CDP session on the tab. `focus` is the caller's
 * (the engine resolves a ref; a CSS selector is focused here when it passes
 * none, in whichever document of the tab it matches: findSelector). The probe
 * and the select run in an isolated world of the top frame, or of the
 * cross-origin frame that holds focus.
 */
export function cdpSecretPage(conn: CdpClient, sessionId: string, target: string, focus?: () => Promise<void>): SecretTypePage {
  const run = frameWorld(conn, sessionId, async () => (await treeOf(conn, sessionId)).frame);
  return {
    topUrl: async () => browserUrl((await treeOf(conn, sessionId)).frame),
    focus: focus ?? (async () => {
      const { hits, unreachable } = await findSelector(conn, sessionId, target);
      const hit = pickSelectorHit(target, hits, unreachable);
      await conn.send("DOM.focus", { nodeId: hit.nodeId }, hit.sessionId);
    }),
    probe: async () => (await run(FOCUS_PROBE)) as FocusProbe,
    selectAll: async () => void (await run(SELECT_FOCUSED)),
    insertText: async (text) => void (await conn.send("Input.insertText", { text }, sessionId)),
    focusedFrame: async () => {
      // Follow focus down from the top, one cross-origin frame at a time, to the document holding the field.
      const docs = await crossFrames(conn, sessionId);
      let owner = await focusOwner(conn, sessionId, run).catch(() => null);
      for (let hops = 0; owner && hops < 8; hops++) {
        const doc = docs.find((d) => d.frameId === owner);
        const p = doc && (await doc.probe().catch(() => null));
        if (!doc || !p) return null;
        if (p.frame !== "cross") return p.editable ? doc : null;
        owner = await doc.focusOwner().catch(() => null);
      }
      return null;
    },
  };
}

// ── The verb ────────────────────────────────────────────────────────────────

/** `cast browser type-secret <target> <secret>`. */
export function registerTypeSecretCommand(br: Command, deps: PublishDeps): void {
  targetFlags(br.command("type-secret <target> <secret>"))
    .description("Type a Vault secret into a field without seeing it, on any https page (target: #e12 ref or CSS selector)")
    .option("--field <field>", `Which value: ${SECRET_TYPE_FIELDS.join(", ")} (default: a key's value, a login's password)`)
    .option("--append", "Insert at the caret instead of replacing what the field holds")
    .option("--why <text>", "The task, as a verb phrase; an Ask first secret shows it to the person who approves")
    .option("--json", "Print {typed, name, origin, field}")
    .addHelpText(
      "after",
      `
The value goes from the Vault into the page and nowhere else: not to stdout,
logs or files. It is typed on any https page (or loopback) inside this
session's site allowlist, the origin read from the browser's frame tree; for
a field inside a cross-origin iframe that is the frame's own origin. With
cast config vault_sites strict, it is typed only on the secret's Sites (set
when it was stored: cast vault add <name> --site <host>, or on the Vault
page). A page or frame that moved to another origin before the insert is
refused.

  cast browser type-secret #e14 acme-login                 # the password
  cast browser type-secret '#email' acme-login --field username
  cast browser type-secret #e20 acme-login --field otp     # the current 2FA code`,
    )
    .action(async (target: string, name: string, o: TargetChoice & { field?: string; append?: boolean; why?: string; json?: boolean }) => {
      if (o.field && !(SECRET_TYPE_FIELDS as readonly string[]).includes(o.field)) fail(`--field takes ${SECRET_TYPE_FIELDS.join(", ")}`);
      let tab: SessionTab | null = null;
      try {
        tab = await openSessionTab(o, deps);
        const res = await typeSecret(name, { field: o.field as SecretTypeField | undefined, append: o.append }, {
          ...vaultReads(deps, o.why),
          policy: loadSitePolicy(),
          page: secretPageFor(tab, target),
        });
        if (o.json) console.log(JSON.stringify(res));
        else console.log(typedLine(res));
      } catch (err) {
        fail(refusalText(err));
      } finally {
        tab?.conn.close();
      }
    });
}

/** The page typeSecret drives for `target` on a session tab: a snapshot ref is focused by the driver that made it, a CSS selector here. */
export function secretPageFor(tab: SessionTab, target: string): SecretTypePage {
  const ref = /^[#@]?e\d+$/i.test(target) ? `#${target.replace(/^[#@]/, "")}` : null;
  return cdpSecretPage(tab.conn, tab.sessionId, target, ref ? () => tab.focusRef(ref) : undefined);
}

/** typeSecret's Vault reads for this session; `why` words an Ask first question. */
export function vaultReads(deps: PublishDeps, why?: string): Pick<SecretTypeDeps, "meta" | "read"> {
  const metas = metasOnce(deps);
  return {
    meta: async (n) => (await metas()).find((m) => m.name === n || m.short_id === n) ?? null,
    read: async (n, field) => (await readSecrets(deps, [n], field === "otp" ? "otp" : "get", why))[0],
  };
}

/** What a typed Vault value reports: its name and field, never the value. */
export function typedLine(res: SecretTypeResult): string {
  return `${fmt.success(icons.check)} typed ${res.name} (${res.field}) on ${res.origin}`;
}

/** A failure as one line plus its hint; a refusal says nothing was typed. */
export function refusalText(err: unknown): string {
  const hint = (err as { hint?: string }).hint;
  return `${(err as Error).message}${err instanceof SecretTypeRefusal ? ". Nothing was typed" : ""}${hint ? `\n  ${hint}` : ""}`;
}
