import { describe, expect, test } from "bun:test";
import type { ReplayEvent } from "../contracts/replay";
import { currentTimelineText, fromRrweb, parseReplayEvents, primaryFailure, renderTimeline, replayCounts, toRepro, type RrwebEvent } from "./index";
import { formatReplayTime, isFailedRequest } from "./events";
import { placeholderValue } from "./repro";

const checkout: ReplayEvent[] = [
  { type: "nav", t: 0, url: "https://shop.example.com/checkout?step=1", title: "Checkout" },
  { type: "view", t: 10, outline: "Checkout\nCart (2 items)\nEmail\nPay now" },
  { type: "input", t: 1000, label: "Email", selector: "input#email", length: 3, redacted: true },
  { type: "input", t: 1200, label: "Email", selector: "input#email", length: 16, redacted: true },
  { type: "scroll", t: 2000, y: 100, of: 2000 },
  { type: "scroll", t: 3000, y: 400, of: 2000 },
  { type: "scroll", t: 4000, y: 900, of: 2000 },
  { type: "click", t: 5000, label: "Pay now", role: "button", selector: "button.pay" },
  { type: "network", t: 5100, method: "POST", url: "https://shop.example.com/api/pay?id=123", status: 500, ms: 340 },
  { type: "error", t: 5200, message: "TypeError: Cannot read properties of undefined (reading 'total')", stack: "TypeError: Cannot read properties of undefined\n    at pay (app.js:10:3)\n    at onClick (app.js:40:1)" },
  { type: "console", t: 5300, level: "warn", message: "retrying" },
];

describe("shared rules", () => {
  test("a failed request is status 0 or 4xx/5xx", () => {
    expect(isFailedRequest({ type: "network", t: 0, method: "GET", url: "/", status: 0, ms: 1 })).toBe(true);
    expect(isFailedRequest({ type: "network", t: 0, method: "GET", url: "/", status: 404, ms: 1 })).toBe(true);
    expect(isFailedRequest({ type: "network", t: 0, method: "GET", url: "/", status: 200, ms: 9000 })).toBe(false);
  });

  test("counts and the primary failure prefer the page error over the request that preceded it", () => {
    expect(replayCounts(checkout)).toEqual({ clicks: 1, errors: 1, failed_requests: 1 });
    expect(primaryFailure(checkout)?.type).toBe("error");
    expect(primaryFailure(checkout.filter((e) => e.type !== "error"))?.type).toBe("network");
  });

  test("times read m:ss.s", () => {
    expect(formatReplayTime(0)).toBe("0:00.0");
    expect(formatReplayTime(65_250)).toBe("1:05.3");
    expect(formatReplayTime(3_726_000)).toBe("1:02:06");
  });
});

