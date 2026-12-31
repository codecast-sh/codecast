// Loaded into the Convex CLI (NODE_OPTIONS --require) by both push paths, deploy.sh and gated-push.ts.
//
// A push sends this tree's code with /api/deploy2/start_push and puts it live with /api/deploy2/finish_push. This adds
// one header to those two requests, so the proxy in front of the backend can tell a push made with the checks of today's
// scripts from one by a dev watcher or a checkout from before them, or by a bare `convex deploy` (ct-120178). The CLI
// has no option for a header, but sends everything through node's fetch, which it takes as it finds it when it starts.
//
// The header is a marker against old tools and no secret: it stands here for anyone to read, and proves nothing about
// who sends it. What lets a push in is the admin key.
const HEADER = "X-Codecast-Push";
const PUSHES = new Set(["/api/deploy2/start_push", "/api/deploy2/finish_push"]);

const send = globalThis.fetch;
if (typeof send !== "function") throw new Error("this node has no fetch to add the push header to (node 18 or newer has)");

globalThis.fetch = function fetch(resource, init) {
  const url = typeof resource === "string" ? resource : (resource.href ?? resource.url);
  if (!PUSHES.has(new URL(url).pathname)) return send(resource, init);
  const headers = new Headers(init?.headers ?? resource.headers);
  headers.set(HEADER, "1");
  return send(resource, { ...init, headers });
};
// What both scripts look for before they push, to know that this file is in place.
globalThis.fetch.marksPushes = true;
