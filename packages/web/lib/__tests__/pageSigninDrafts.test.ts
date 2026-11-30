import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { brandArtifactHtml } from "@codecast/convex/convex/artifactPages";

// A published page's bar script, run as a browser runs it: signing in from the
// discussion carries unsent drafts to the sign-in relay and back, and the
// identity the relay hands over never stays in the address.
const ORIGIN = "https://pages.test";
const html = brandArtifactHtml("<html><head><title>T</title></head><body><p>Some text.</p></body></html>", {
  title: "Test page",
  updatedAt: 0,
  shareUrl: "https://codecast.test/a/abc123",
  slug: "abc123",
  metaUrl: `${ORIGIN}/cli/a/abc123?meta=1`,
  apiBase: ORIGIN,
  version: 1,
  currentVersion: 1,
  commentCount: 0,
});

function load(hash: string, identity: Record<string, unknown> = { name: "Ada Lovelace", roster: [] }) {
  // Parsed first, then each inline script run in order: bun's vm cannot run them during the parse.
  const dom = new JSDOM(html, { url: `${ORIGIN}/abc123${hash}`, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
  w.fetch = (url: string) =>
    Promise.resolve({ json: () => Promise.resolve(String(url).endsWith("/cli/artifacts/identity") ? identity : { comments: [] }) });
  for (const s of [...w.document.querySelectorAll("script:not([src])")]) w.eval(s.textContent);
  return w;
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const draftTexts = (w: any) => [...w.document.querySelectorAll("#__cc_cpanel textarea")].map((t: any) => t.value);

describe("published page sign-in", () => {
  test("Sign in carries unsent drafts in the relay's own fragment, never its query", async () => {
    const w = load("");
    await settle();
    w.document.getElementById("__cc_cbtn").click();
    const note = [...w.document.querySelectorAll("#__cc_cpanel button")].find((b: any) => /General note/.test(b.textContent));
    note.click();
    const ta = w.document.querySelector("#__cc_cpanel textarea");
    ta.value = "Keep this note";
    ta.dispatchEvent(new w.Event("input"));
    const link = w.document.querySelector("#__cc_cpanel .__cc_signin");
    link.dispatchEvent(new w.MouseEvent("click", { cancelable: true }));
    const relay = new URL(link.href);
    expect(relay.pathname).toBe("/pages/auth");
    expect(relay.searchParams.get("back")).not.toContain("Keep this note");
    expect(JSON.parse(new URLSearchParams(relay.hash.slice(1)).get("dr")!)).toEqual([{ text: "Keep this note", anchor: null }]);
    await settle();
    w.close();
  });

  test("coming back signed in restores the drafts and takes the identity off the address", async () => {
    const dr = encodeURIComponent(JSON.stringify([{ text: "Keep this note", anchor: null }]));
    const w = load(`#i=tok123&dr=${dr}`);
    expect(w.location.hash).toBe("");
    await settle();
    expect(draftTexts(w)).toEqual(["Keep this note"]);
    expect(w.document.querySelector("#__cc_cpanel .__cc_meid").title).toBe("Commenting as Ada Lovelace");
    w.close();
  });

  test("drafts in a link that did not come from signing in fill nothing", async () => {
    const dr = encodeURIComponent(JSON.stringify([{ text: "Planted text", anchor: null }]));
    const w = load(`#dr=${dr}`);
    expect(w.location.hash).toBe("");
    await settle();
    expect(draftTexts(w)).toEqual([]);
    w.close();
  });

  test("drafts with an identity the server refuses fill nothing", async () => {
    const dr = encodeURIComponent(JSON.stringify([{ text: "Planted text", anchor: null }]));
    const w = load(`#i=forged&dr=${dr}`, { error: "bad token" });
    await settle();
    expect(draftTexts(w)).toEqual([]);
    w.close();
  });
});
