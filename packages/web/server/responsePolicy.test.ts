import { expect, test } from "bun:test";
import { Hono } from "hono";
import { DOCUMENT_POLICY, createResponsePolicy, cspReportEndpoint, isListablePage, responsePolicy } from "./responsePolicy";
import { SEO_ROUTES } from "../lib/seoRoutes";

const DSN = "https://publickey@o123.ingest.us.sentry.io/456";

function htmlApp(policy = responsePolicy) {
  return new Hono().use("*", policy).get("/", c => c.html('<script>fixture()</script>'));
}

test("HTML responses report CSP violations without changing embedding or script behavior", async () => {
  const response = await htmlApp().request("/");
  expect(response.headers.get("Content-Security-Policy")).toBeNull();
  expect(response.headers.get("Content-Security-Policy-Report-Only")).toContain("frame-ancestors 'self'");
  expect(response.headers.get("Content-Security-Policy-Report-Only")).toContain("script-src 'self'");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Permissions-Policy")).toContain("microphone=(self)");
  expect(await response.text()).toContain("fixture()");
});

test("non-HTML responses get response hardening without an irrelevant document CSP", async () => {
  const app = new Hono().use("*", responsePolicy).get("/api", c => c.json({ ok: true }));
  const response = await app.request("/api");
  expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(response.headers.get("Content-Security-Policy-Report-Only")).toBeNull();
});

test("every response carries HSTS with a max-age only", async () => {
  const app = new Hono().use("*", responsePolicy).get("/api", c => c.json({ ok: true }));
  const hsts = (await app.request("/api")).headers.get("Strict-Transport-Security");
  expect(hsts).toMatch(/^max-age=\d+$/);
});

test("a Sentry DSN becomes its CSP security endpoint; a malformed one yields nothing", () => {
  expect(cspReportEndpoint(DSN, { environment: "production", release: "1.2.3" })).toBe(
    "https://o123.ingest.us.sentry.io/api/456/security/?sentry_key=publickey&sentry_environment=production&sentry_release=1.2.3",
  );
  expect(cspReportEndpoint(undefined, {})).toBeNull();
  expect(cspReportEndpoint("not a url", {})).toBeNull();
  expect(cspReportEndpoint("https://o1.ingest.sentry.io/", {})).toBeNull();
});

test("a sampled HTML response names the report sink in both reporting forms", async () => {
  const policy = createResponsePolicy({ sentryDsn: DSN, environment: "production", sampleRate: 1, random: () => 0 });
  const response = await htmlApp(policy).request("/");
  const csp = response.headers.get("Content-Security-Policy-Report-Only")!;
  expect(csp).toContain("report-uri https://o123.ingest.us.sentry.io/api/456/security/?sentry_key=publickey");
  expect(csp).toContain("report-to csp");
  expect(response.headers.get("Reporting-Endpoints")).toBe(
    'csp="https://o123.ingest.us.sentry.io/api/456/security/?sentry_key=publickey&sentry_environment=production"',
  );
  expect(response.headers.get("Content-Security-Policy")).toBeNull();
});

test("unsampled responses and servers without a DSN send no reports", async () => {
  const unsampled = createResponsePolicy({ sentryDsn: DSN, sampleRate: 0.1, random: () => 0.5 });
  const noDsn = createResponsePolicy({ sentryDsn: undefined, sampleRate: 1, random: () => 0 });
  for (const policy of [unsampled, noDsn]) {
    const response = await htmlApp(policy).request("/");
    expect(response.headers.get("Content-Security-Policy-Report-Only")).not.toContain("report-uri");
    expect(response.headers.get("Reporting-Endpoints")).toBeNull();
  }
});

test("reporting documents are capped per hour, then resume in the next hour", async () => {
  let now = 0;
  const policy = createResponsePolicy({ sentryDsn: DSN, sampleRate: 1, maxReportingPerHour: 2, random: () => 0, now: () => now });
  const app = htmlApp(policy);
  const reporting = async () => (await app.request("/")).headers.get("Reporting-Endpoints") !== null;
  expect([await reporting(), await reporting(), await reporting()]).toEqual([true, true, false]);
  now = 60 * 60 * 1000;
  expect(await reporting()).toBe(true);
});

