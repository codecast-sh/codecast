// The Kaneo REST API, as far as issue sync uses it (docs/architecture/issue-sync.md S13).
//
// Kaneo is self-hosted: there is no default host, only the address a person
// typed when they connected. So every call goes through `endpointRequest` with
// the connection's endpoint and the token named as a secret, which runs the
// outbound guard on each request (https only, no private address unless the
// operator listed it, no redirect) and scrubs the address, the header values
// and the token out of any error. This module holds no other way to reach the
// network. A leaf: no Convex imports.
//
// Auth is `Authorization: Bearer <api key>` (an API key from the person's
// account settings in Kaneo). The API lives under `/api` on the host Kaneo is
// opened at, so the base URL a person types is that address and `/api` is added
// here. A key is limited to 100 requests a minute, which is why a pull keeps a
// budget for the per-task calls (kaneo.ts).

import { endpointRequest, scrubEndpoint, type EndpointRequest } from "../issueEndpoint";
import type { ProviderConn } from "./types";

/** Test seams: the transport the guard uses. Production passes none. */
export type KaneoIo = Pick<EndpointRequest, "fetch" | "resolve" | "policy">;

/** A call Kaneo answered with an error. The status is in the message, so the engine's auth test sees a 401 or 403. */
export class KaneoApiError extends Error {
  constructor(message: string, readonly status: number, /** How long the answer said to wait (`Retry-After`), when it said and it could be read. */ readonly retryAfterMs?: number) {
    super(message);
    this.name = "KaneoApiError";
  }
}

