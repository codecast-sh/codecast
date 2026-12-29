// installFromDesktop shows what the desktop host says when it turns an install
// down (a Mac, a server that needs a page host of its own): its words, not a
// generic failure.
import assert from "node:assert/strict";
import { mock, test } from "bun:test";

const toasts: string[] = [];
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(() => {}, { error: (m: string) => { toasts.push(m); } }),
}));
const { installFromDesktop } = await import("../useInstalledApps");

const info = { slug: "k3j2h4", title: "Vitals", version: 1, app: { name: "Vitals" } };
const convex = { query: async () => info } as never;
const bridge = (answer: unknown) => ({ install: async () => answer }) as never;

test("a turned-down install shows the host's words", async () => {
  toasts.length = 0;
  await installFromDesktop(convex, bridge({ installed: false, refused: "Your proxy needs access headers, so the pages must open from a host of their own." }), "k3j2h4", {});
  assert.deepEqual(toasts, ["Your proxy needs access headers, so the pages must open from a host of their own."]);
});

test("an install that went through, or was closed, shows nothing; a host that answers nothing is as before", async () => {
  toasts.length = 0;
  for (const answer of [{ installed: true, slug: "k3j2h4" }, { installed: false }, undefined]) await installFromDesktop(convex, bridge(answer), "k3j2h4", {});
  assert.deepEqual(toasts, []);
});

test("a host that throws is the generic message", async () => {
  toasts.length = 0;
  await installFromDesktop(convex, { install: async () => { throw new Error("boom"); } } as never, "k3j2h4", {});
  assert.deepEqual(toasts, ["Couldn't reach the page to install it"]);
});