test("the draft policy names every source the app loads from", () => {
  const directive = (name: string) => DOCUMENT_POLICY.split("; ").find(d => d.startsWith(`${name} `)) ?? "";
  expect(directive("connect-src")).toContain("wss://convex.codecast.sh");
  expect(directive("connect-src")).toContain("https://*.livekit.io");
  expect(directive("connect-src")).toContain("https://us.i.posthog.com");
  expect(directive("connect-src")).toContain("ws://127.0.0.1:*");
  expect(directive("script-src")).toContain("'wasm-unsafe-eval'");
  expect(directive("script-src")).toContain("https://us-assets.i.posthog.com");
  expect(directive("worker-src")).toBe("worker-src 'self' blob:");
  expect(directive("font-src")).toContain("https://fonts.gstatic.com");
  expect(directive("frame-src")).toContain("https:");
  expect(directive("frame-ancestors")).toBe("frame-ancestors 'self' https://local.codecast.sh");
  expect(DOCUMENT_POLICY).not.toContain("'unsafe-eval'");
});

test("every link somebody shares tells search engines not to list it", async () => {
  const app = new Hono()
    .use("*", responsePolicy)
    // A working conversation link and a published page answer with a redirect, which has no HTML body.
    .get("/share/redirects123", c => c.redirect("/conversation/jx7abc?share=redirects123", 302))
    .get("/a/:slug", c => c.redirect("https://a.codecast.sh/abcDEF123", 302))
    .get("*", c => c.html("<p>page</p>"));
  const kinds = ["call", "message", "doc", "plan", "task", "project", "initiative", "decision", "stack", "trigger", "run", "card"];
  for (const path of ["/meet/abcDEF123456", "/share/abcDEF123456", "/share/abcDEF123456/", "/share/redirects123", "/a/abcDEF123", ...kinds.map(k => `/share/${k}/abcDEF123456`)]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
  }
  expect((await app.request("/")).headers.get("X-Robots-Tag")).toBeNull();
});

test("the public repo browser tells search engines not to list it; marketing pages stay listable", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>page</p>"));
  for (const path of [
    "/r/codecast-sh/codecast",
    "/r/codecast-sh/codecast/blob/d8db0ac5f8ad6ca754cb0a1d7f02fd20276cf81e?path=bun.lock",
    "/r/codecast-sh/codecast/commits/4314bb9ee6924f5ae8c15e9b0ed2be2720ff75ec?path=packages/web/app/tasks/page.tsx&author=ashot",
  ]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  }
  for (const path of ["/", "/blog", "/blog/agents-that-talk-to-each-other", "/documentation", "/documentation/t3-code"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag")).toBeNull();
  }
});

test("the agent consent page cannot be framed: an enforced frame-ancestors 'none' and X-Frame-Options DENY", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<div>consent</div>"));
  const consent = await app.request("/oauth/authorize?client_id=x");
  expect(consent.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
  expect(consent.headers.get("X-Frame-Options")).toBe("DENY");
});

test("only the app itself frames a signed-in page; pages made to travel may be embedded", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<div>app</div>"));
  for (const path of ["/inbox", "/settings/team", "/conversation/jx7abc", "/join/abc", "/auth/cli?nonce=x", "/call-panel?room=r", "/meet/abcDEF123456"]) {
    const res = await app.request(path);
    expect(res.headers.get("Content-Security-Policy"), path).toBe("frame-ancestors 'self' https://local.codecast.sh");
    expect(res.headers.get("X-Frame-Options"), path).toBeNull();
  }
  for (const path of ["/", "/documentation", "/share/doc/abcDEF123456", "/r/codecast-sh/codecast"]) {
    expect((await app.request(path)).headers.get("Content-Security-Policy"), path).toBeNull();
  }
});

test("app pages, sign-in screens, profiles and unknown paths tell search engines not to list them", async () => {
  // Each of these is the SPA shell under the homepage's title until it runs;
  // Google held tens of thousands of them as copies of the homepage.
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>shell</p>"));
  for (const path of ["/inbox", "/meetings", "/conversation/jx7abc", "/settings/team", "/login", "/ashot", "/zz-nothing-here", "/blog/no-such-post"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBe("noindex");
  }
});

test("every sitemap page stays listable", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>page</p>"));
  for (const { path } of SEO_ROUTES) {
    expect(isListablePage(path), path).toBe(true);
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBeNull();
    if (path !== "/") expect((await app.request(`${path}/`)).headers.get("X-Robots-Tag"), `${path}/`).toBeNull();
  }
  expect((await app.request("/?utm_source=x")).headers.get("X-Robots-Tag")).toBeNull();
});

test("non-HTML replies carry no app noindex: robots.txt, sitemaps, assets and API answers", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.text("data"));
  for (const path of ["/robots.txt", "/sitemap.xml", "/sitemap-r.xml", "/assets/index-abc.js", "/api/health", "/install"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBeNull();
  }
});
