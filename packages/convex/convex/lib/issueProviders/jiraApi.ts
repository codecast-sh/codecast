// The Jira Cloud REST API (v3), as far as issue sync uses it
// (docs/architecture/issue-sync.md S14).
//
// A connection is the address a person typed (their site, such as
// `https://acme.atlassian.net`), the account email and an API token. Every call
// goes through `endpointRequest` with the connection's endpoint and both
// secrets named, so the outbound guard runs on each request (https only, no
// private address unless the operator listed it, no redirect) and the address,
// the header values, the token and its Basic form are scrubbed out of anything
// thrown. This module has no other way onto the network. A leaf: no Convex
// imports.
//
// Auth is `Authorization: Basic base64(email:api-token)`. The path is under
// `/rest/api/3` on the site. A rate limit answers 429 with `Retry-After` in
// seconds: a wait that short is waited out once, a longer one is thrown with
// the wait named so the sync says when it will try again.
//
// Shapes are the public OpenAPI description Atlassian publishes:
// https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json

import { endpointRequest, scrubEndpoint, type EndpointRequest } from "../issueEndpoint";
import { parseRetryAfter } from "./kaneoApi";
import type { JiraTransition } from "./jiraMapping";
import type { ProviderConn } from "./types";

/** Test seams: the transport the guard uses, and the wait. Production passes none. */
export type JiraIo = Pick<EndpointRequest, "fetch" | "resolve" | "policy"> & { sleep?: (ms: number) => Promise<void> };

/** A call Jira answered with an error. The status is in the message, so the engine's auth test sees a 401 or 403. */
export class JiraApiError extends Error {
  constructor(message: string, readonly status: number, /** How long the answer said to wait (`Retry-After`), when it said and it could be read. */ readonly retryAfterMs?: number) {
    super(message);
    this.name = "JiraApiError";
  }
}

const MAX_ERROR_BODY_CHARS = 200;
const MAX_RETRY_AFTER_CHARS = 12;
/** A page of 50 issues with their comments and descriptions stays far under this; a larger answer is not Jira's. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** A rate limit that clears within this is waited out once inside the call. */
const MAX_INLINE_WAIT_MS = 5_000;
const MAX_LABEL_CHARS = 80;
export const SEARCH_PAGE = 50;
export const COMMENT_PAGE = 100;

/** An id or a key as one path segment: never a slash, a query, `.` or `..`. */
function seg(id: string): string {
  if (id === "" || id === "." || id === "..") throw new JiraApiError("Jira gave an id that cannot be put in a path", 0);
  return encodeURIComponent(id);
}

function base64(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

const basic = (conn: ProviderConn) => `Basic ${base64(`${conn.user ?? ""}:${conn.token}`)}`;

/** Everything of the credential that can show up in text: the token, and the pair as it is sent. */
const secretsOf = (conn: ProviderConn) => [conn.token, basic(conn).slice(6), basic(conn)];

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new JiraApiError(`The address answered with more than ${max / 1024 / 1024} MiB, which is not Jira's API`, res.status);
  }
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      await reader.cancel().catch(() => {});
      throw new JiraApiError(`The address answered with more than ${max / 1024 / 1024} MiB, which is not Jira's API`, res.status);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** What an error body says, scrubbed whole before anything is cut so a cut splits no secret. */
function detailOf(text: string, conn: ProviderConn): string {
  const scrub = (value: string) => scrubEndpoint(value, conn.endpoint, secretsOf(conn));
  let detail = scrub(text);
  try {
    const parsed = JSON.parse(text);
    const messages = [...(Array.isArray(parsed?.errorMessages) ? parsed.errorMessages : []), ...Object.values(parsed?.errors ?? {})];
    if (messages.length > 0) detail = scrub(messages.map(String).join("; "));
    else if (typeof parsed?.message === "string") detail = scrub(parsed.message);
  } catch {
    // Not JSON: the whole body stands.
  }
  return detail.replace(/\s+/g, " ").slice(0, MAX_ERROR_BODY_CHARS);
}