/** `Retry-After` is a number of seconds or an HTTP date. Anything else says nothing. */
export function parseRetryAfter(header: string | null | undefined, now: number = Date.now()): number | undefined {
  const value = (header ?? "").trim();
  if (/^\d{1,9}(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const at = /^[A-Za-z]{3},/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export type KaneoWorkspace = { id: string; name: string; slug?: string };
export type KaneoProject = { id: string; name: string; slug: string; workspaceId: string; archivedAt?: string | null };
export type KaneoColumn = { id: string; name: string; slug: string; position: number; isFinal: boolean };
export type KaneoMember = { id: string; name: string; email: string };

const PAGE_SIZE = 100;
const MAX_ERROR_BODY_CHARS = 200;
const MAX_RETRY_AFTER_CHARS = 12;
/** A board page holds up to 100 tasks of up to 64 KiB of description each (about 6.5 MiB); an answer past this is not Kaneo's. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** What a connection's label may hold: it is shown on the card and read by every teammate. */
const MAX_LABEL_CHARS = 80;

/**
 * An id from Kaneo as a path segment: never trusted to hold a slash or a
 * query, and never `.` or `..`, which encodeURIComponent leaves alone and a
 * server would resolve as a step up the path.
 */
function seg(id: string): string {
  if (id === "" || id === "." || id === "..") throw new KaneoApiError("Kaneo gave an id that cannot be put in a path", 0);
  return encodeURIComponent(id);
}

/** The body as text, read up to a cap so an address that is not Kaneo cannot hand back an endless one. */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new KaneoApiError(`The address answered with more than ${max / 1024 / 1024} MiB, which is not Kaneo's API`, res.status);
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
      throw new KaneoApiError(`The address answered with more than ${max / 1024 / 1024} MiB, which is not Kaneo's API`, res.status);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function call<T>(conn: ProviderConn, method: string, path: string, body: unknown, io: KaneoIo): Promise<T> {
  if (!conn.endpoint?.base_url) throw new KaneoApiError("Kaneo has no base URL: reconnect Kaneo with the address it is opened at", 0);
  const headers: Record<string, string> = { Authorization: `Bearer ${conn.token}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await endpointRequest({
    defaultBase: "",
    endpoint: conn.endpoint,
    path: `/api${path}`,
    init: { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
    secrets: [conn.token],
    ...io,
  });
  const text = await readCapped(res, MAX_RESPONSE_BYTES);
  if (!res.ok) {
    // A Kaneo error is `{ error | message, code }`. A server may echo a request
    // back in it: the key, the address and the header values come out. The scrub
    // matches whole values, so it runs on the whole text before anything is cut,
    // and a cut can then split nothing.
    const scrub = (value: string) => scrubEndpoint(value, conn.endpoint, [conn.token]);
    let detail = scrub(text);
    try {
      const parsed = JSON.parse(text);
      detail = scrub(String(parsed?.message ?? parsed?.error ?? parsed?.code ?? detail));
    } catch {
      // Not JSON: the whole body stands.
    }
    detail = detail.slice(0, MAX_ERROR_BODY_CHARS);
    const wait = res.status === 429 ? ` (retry in ${scrub(res.headers.get("retry-after") ?? "").slice(0, MAX_RETRY_AFTER_CHARS) || "a minute"}s)` : "";
    const message = `Kaneo answered ${res.status} to ${method} ${path.split("?")[0]}${wait}${detail ? `: ${detail}` : ""}`;
    throw new KaneoApiError(scrubEndpoint(message, conn.endpoint, [conn.token]), res.status, parseRetryAfter(res.headers.get("retry-after")));
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // A login page or a proxy's page answered 200: not Kaneo's API.
    throw new KaneoApiError("The address did not answer like Kaneo's API (not JSON): check the base URL", res.status);
  }
}

export const listWorkspaces = async (conn: ProviderConn, io: KaneoIo = {}) =>
  call<KaneoWorkspace[]>(conn, "GET", "/workspace", undefined, io);

export const listProjects = async (conn: ProviderConn, workspaceId: string, io: KaneoIo = {}) =>
  call<KaneoProject[]>(conn, "GET", `/project?workspaceId=${seg(workspaceId)}`, undefined, io);

export const getProject = async (conn: ProviderConn, projectId: string, io: KaneoIo = {}) =>
  call<KaneoProject>(conn, "GET", `/project/${seg(projectId)}`, undefined, io);

export const listColumns = async (conn: ProviderConn, projectId: string, io: KaneoIo = {}) =>
  call<KaneoColumn[]>(conn, "GET", `/column/${seg(projectId)}`, undefined, io);

export const listMembers = async (conn: ProviderConn, workspaceId: string, io: KaneoIo = {}) =>
  call<KaneoMember[]>(conn, "GET", `/workspace/${seg(workspaceId)}/members`, undefined, io);

/** One page of a project's board: its columns with their tasks, plus the planned and archived buckets. */
export type KaneoBoard = {
  data: {
    id: string;
    name: string;
    slug: string;
    workspaceId: string;
    columns: Array<{ slug: string; name: string; isFinal: boolean; tasks: any[] }>;
    archivedTasks: any[];
    plannedTasks: any[];
  };
  pagination: { page: number; totalPages: number; total?: number };
};

export const listBoardPage = async (conn: ProviderConn, projectId: string, page: number, io: KaneoIo = {}) =>
  call<KaneoBoard>(conn, "GET", `/task/tasks/${seg(projectId)}?page=${page}&limit=${PAGE_SIZE}`, undefined, io);

export const getTask = async (conn: ProviderConn, taskId: string, io: KaneoIo = {}) =>
  call<any>(conn, "GET", `/task/${seg(taskId)}`, undefined, io);

/**
 * What a look at one task found. Only a 404 says Kaneo holds no such task: an
 * empty body, a null or anything that is not a task with an id is a broken
 * answer (a proxy, a half-started server), and a task is never taken for gone
 * or moved because of one. Any other failure throws.
 */
export type TaskLook = { found: "task"; raw: any } | { found: "none" } | { found: "unreadable" };

export async function lookAtTask(conn: ProviderConn, taskId: string, io: KaneoIo = {}): Promise<TaskLook> {
  try {
    const raw = await getTask(conn, taskId, io);
    return raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.id === "string" && raw.id !== "" ? { found: "task", raw } : { found: "unreadable" };
  } catch (error) {
    if (error instanceof KaneoApiError && error.status === 404) return { found: "none" };
    throw error;
  }
}

/** Remote text that is stored and shown to teammates (a name, a label): scrubbed whole, then cut. */
export function safeLabel(conn: ProviderConn, text: string): string {
  const label = scrubEndpoint(text, conn.endpoint, [conn.token]);
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 3)}...` : label;
}

export type KaneoTaskPatch = {
  title?: string;
  description?: string;
  status?: string;
  priority?: string;
  userId?: string | null;
};

export const patchTask = async (conn: ProviderConn, taskId: string, patch: KaneoTaskPatch, io: KaneoIo = {}) =>
  call<any>(conn, "PATCH", `/task/${seg(taskId)}`, patch, io);

export type KaneoNewTask = { title: string; description: string; priority: string; status: string; userId?: string };

export const createTask = async (conn: ProviderConn, projectId: string, task: KaneoNewTask, io: KaneoIo = {}) =>
  call<any>(conn, "POST", `/task/${seg(projectId)}`, task, io);

export const listComments = async (conn: ProviderConn, taskId: string, io: KaneoIo = {}) =>
  call<any[]>(conn, "GET", `/comment/${seg(taskId)}`, undefined, io);

export const createComment = async (conn: ProviderConn, taskId: string, content: string, io: KaneoIo = {}) =>
  call<any>(conn, "POST", `/comment/${seg(taskId)}`, { content }, io);

/**
 * The one call that proves a pasted key and base URL reach a Kaneo: the
 * workspaces the key can see. The answer's shape is the proof, since a login
 * page or a proxy answers 200 to anything. Every message is safe to show.
 */
export async function validateKaneoKey(conn: ProviderConn, io: KaneoIo = {}): Promise<{ ok: true; label: string; account_id: string } | { ok: false; error: string }> {
  try {
    const workspaces = await listWorkspaces(conn, io);
    if (!Array.isArray(workspaces)) return { ok: false, error: "That address did not answer like Kaneo: check the base URL" };
    if (workspaces.length === 0) return { ok: false, error: "That key can see no Kaneo workspace" };
    const names = workspaces.slice(0, 3).map((w) => String(w?.name ?? "")).join(", ") + (workspaces.length > 3 ? ` and ${workspaces.length - 3} more` : "");
    return { ok: true, label: safeLabel(conn, names), account_id: String(workspaces[0].id) };
  } catch (error) {
    if (error instanceof KaneoApiError && (error.status === 401 || error.status === 403)) return { ok: false, error: `Kaneo refused the key (${error.status})` };
    return { ok: false, error: error instanceof Error ? error.message : "Could not reach Kaneo" };
  }
}