describe("renderTimeline", () => {
  const md = renderTimeline(checkout, { title: "rp-7" });

  test("heads with counts and reads relative times", () => {
    expect(md.split("\n")[0]).toBe("replay rp-7 · 11 events · 0:05.3 · 1 click · 1 error · 1 failed request");
    expect(md).toContain("- 0:00.0 nav /checkout?step=1 \"Checkout\"");
    expect(md).toContain("- 0:05.0 click button \"Pay now\"");
  });

  test("folds a scroll burst and a typing run into one line each", () => {
    expect(md).toContain("- 0:02.0 scroll x3 to 900 of 2000");
    expect(md).toContain("- 0:01.0 type into \"Email\": 16 chars x2");
    expect(md.match(/scroll/g)?.length).toBe(1);
  });

  test("a field entered without typing reads as a focus, as the rail shows it", () => {
    const text = renderTimeline([{ t: 0, type: "nav", url: "https://a.example/x" }, { t: 1_700, type: "input", selector: "input", label: "Enter phone number", length: 0 }] as any);
    expect(text).toContain("- 0:01.7 focus \"Enter phone number\"");
    expect(text).not.toContain("0 chars");
  });

  test("a stored timeline from before reads its empty fields as focus too", () => {
    const old = "replay rp-1 · 2 events\n- 0:01.7 type into \"Enter phone number\": 0 chars\n- 0:02.0 type into (unlabeled): 0 chars x3\n- 0:03.0 type into \"Email\": 10 chars";
    expect(currentTimelineText(old)).toBe("replay rp-1 · 2 events\n- 0:01.7 focus \"Enter phone number\"\n- 0:02.0 focus (unlabeled) x3\n- 0:03.0 type into \"Email\": 10 chars");
  });

  test("highlights failures and cuts the stack", () => {
    expect(md).toContain("**POST /api/pay?id=123 -> 500 (340 ms)**");
    expect(md).toContain("**ERROR TypeError: Cannot read properties of undefined (reading 'total')**\n    at pay (app.js:10:3)");
    expect(md).toContain("console.warn retrying");
  });

  test("abbreviates a long outline", () => {
    const long = renderTimeline([{ type: "view", t: 0, outline: "word ".repeat(400) }]);
    const viewLine = long.split("\n")[1];
    expect(viewLine.length).toBeLessThan(400);
    expect(viewLine).toMatch(/\(\+\d+ chars\)$/);
  });

  test("over the cap, keeps the lines around the failure and says what it left out", () => {
    const noise: ReplayEvent[] = [];
    for (let i = 0; i < 2000; i++) noise.push({ type: "click", t: i * 100, label: `item ${i}`, role: "button", selector: `li.i${i}` });
    noise.push({ type: "error", t: 100_050, message: "Boom in the middle" });
    for (let i = 0; i < 2000; i++) noise.push({ type: "click", t: 200_000 + i * 100, label: `later ${i}`, role: "button", selector: `li.l${i}` });
    const capped = renderTimeline(noise, { maxChars: 4000 });
    expect(capped.length).toBeLessThanOrEqual(4000);
    expect(capped).toContain("**ERROR Boom in the middle**");
    expect(capped).toMatch(/- … \d+ earlier lines not shown/);
    expect(capped).toMatch(/- … \d+ later lines not shown/);
    // Twice as much before the failure as after it.
    const lines = capped.split("\n");
    const at = lines.findIndex((l) => l.includes("Boom"));
    expect(at - 2).toBeGreaterThan((lines.length - at - 2) * 1.5);
  });

  test("prints a long frame whole, and clips other marks as before", () => {
    // A long_frame mark with every field at its cap (packages/web/lib/freezeAttribution.ts).
    const scripts = Array.from({ length: 5 }, (_, i) => ({
      ms: 9_999_990 + i,
      forced: 999_999,
      type: "resolve-promise",
      by: `B${i}${"b".repeat(58)}`,
      fn: `F${i}${"f".repeat(148)}`,
      src: `S${i}${"s".repeat(55)}.js`,
      at: 123_456_780 + i,
    }));
    const data = { ms: 9_999_999, blocking: 9_999_999, render: 9_999_999, layout: 9_999_999, script: 9_999_999, nodes: 9_999_999, scripts };
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(2_000);
    const events = parseReplayEvents([
      { type: "mark", t: 0, name: "long_frame", data },
      { type: "mark", t: 1, name: "step", data: { note: "n".repeat(400) } },
    ]);
    const lines = renderTimeline(events).split("\n");
    const frame = lines.find((l) => l.includes("mark long_frame"))!;
    expect(frame).not.toContain("…");
    expect(frame).toContain('"nodes":9999999');
    for (const s of scripts) for (const v of [s.fn, s.by, s.src, String(s.at)]) expect(frame).toContain(v);
    const step = lines.find((l) => l.includes("mark step"))!;
    expect(step).toContain("…");
    expect(step.length).toBeLessThan(200);
  });

  test("the default cap is the cached column's 32 KB", () => {
    const many: ReplayEvent[] = Array.from({ length: 5000 }, (_, i) => ({ type: "mark" as const, t: i, name: `step-${i}-${"x".repeat(20)}` }));
    expect(renderTimeline(many).length).toBeLessThanOrEqual(32 * 1024);
  });
});

