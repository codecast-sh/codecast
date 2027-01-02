// Fixtures for the gh reader tests: GitHub's GraphQL answer for a pull request, with made-up people and no tokens.

import type { GhResult, RunGh } from "./watchedPr.js";

export const T0 = Date.parse("2026-12-01T10:00:00Z");
export const iso = (offsetMin: number) => new Date(T0 + offsetMin * 60_000).toISOString();

const person = (login: string, id: number, type = "User") => ({ login, __typename: type, databaseId: id });

export const comment = (id: number, minute: number, over: Record<string, unknown> = {}) => ({
  databaseId: id, createdAt: iso(minute), lastEditedAt: null, url: `https://github.example/c/${id}`,
  body: `comment ${id}`, authorAssociation: "MEMBER", author: person("ada", 11), ...over,
});

export const review = (id: number, minute: number, over: Record<string, unknown> = {}) => ({
  databaseId: id, state: "COMMENTED", submittedAt: iso(minute), lastEditedAt: null, url: `https://github.example/r/${id}`,
  body: "", authorAssociation: "COLLABORATOR", author: person("bo", 12), comments: { pageInfo: { hasNextPage: false }, nodes: [] }, ...over,
});

export const lineComment = (id: number, minute: number, over: Record<string, unknown> = {}) => ({
  ...comment(id, minute), path: "src/a.ts", line: 7, originalLine: 7, replyTo: null, ...over,
});

export function pullRequest(over: Record<string, unknown> = {}) {
  return {
    title: "Add the thing", state: "OPEN", isDraft: false, merged: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    reviewDecision: null, headRefName: "feat/thing", baseRefName: "main", headRefOid: "abc123", createdAt: iso(-600), updatedAt: iso(0),
    author: person("cy", 13),
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
      { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example/1", startedAt: iso(-5), completedAt: iso(-3), databaseId: 99 },
    ] } } } }] },
    comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] as unknown[] },
    reviews: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] as unknown[] },
    ...over,
  };
}

export const rate = { remaining: 4900, resetAt: iso(40) };

/** gh's answer to one request: aliases p0, p1... hold a pull request or null. */
export const answer = (prs: Array<ReturnType<typeof pullRequest> | null>, errors?: unknown[]): GhResult => ({
  code: errors ? 1 : 0,
  stdout: JSON.stringify({ data: { rateLimit: rate, ...Object.fromEntries(prs.map((p, i) => [`p${i}`, { pullRequest: p }])) }, ...(errors ? { errors } : {}) }),
  stderr: "",
});

/** A gh that answers from a queue (the last answer repeats) and keeps what it was asked. */
export function fakeGh(...queue: GhResult[]): { run: RunGh; calls: Array<{ args: string[]; stdin: string }>; replace: (...next: GhResult[]) => void } {
  const calls: Array<{ args: string[]; stdin: string }> = [];
  const run: RunGh = async (args, stdin) => {
    calls.push({ args, stdin: structuredClone(stdin) });
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    if (!next) throw new Error("fakeGh was asked and has no answer left");
    return next;
  };
  return { run, calls, replace: (...next) => { queue.splice(0, queue.length, ...next); } };
}
