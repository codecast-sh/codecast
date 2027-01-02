// Route groups http.ts registers lazily (lib/lazyHttp.ts registerLazyRoutes):
// the routes each module adds, declared here so registering them does not load
// the module. lazyRoutes.test.ts runs each group's real register function and
// fails when this list and what it registers differ.
import type { HttpRouter } from "convex/server";
import type { LazyRoute } from "./lazyHttp";
import { GITHUB_CONNECT_CALLBACK_PATH, SIGN_IN_KEYS_PATH } from "./httpPaths";

const cli = (path: string): LazyRoute[] => [
  { path, method: "POST" },
  { path, method: "OPTIONS" },
];

export type LazyRouteGroup = { routes: readonly LazyRoute[]; load: () => Promise<(router: HttpRouter) => void> };

export const LAZY_ROUTE_GROUPS = {
  // Convex Auth's OpenID discovery, keys and OAuth sign-in (auth.ts), and the
  // GitHub connect callback beside it (lib/githubConnect.ts), an exact path the
  // router tries before the auth library's prefix.
  auth: {
    routes: [
      { path: "/.well-known/openid-configuration", method: "GET" },
      { path: "/.well-known/jwks.json", method: "GET" },
      { path: SIGN_IN_KEYS_PATH, method: "GET" },
      { pathPrefix: "/api/auth/signin/", method: "GET" },
      { pathPrefix: "/api/auth/callback/", method: "GET" },
      { pathPrefix: "/api/auth/callback/", method: "POST" },
      { path: GITHUB_CONNECT_CALLBACK_PATH, method: "GET" },
    ],
    load: async () => {
      const { auth, signInKeys } = await import("../auth");
      const { githubConnectCallback } = await import("./githubConnect");
      return (router) => {
        auth.addHttpRoutes(router);
        router.route({ path: SIGN_IN_KEYS_PATH, method: "GET", handler: signInKeys });
        router.route({ path: GITHUB_CONNECT_CALLBACK_PATH, method: "GET", handler: githubConnectCallback });
      };
    },
  },
  // Self-hosted pushes and Live Activities (lib/pushRelayRoutes.ts).
  pushRelay: {
    routes: [
      { path: "/cli/push-relay/send", method: "POST" },
      { path: "/cli/push-relay/live-activity", method: "POST" },
      { path: "/cli/push-relay/receipts", method: "POST" },
    ],
    load: async () => (await import("./pushRelayRoutes")).registerPushRelayRoutes,
  },
  // The issue trackers whose webhooks are signed per source (lib/kaneoHttp.ts, lib/jiraHttp.ts).
  issueWebhooks: {
    routes: [
      { path: "/api/webhooks/kaneo", method: "POST" },
      { path: "/api/webhooks/jira", method: "POST" },
    ],
    load: async () => {
      const [{ kaneoWebhook }, { jiraWebhook }] = await Promise.all([import("./kaneoHttp"), import("./jiraHttp")]);
      return (router) => {
        router.route({ path: "/api/webhooks/kaneo", method: "POST", handler: kaneoWebhook });
        router.route({ path: "/api/webhooks/jira", method: "POST", handler: jiraWebhook });
      };
    },
  },
  // The person's own mail and texts (lib/personalRoutes.ts).
  personal: {
    routes: [
      { path: "/whisk/events", method: "POST" },
      { path: "/linq/webhook", method: "POST" },
      ...cli("/cli/text/send"),
      ...cli("/cli/text/me"),
      ...cli("/cli/alert"),
      ...["ls", "read", "search", "send", "reply", "draft", "archive"].flatMap((verb) => cli(`/cli/mail/${verb}`)),
      ...cli("/cli/imsg/access"),
      ...cli("/cli/imsg/send"),
      ...cli("/cli/imsg/event"),
    ],
    load: async () => (await import("./personalRoutes")).registerPersonalRoutes,
  },
} satisfies Record<string, LazyRouteGroup>;