describe("toRepro", () => {
  const src = toRepro(checkout, { baseUrl: "http://localhost:3000" });

  test("replays navigation, the typed placeholder, and the click by role and name", () => {
    expect(src).toContain("import { test, expect } from \"@playwright/test\";");
    expect(src).toContain("const BASE_URL = process.env.BASE_URL ?? \"http://localhost:3000\";");
    expect(src).toContain("await page.goto(new URL(\"/checkout?step=1\", BASE_URL).toString());");
    expect(src).toContain("await page.getByLabel(\"Email\").fill(\"user@example.com\");");
    expect(src.match(/getByLabel\("Email"\)/g)?.length).toBe(1);
    expect(src).toContain("await page.getByRole(\"button\", { name: \"Pay now\" }).click();");
    expect(src).toContain("window.scrollTo(0, 900)");
  });

  test("asserts the recorded page error does not happen", () => {
    expect(src).toContain("pageErrors.filter((m) => m.includes(\"TypeError: Cannot read properties of undefined (reading 'total')\"))");
    expect(src).toContain("toEqual([]);");
  });

  test("waits as long as the recording took to fail before asserting, never on a load state", () => {
    expect(src).not.toContain("waitForLoadState");
    const wait = (r: string) => Number(r.match(/waitForTimeout\((\d+)\)/)![1]);
    expect(wait(src)).toBeGreaterThanOrEqual(2_000);
    const slow = toRepro([
      { type: "nav", t: 0, url: "http://x/" },
      { type: "click", t: 100, label: "Pay", role: "button", selector: "button" },
      { type: "error", t: 6_100, message: "Error: late" },
    ] as any, { baseUrl: "http://x" });
    expect(wait(slow)).toBe(13_000);
  });

  test("aims at a failed request when that is all that broke", () => {
    const r = toRepro(checkout.filter((e) => e.type !== "error"), { baseUrl: "http://x" });
    expect(r).toContain("r.method === \"POST\" && new URL(r.url).pathname === \"/api/pay\"");
  });

  test("stops at the failure: nothing after it is replayed", () => {
    const after: ReplayEvent[] = [...checkout, { type: "click", t: 9000, label: "Retry", role: "button", selector: "button.retry" }];
    expect(toRepro(after, { baseUrl: "http://x" })).not.toContain("Retry");
  });

  test("a navigation right after a click waits for the URL instead of going there", () => {
    const flow: ReplayEvent[] = [
      { type: "nav", t: 0, url: "https://a.test/" },
      { type: "click", t: 100, label: "Settings", role: "link", selector: "a.s" },
      { type: "nav", t: 600, url: "https://a.test/settings" },
      { type: "console", t: 700, level: "error", message: "Failed to load profile 8f3a9c2d1e" },
    ];
    const r = toRepro(flow, { baseUrl: "http://x" });
    expect(r).toContain("await page.waitForURL((u) => u.pathname === \"/settings\");");
    expect(r).toContain("consoleErrors.filter((m) => m.includes(\"Failed to load profile\"))");
  });

  test("falls back to the selector without a label, and to a clean-run assertion without a failure", () => {
    const r = toRepro([{ type: "click", t: 0, label: "", selector: "div.card" }], { baseUrl: "http://x" });
    expect(r).toContain("await page.goto(BASE_URL);");
    expect(r).toContain("page.locator(\"div.card\").click()");
    expect(r).toContain("expect(pageErrors, \"page errors\").toEqual([]);");
  });

  test("placeholders fit the field", () => {
    expect(placeholderValue("Phone number", 10)).toBe("5555550123");
    expect(placeholderValue("Notes", 7)).toHaveLength(7);
    expect(placeholderValue("Password", 4).length).toBeGreaterThanOrEqual(10);
  });
});