async function call<T>(conn: ProviderConn, method: string, path: string, body: unknown, io: JiraIo, retried = false): Promise<T> {
  if (!conn.endpoint?.base_url) throw new JiraApiError("Jira has no base URL: reconnect Jira with the address of your site", 0);
  const headers: Record<string, string> = { Authorization: basic(conn), Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await endpointRequest({
    defaultBase: "",
    endpoint: conn.endpoint,
    path: `/rest/api/3${path}`,
    init: { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
    secrets: secretsOf(conn),
    fetch: io.fetch,
    resolve: io.resolve,
    policy: io.policy,
  });
  const text = await readCapped(res, MAX_RESPONSE_BYTES);
  if (!res.ok) {
    const wait = parseRetryAfter(res.headers.get("retry-after"));
    // A 429 was not processed, so any call may try again. A 503 may have been, so only a read does.
    const again = res.status === 429 || (res.status === 503 && method === "GET");
    if (again && !retried && wait !== undefined && wait <= MAX_INLINE_WAIT_MS) {
      await (io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(Math.max(wait, 200));
      return call<T>(conn, method, path, body, io, true);
    }
    const scrub = (value: string) => scrubEndpoint(value, conn.endpoint, secretsOf(conn));
    const hint = res.status === 429 ? ` (retry in ${scrub(res.headers.get("retry-after") ?? "").slice(0, MAX_RETRY_AFTER_CHARS) || "a minute"}s)` : "";
    const detail = detailOf(text, conn);
    throw new JiraApiError(scrub(`Jira answered ${res.status} to ${method} ${path.split("?")[0]}${hint}${detail ? `: ${detail}` : ""}`), res.status, wait);
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // A login page or a proxy's page answered 200: not Jira's API.
    throw new JiraApiError("The address did not answer like Jira's API (not JSON): check the base URL", res.status);
  }
}

/** Remote text that is stored and shown to teammates (a project name): scrubbed whole, then cut. */
export function safeLabel(conn: ProviderConn, text: string): string {
  const label = scrubEndpoint(text, conn.endpoint, secretsOf(conn));
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 3)}...` : label;
}

export type JiraSearch = { issues: any[]; nextPageToken?: string; isLast?: boolean };

/** One page of the enhanced JQL search (`/search/jql`, the one that pages by token). */
export const searchIssues = async (conn: ProviderConn, jql: string, fields: readonly string[], nextPageToken?: string, io: JiraIo = {}) =>
  call<JiraSearch>(conn, "POST", "/search/jql", { jql, fields, maxResults: SEARCH_PAGE, ...(nextPageToken ? { nextPageToken } : {}) }, io);

export const getIssue = async (conn: ProviderConn, idOrKey: string, fields: readonly string[], io: JiraIo = {}) =>
  call<any>(conn, "GET", `/issue/${seg(idOrKey)}?fields=${fields.join(",")}`, undefined, io);

export type JiraComments = { comments: any[]; total: number; startAt: number; maxResults: number };

export const listComments = async (conn: ProviderConn, idOrKey: string, startAt: number, io: JiraIo = {}) =>
  call<JiraComments>(conn, "GET", `/issue/${seg(idOrKey)}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE}&orderBy=created`, undefined, io);

/**
 * A comment on a service project is visible to the customer unless the property below says it is internal.
 * What we post is the team's notes, so it goes as internal where the project has the distinction, and the
 * property is ignored where it has none.
 */
export const createComment = async (conn: ProviderConn, idOrKey: string, body: unknown, io: JiraIo = {}) =>
  call<any>(conn, "POST", `/issue/${seg(idOrKey)}/comment`, { body, properties: [{ key: "sd.public.comment", value: { internal: true } }] }, io);

export const updateIssue = async (conn: ProviderConn, idOrKey: string, fields: Record<string, unknown>, io: JiraIo = {}, update?: Record<string, unknown>) =>
  call<void>(conn, "PUT", `/issue/${seg(idOrKey)}`, update ? { fields, update } : { fields }, io);

export const assignIssue = async (conn: ProviderConn, idOrKey: string, accountId: string | null, io: JiraIo = {}) =>
  call<void>(conn, "PUT", `/issue/${seg(idOrKey)}/assignee`, { accountId }, io);

/** The transitions the workflow offers from the issue's status now, with the fields their screens ask for. */
export async function listTransitions(conn: ProviderConn, idOrKey: string, io: JiraIo = {}): Promise<JiraTransition[]> {
  const res = await call<{ transitions?: JiraTransition[] }>(conn, "GET", `/issue/${seg(idOrKey)}/transitions?expand=transitions.fields`, undefined, io);
  return Array.isArray(res?.transitions) ? res.transitions : [];
}

export const doTransition = async (conn: ProviderConn, idOrKey: string, transitionId: string, io: JiraIo = {}) =>
  call<void>(conn, "POST", `/issue/${seg(idOrKey)}/transitions`, { transition: { id: transitionId } }, io);

/** Users the issue (by its id) can be assigned to whose name or email matches `query`. */
export const searchAssignable = async (conn: ProviderConn, issueId: string, query: string, io: JiraIo = {}) =>
  call<any[]>(conn, "GET", `/user/assignable/search?issueId=${encodeURIComponent(issueId)}&query=${encodeURIComponent(query)}&maxResults=10`, undefined, io);

/** The same, before an issue exists: whom the project's issues can be assigned to. */
export const searchAssignableInProject = async (conn: ProviderConn, projectId: string, query: string, io: JiraIo = {}) =>
  call<any[]>(conn, "GET", `/user/assignable/search?project=${encodeURIComponent(projectId)}&query=${encodeURIComponent(query)}&maxResults=10`, undefined, io);

export const getProject = async (conn: ProviderConn, idOrKey: string, io: JiraIo = {}) =>
  call<any>(conn, "GET", `/project/${seg(idOrKey)}`, undefined, io);

export const listProjects = async (conn: ProviderConn, startAt: number, io: JiraIo = {}) =>
  call<{ values?: any[]; isLast?: boolean; startAt?: number; total?: number }>(conn, "GET", `/project/search?startAt=${startAt}&maxResults=50&orderBy=name`, undefined, io);

/**
 * Who the credential is: an authenticated answer, with an account. Jira answers a token it no longer knows as
 * if nobody had signed in (a search with such a token is reported to answer 200 and an empty list), so an
 * answer with no account is a dead token like a 401 is.
 */
export async function myself(conn: ProviderConn, io: JiraIo = {}): Promise<{ accountId: string }> {
  const me = await call<any>(conn, "GET", "/myself", undefined, io);
  if (!me || typeof me !== "object" || typeof me.accountId !== "string" || !me.accountId) {
    throw new JiraApiError("Jira answered 401: it does not know this token any more, reconnect Jira", 401);
  }
  return me;
}

export const createIssue = async (conn: ProviderConn, fields: Record<string, unknown>, io: JiraIo = {}) =>
  call<{ id: string; key: string }>(conn, "POST", "/issue", { fields }, io);

/**
 * The one call that proves an address, an email and a token reach a Jira Cloud
 * site: who the token is. The answer's shape is the proof, since a login page
 * or a proxy answers 200 to anything. Every message is safe to show.
 */
export async function validateJira(conn: ProviderConn, io: JiraIo = {}): Promise<{ ok: true; label: string; account_id: string } | { ok: false; error: string }> {
  try {
    const me = await call<any>(conn, "GET", "/myself", undefined, io);
    if (!me || typeof me !== "object" || typeof me.accountId !== "string") return { ok: false, error: "That address did not answer like Jira Cloud: check the base URL" };
    return { ok: true, label: safeLabel(conn, String(me.displayName ?? me.emailAddress ?? conn.user ?? "Jira")), account_id: me.accountId };
  } catch (error) {
    if (error instanceof JiraApiError && (error.status === 401 || error.status === 403)) return { ok: false, error: `Jira refused the email and token (${error.status})` };
    return { ok: false, error: error instanceof Error ? error.message : "Could not reach Jira" };
  }
}
