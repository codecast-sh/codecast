// Route groups http.ts registers lazily (lib/lazyHttp.ts registerLazyRoutes):
// the routes each module adds, declared here so registering them does not load
// the module. lazyRoutes.test.ts runs each group's real register function and
// fails when this list and what it registers differ.
import type { HttpRouter } from "convex/server";
import type { LazyRoute } from "./lazyHttp";

const cli = (path: string): LazyRoute[] => [
  { path, method: "POST" },
  { path, method: "OPTIONS" },
];

export type LazyRouteGroup = { routes: readonly LazyRoute[]; load: () => Promise<(router: HttpRouter) => void> };

export const LAZY_ROUTE_GROUPS = {
  // Convex Auth's OpenID discovery, keys and OAuth sign-in (auth.ts).
  auth: {
    routes: [
      { path: "/.well-known/openid-configuration", method: "GET" },
      { path: "/.well-known/jwks.json", method: "GET" },
      { pathPrefix: "/api/auth/signin/", method: "GET" },
      { pathPrefix: "/api/auth/callback/", method: "GET" },
      { pathPrefix: "/api/auth/callback/", method: "POST" },
    ],
    load: async () => {
      const { auth } = await import("../auth");
      return (router) => auth.addHttpRoutes(router);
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