describe("fromRrweb", () => {
  // A tiny page: a labelled email field, a button with an icon span inside, and a link.
  const snapshot = {
    type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: "html", attributes: {}, childNodes: [
        { type: 2, id: 3, tagName: "head", attributes: {}, childNodes: [
          { type: 2, id: 4, tagName: "title", attributes: {}, childNodes: [{ type: 3, id: 5, textContent: "Checkout" }] },
        ] },
        { type: 2, id: 6, tagName: "body", attributes: {}, childNodes: [
          { type: 2, id: 7, tagName: "label", attributes: { for: "email" }, childNodes: [{ type: 3, id: 8, textContent: "Email address" }] },
          { type: 2, id: 9, tagName: "input", attributes: { id: "email", type: "email" }, childNodes: [] },
          { type: 2, id: 10, tagName: "button", attributes: { class: "btn primary" }, childNodes: [
            { type: 2, id: 11, tagName: "span", attributes: { class: "icon" }, childNodes: [] },
            { type: 3, id: 12, textContent: " Pay now " },
          ] },
          { type: 2, id: 13, tagName: "a", attributes: { href: "/help", "aria-label": "Get help" }, childNodes: [{ type: 3, id: 14, textContent: "?" }] },
        ] },
      ] },
    ],
  };
  const T = 1_700_000_000_000;
  const rr: RrwebEvent[] = [
    { type: 4, timestamp: T, data: { href: "https://shop.example.com/checkout", width: 1280, height: 800 } },
    { type: 2, timestamp: T + 5, data: { node: snapshot } },
    { type: 3, timestamp: T + 1000, data: { source: 5, id: 9, text: "a@b.co" } },
    { type: 3, timestamp: T + 1500, data: { source: 1, positions: [] } },
    { type: 3, timestamp: T + 2000, data: { source: 2, type: 1, id: 11 } },
    { type: 3, timestamp: T + 2001, data: { source: 2, type: 2, id: 11 } },
    { type: 3, timestamp: T + 2100, data: { source: 3, id: 1, x: 0, y: 300 } },
    { type: 3, timestamp: T + 2500, data: { source: 3, id: 1, x: 0, y: 350 } },
    { type: 6, timestamp: T + 3000, data: { plugin: "rrweb/network@1", payload: { requests: [
      { url: "https://shop.example.com/api/pay", method: "post", status: 502, startTime: 10, endTime: 130 },
      { url: "https://shop.example.com/api/ok", method: "GET", status: 200, startTime: 0, endTime: 20 },
    ] } } },
    { type: 6, timestamp: T + 3100, data: { plugin: "rrweb/console@1", payload: { level: "error", payload: ["\"Payment failed\"", "{\"code\":502}"], trace: [] } } },
    { type: 6, timestamp: T + 3200, data: { plugin: "rrweb/console@1", payload: { level: "log", payload: ["\"noise\""] } } },
    // A node added later, then clicked.
    { type: 3, timestamp: T + 4000, data: { source: 0, adds: [{ parentId: 6, node: { type: 2, id: 20, tagName: "button", attributes: { "data-testid": "retry" }, childNodes: [{ type: 3, id: 21, textContent: "Try again" }] } }], removes: [], texts: [], attributes: [] } },
    { type: 3, timestamp: T + 4500, data: { source: 2, type: 2, id: 21 } },
    { type: 3, timestamp: T + 5000, data: { source: 2, type: 2, id: 14 } },
  ];
  const events = fromRrweb(rr);

  test("meta becomes a nav, titled from the snapshot", () => {
    expect(events[0]).toEqual({ type: "nav", t: 0, url: "https://shop.example.com/checkout", title: "Checkout" });
  });

  test("an input keeps the length and the label, never the value", () => {
    const input = events.find((e) => e.type === "input");
    expect(input).toEqual({ type: "input", t: 1000, label: "Email address", selector: "input#email", length: 6, redacted: true });
    expect(JSON.stringify(events)).not.toContain("a@b.co");
  });

  test("a click on an icon resolves to its button and the button's text; mousedown is dropped", () => {
    const clicks = events.filter((e) => e.type === "click");
    expect(clicks[0]).toEqual({ type: "click", t: 2001, label: "Pay now", role: "button", selector: "button.btn.primary" });
    expect(clicks).toHaveLength(3);
  });

  test("nodes added by a mutation resolve too, and aria-label wins over text", () => {
    const clicks = events.filter((e) => e.type === "click");
    expect(clicks[1]).toMatchObject({ label: "Try again", role: "button", selector: "[data-testid=\"retry\"]" });
    expect(clicks[2]).toMatchObject({ label: "Get help", role: "link", text: "?" });
  });

  test("scrolls are throttled to one a second", () => {
    expect(events.filter((e) => e.type === "scroll")).toEqual([{ type: "scroll", t: 2100, y: 300, of: 1100 }]);
  });

  test("the network plugin keeps failures only; the console plugin keeps warn and error, unquoted", () => {
    expect(events.filter((e) => e.type === "network")).toEqual([
      { type: "network", t: 3000, method: "POST", url: "https://shop.example.com/api/pay", status: 502, ms: 120 },
    ]);
    expect(events.filter((e) => e.type === "console")).toEqual([{ type: "console", t: 3100, level: "error", message: "Payment failed {\"code\":502}" }]);
  });

  test("an icon-only button reads as its icon and the row it sits in, never as a locator; the recorder's own console lines are dropped", () => {
    const row = {
      type: 2, id: 30, tagName: "div", attributes: { class: "call-row" }, childNodes: [
        { type: 2, id: 31, tagName: "span", attributes: {}, childNodes: [{ type: 3, id: 32, textContent: "Release this call to the queue for another agent" }] },
        { type: 2, id: 33, tagName: "button", attributes: { class: "shrink-0 p-1" }, childNodes: [
          { type: 2, id: 34, tagName: "svg", attributes: { class: "lucide lucide-x" }, childNodes: [{ type: 2, id: 35, tagName: "path", attributes: { d: "M1 1" }, childNodes: [] }] },
        ] },
        { type: 2, id: 36, tagName: "button", attributes: {}, childNodes: [
          { type: 2, id: 37, tagName: "svg", attributes: {}, childNodes: [{ type: 2, id: 38, tagName: "use", attributes: { href: "#icon-trash" }, childNodes: [] }] },
        ] },
      ],
    };
    const page = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "html", attributes: {}, childNodes: [{ type: 2, id: 6, tagName: "body", attributes: {}, childNodes: [row] }] }] };
    const out = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/calls", width: 1280, height: 800 } },
      { type: 2, timestamp: T + 1, data: { node: page } },
      { type: 3, timestamp: T + 100, data: { source: 2, type: 2, id: 35 } },
      { type: 3, timestamp: T + 200, data: { source: 2, type: 2, id: 38 } },
      { type: 6, timestamp: T + 300, data: { plugin: "rrweb/console@1", payload: { level: "warn", payload: ["\"[SessionRecording] Too many mutations on node 12\""] } } },
      { type: 6, timestamp: T + 400, data: { plugin: "rrweb/console@1", payload: { level: "error", payload: ["\"[PostHog.js] rate limited\""] } } },
    ]);
    const clicks = out.filter((e) => e.type === "click");
    expect(clicks[0]).toMatchObject({ label: "", role: "button", context: "x icon in Release this call to the queue for…" });
    expect(clicks[1]).toMatchObject({ label: "", context: "trash icon in Release this call to the queue for…" });
    expect(out.filter((e) => e.type === "console")).toEqual([]);
    expect(parseReplayEvents(clicks)[0]).toMatchObject({ context: "x icon in Release this call to the queue for…" });
  });

  test("a control in a form takes its context from the form's heading, and a click keeps where it landed", () => {
    const dialog = {
      type: 2, id: 40, tagName: "div", attributes: { role: "dialog" }, childNodes: [
        { type: 2, id: 41, tagName: "h2", attributes: {}, childNodes: [{ type: 3, id: 42, textContent: "Invite a colleague" }] },
        { type: 2, id: 43, tagName: "input", attributes: { name: "email" }, childNodes: [] },
        { type: 2, id: 44, tagName: "button", attributes: { class: "p-1" }, childNodes: [{ type: 2, id: 45, tagName: "svg", attributes: {}, childNodes: [] }] },
      ],
    };
    const page = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "html", attributes: {}, childNodes: [{ type: 2, id: 6, tagName: "body", attributes: {}, childNodes: [dialog] }] }] };
    const out = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/team", width: 1280, height: 800 } },
      { type: 2, timestamp: T + 1, data: { node: page } },
      { type: 3, timestamp: T + 100, data: { source: 2, type: 2, id: 45, x: 812.6, y: 140 } },
    ]);
    const click = out.find((e) => e.type === "click");
    expect(click).toMatchObject({ selector: "button.p-1", context: "in Invite a colleague", x: 813, y: 140 });
    expect(parseReplayEvents([click])[0]).toMatchObject({ x: 813, y: 140 });
  });

  test("PostHog's network payload shape reads the same; hidden cross-origin resource statuses are not failures", () => {
    const ph = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/" } },
      { type: 6, timestamp: T + 10, data: { plugin: "rrweb/network@1", payload: { requests: [
        { name: "https://a.test/api/x", method: "GET", responseStatus: 404, duration: 12.4, initiatorType: "fetch" },
        { name: "https://cdn.test/font.woff", initiatorType: "css", duration: 3 },
        { name: "https://a.test/api/slow", method: "GET", responseStatus: 200, duration: 2500, initiatorType: "xmlhttprequest" },
      ] } } },
    ]);
    expect(ph.filter((e) => e.type === "network")).toEqual([
      { type: "network", t: 10, method: "GET", url: "https://a.test/api/x", status: 404, ms: 12 },
      { type: "network", t: 10, method: "GET", url: "https://a.test/api/slow", status: 200, ms: 2500 },
    ]);
  });

  test("a PostHog fetch whose entry carries no status field but got a response is no failure", () => {
    // Browsers without PerformanceResourceTiming.responseStatus (Safari) report
    // every fetch with no status at all; the response timings and sizes still
    // show it was answered. A cross-origin entry zeroes its timings and cannot
    // be judged. A same-origin fetch that never got a response stays failed.
    const answered = { entryType: "resource", initiatorType: "fetch", startTime: 1322, requestStart: 1326, responseStart: 1994, responseEnd: 1994, duration: 672, transferSize: 902, encodedBodySize: 602, decodedBodySize: 826 };
    const unanswered = { entryType: "resource", initiatorType: "fetch", startTime: 1322, requestStart: 1326, responseStart: 0, responseEnd: 1400, duration: 78, transferSize: 0, encodedBodySize: 0, decodedBodySize: 0 };
    const ph = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/" } },
      { type: 6, timestamp: T + 10, data: { plugin: "rrweb/network@1", payload: { requests: [
        { ...answered, name: "https://a.test/api/session" },
        { ...answered, name: "https://a.test/api/slow", duration: 2500 },
        { ...unanswered, name: "https://a.test/api/down" },
        { ...unanswered, name: "https://ingest.other.test/envelope", requestStart: 0, duration: 397 },
      ] } } },
    ]);
    expect(ph.filter((e) => e.type === "network")).toEqual([
      { type: "network", t: 10, method: "GET", url: "https://a.test/api/down", status: 0, ms: 78 },
    ]);
  });

  test("PostHog's Server-Timing entries beside a request are not requests", () => {
    const ph = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/p/1" } },
      { type: 6, timestamp: T + 10, data: { plugin: "rrweb/network@1", payload: { requests: [
        { name: "https://a.test/api/x", entryType: "resource", method: "GET", responseStatus: 500, duration: 40, initiatorType: "fetch" },
        { name: "cfEdge", entryType: "serverTiming", duration: 2, startTime: 5 },
        { name: "total", entryType: "serverTiming", duration: 343, startTime: 5 },
      ] } } },
    ]);
    expect(ph.filter((e) => e.type === "network")).toEqual([{ type: "network", t: 10, method: "GET", url: "https://a.test/api/x", status: 500, ms: 40 }]);
  });

  test("a navigation entry is timed to its response, not to the page's load event", () => {
    // A navigation entry's duration runs to loadEventEnd: every script, image
    // and font on the page. The document itself answered at responseEnd. A page
    // that loaded in 4.8s on a slow connection read as "slow GET /" (rp-4725).
    const nav = { entryType: "navigation", initiatorType: "navigation", startTime: 0, requestStart: 4, responseStart: 179, responseEnd: 181, domContentLoadedEventEnd: 2900, loadEventEnd: 4841, duration: 4841, responseStatus: 200 };
    const slowDoc = { ...nav, responseStart: 2400, responseEnd: 2450 };
    const ph = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/" } },
      { type: 6, timestamp: T + 10, data: { plugin: "rrweb/network@1", payload: { requests: [
        { ...nav, name: "https://a.test/" },
        { ...slowDoc, name: "https://a.test/pricing" },
      ] } } },
    ]);
    expect(ph.filter((e) => e.type === "network")).toEqual([
      { type: "network", t: 10, method: "GET", url: "https://a.test/pricing", status: 200, ms: 2450 },
    ]);
  });

  test("Sentry's console breadcrumbs and fetch spans read the same", () => {
    const s = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/" } },
      { type: 5, timestamp: T + 20, data: { tag: "breadcrumb", payload: { category: "console", level: "warning", message: "deprecated" } } },
      { type: 5, timestamp: T + 30, data: { tag: "performanceSpan", payload: { op: "resource.fetch", description: "https://a.test/api/y", startTimestamp: 1, endTimestamp: 1.05, data: { method: "PUT", statusCode: 500 } } } },
    ]);
    expect(s.slice(1)).toEqual([
      { type: "console", t: 20, level: "warn", message: "deprecated" },
      { type: "network", t: 30, method: "PUT", url: "https://a.test/api/y", status: 500, ms: 50 },
    ]);
  });

  test("the converted stream renders and reproduces", () => {
    expect(renderTimeline(events)).toContain("**console.error** Payment failed");
    const repro = toRepro(events, { baseUrl: "http://localhost:3000" });
    expect(repro).toContain("page.getByLabel(\"Email address\").fill(\"user@example.com\")");
    expect(repro).toContain("consoleErrors.filter((m) => m.includes(\"Payment failed");
    expect(repro).not.toContain("Try again");
  });

  test("URLs keep query keys but not values or the hash, as the SDK recorder writes them", () => {
    const ev = fromRrweb([
      { type: 4, timestamp: T, data: { href: "https://a.test/reset?token=s3cret&email=a%40b.co#access_token=xyz" } },
      { type: 6, timestamp: T + 10, data: { plugin: "rrweb/network@1", payload: { requests: [
        { url: "/api/me?key=abc", method: "GET", status: 500, startTime: 0, endTime: 5 },
      ] } } },
    ]);
    expect(ev[0]).toMatchObject({ type: "nav", url: "https://a.test/reset?token=&email=#" });
    expect(ev[1]).toMatchObject({ type: "network", url: "https://a.test/api/me?key=" });
    const json = JSON.stringify(ev);
    for (const secret of ["s3cret", "a%40b.co", "xyz", "abc"]) expect(json).not.toContain(secret);
  });

  test("no click text from a rich text editor, a private region, or a container holding one", () => {
    const page = {
      type: 0, id: 1, childNodes: [
        { type: 2, id: 2, tagName: "body", attributes: {}, childNodes: [
          { type: 2, id: 3, tagName: "div", attributes: { contenteditable: "true", role: "textbox" }, childNodes: [
            { type: 2, id: 4, tagName: "p", attributes: {}, childNodes: [{ type: 3, id: 5, textContent: "my diary entry" }] },
          ] },
          { type: 2, id: 6, tagName: "div", attributes: { "data-private": "" }, childNodes: [{ type: 3, id: 7, textContent: "SSN 123" }] },
          { type: 2, id: 8, tagName: "section", attributes: {}, childNodes: [
            { type: 2, id: 9, tagName: "textarea", attributes: {}, childNodes: [{ type: 3, id: 10, textContent: "typed note" }] },
          ] },
          { type: 2, id: 11, tagName: "div", attributes: { contenteditable: "false" }, childNodes: [{ type: 3, id: 12, textContent: "Read only" }] },
        ] },
      ],
    };
    const ev = fromRrweb([
      { type: 2, timestamp: T, data: { node: page } },
      { type: 3, timestamp: T + 1, data: { source: 2, type: 2, id: 5 } },
      { type: 3, timestamp: T + 2, data: { source: 2, type: 2, id: 7 } },
      { type: 3, timestamp: T + 3, data: { source: 2, type: 2, id: 8 } },
      { type: 3, timestamp: T + 4, data: { source: 2, type: 2, id: 12 } },
    ]);
    const json = JSON.stringify(ev);
    for (const secret of ["diary", "SSN", "typed note"]) expect(json).not.toContain(secret);
    expect(ev.at(-1)).toMatchObject({ type: "click", label: "Read only" });
  });

  test("a control rendered after the snapshot is named by the text its mutation added beside it", () => {
    const page = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "body", attributes: {}, childNodes: [] }] };
    const rr: RrwebEvent[] = [
      { type: 2, timestamp: T, data: { node: page } },
      // rrweb adds each node on its own, the text after (or before) its button.
      { type: 3, timestamp: T + 1, data: { source: 0, adds: [
        { parentId: 20, nextId: null, node: { type: 3, id: 21, textContent: "Clam" } },
        { parentId: 2, nextId: null, node: { type: 2, id: 20, tagName: "button", attributes: { class: "px-4" }, childNodes: [] } },
      ], removes: [], texts: [], attributes: [] } },
      { type: 3, timestamp: T + 2, data: { source: 0, adds: [], removes: [], texts: [{ id: 21, value: "Claim" }], attributes: [{ id: 20, attributes: { "aria-busy": "false" } }] } },
      { type: 3, timestamp: T + 3, data: { source: 2, type: 2, id: 20 } },
    ];
    const before = JSON.stringify(rr);
    expect(fromRrweb(rr).at(-1)).toMatchObject({ type: "click", label: "Claim", role: "button" });
    // The player replays the same events after this pass: they are left as they were.
    expect(JSON.stringify(rr)).toBe(before);
  });

  test("a card clicked as a whole is named by the start of its text", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const page = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "a", attributes: { href: "/x" }, childNodes: [{ type: 3, id: 3, textContent: words }] }] };
    const click = fromRrweb([{ type: 2, timestamp: T, data: { node: page } }, { type: 3, timestamp: T + 1, data: { source: 2, type: 2, id: 3 } }]).at(-1) as any;
    expect(click.label.length).toBeLessThanOrEqual(61);
    expect(click.label.endsWith("…")).toBe(true);
    expect(click.text).toBeUndefined();
  });

  test("garbage in, nothing out", () => {
    expect(fromRrweb([])).toEqual([]);
    expect(fromRrweb([{ type: 3, timestamp: 1, data: null }, { foo: 1 } as any])).toEqual([]);
  });
});

describe("parseReplayEvents", () => {
  test("keeps well formed events, clips them, and drops the rest", async () => {
    const { parseReplayEvents } = await import("./index");
    const out = parseReplayEvents({ events: [
      { type: "click", t: 5, label: "Go", selector: "button", role: "button" },
      { type: "input", t: 6, label: "Name", selector: "input", length: 4, value: "secret" },
      { type: "key", t: 7, key: "a" },
      { type: "console", t: 8, level: "log", message: "noise" },
      { type: "error", t: 9, message: "x".repeat(5000) },
      { type: "nope", t: 1 },
      { type: "nav", t: -1, url: "/" },
      null,
      { type: "mark", t: 10, name: "step", data: { big: "y".repeat(5000) } },
    ] });
    expect(out.map((e) => e.type)).toEqual(["click", "input", "error", "mark"]);
    expect(JSON.stringify(out)).not.toContain("secret");
    expect((out[2] as any).message.length).toBe(1000);
    expect((out[3] as any).data).toEqual({ _truncated: "5010 chars" });
    expect(parseReplayEvents("junk")).toEqual([]);
  });
});
