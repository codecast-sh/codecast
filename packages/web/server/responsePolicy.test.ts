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

test("a guest meeting link and a call's public page tell search engines not to list them; other shared pages stay listable", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>page</p>"));
  expect((await app.request("/meet/abcDEF123456")).headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  expect((await app.request("/share/call/3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c")).headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  // Other kinds of shared page are their team's own writing, and stay listable.
  expect((await app.request("/share/doc/3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c")).headers.get("X-Robots-Tag")).toBeNull();
  expect((await app.request("/share/calls")).headers.get("X-Robots-Tag")).toBeNull();
  expect((await app.request("/")).headers.get("X-Robots-Tag")).toBeNull();
});

test("a shared conversation and a shared message tell search engines not to list them; the other shared kinds stay listable", async () => {
  const app = new Hono()
    .use("*", responsePolicy)
    // A working conversation link answers with a redirect, which has no HTML body.
    .get("/share/redirects123", c => c.redirect("/conversation/jx7abc?share=redirects123", 302))
    .get("*", c => c.html("<p>page</p>"));
  for (const path of ["/share/abcDEF123456", "/share/abcDEF123456/", "/share/redirects123", "/share/3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c", "/share/message/abcDEF123456"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
  }
  for (const kind of ["doc", "plan", "task", "project", "initiative", "decision", "stack", "trigger", "run", "card"]) {
    expect((await app.request(`/share/${kind}/abcDEF123456`)).headers.get("X-Robots-Tag"), kind).toBeNull();
  }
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
  // Other pages keep the report-only draft and stay embeddable by the app itself.
  const inbox = await app.request("/inbox");
  expect(inbox.headers.get("Content-Security-Policy")).toBeNull();
  expect(inbox.headers.get("X-Frame-Options")).toBeNull();
});

test("app pages, sign-in screens, profiles and unknown paths tell search engines not to list them", async () => {
  // Each of these is the SPA shell under the homepage's title until it runs;
  // Google held tens of thousands of them as copies of the homepage.
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>shell</p>"));
  for (const path of ["/inbox", "/meetings", "/conversation/jx7abc", "/settings/team", "/login", "/ashot", "/zz-nothing-here", "/blog/no-such-post"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBe("noindex");
  }
});

test("every sitemap page, shared doc or card and published page stays listable", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.html("<p>page</p>"));
  for (const { path } of SEO_ROUTES) {
    expect(isListablePage(path), path).toBe(true);
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBeNull();
    if (path !== "/") expect((await app.request(`${path}/`)).headers.get("X-Robots-Tag"), `${path}/`).toBeNull();
  }
  for (const path of ["/share/doc/abcDEF123456", "/share/card/abcDEF123456", "/a/abcDEF123", "/?utm_source=x"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBeNull();
  }
});

test("non-HTML replies carry no app noindex: robots.txt, sitemaps, assets and API answers", async () => {
  const app = new Hono().use("*", responsePolicy).get("*", c => c.text("data"));
  for (const path of ["/robots.txt", "/sitemap.xml", "/sitemap-r.xml", "/assets/index-abc.js", "/api/health", "/install"]) {
    expect((await app.request(path)).headers.get("X-Robots-Tag"), path).toBeNull();
  }
});
