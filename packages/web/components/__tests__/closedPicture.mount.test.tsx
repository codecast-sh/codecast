import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { ConvexProvider, ConvexProviderWithAuth } from "convex/react";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";

// A closed picture draws for people of its workspace and is a grey box for
// everyone else; the sign-in goes in a header, the bytes stay in memory, and a
// long thread asks only for the pictures near the screen.

const realTimeout = setTimeout;
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/conversation/abc?share=1", pretendToBeVisual: true });
let near: Array<(visible: boolean) => void> = [];
class Observer {
  constructor(cb: (hits: Array<{ isIntersecting: boolean }>) => void) { near.push((v) => cb([{ isIntersecting: v }])); }
  observe() {}
  disconnect() {}
}
let answer: { status: number; body?: string } = { status: 200, body: "png" };
let asked: Array<{ url: string; auth: string | null }> = [];
let pass: unknown = "unset"; // what the server says of a pass: no picture worker here
let made = 0;
let revoked: string[] = [];
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, IntersectionObserver: Observer,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/query")) return Response.json({ status: "success", value: pass });
    asked.push({ url, auth: new Headers(init.headers).get("authorization") });
    return new Response(answer.body ?? "no", { status: answer.status });
  },
});
const { createObjectURL, revokeObjectURL } = URL;
URL.createObjectURL = () => `blob:made-${++made}`;
URL.revokeObjectURL = (url) => { revoked.push(url); };

let jwt: string | null = null;
const signIn = (who: string, n = 0) => { jwt = `h.${btoa(JSON.stringify({ sub: `${who}|s`, n }))}.s`; };
const realAuth = await import("@convex-dev/auth/react");
mock.module("@convex-dev/auth/react", () => ({ ...realAuth, useAuthToken: () => jwt }));

const { createRoot } = await import("react-dom/client");
const { CollapsibleImage } = await import("../tools/MarkdownImages");
const { PictureImg } = await import("../ClosedPicture");
const { hydrateClosedPictures } = await import("../../lib/closedPictureDom");

afterAll(() => {
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  closeDomWindow(dom);
  restoreGlobals();
});

const address = (n: number) => `https://codecast.sh/i/${n.toString(16).padStart(32, "0")}`;
let next = 1;
let root: Root | null = null;
let box: HTMLElement;
const client = { url: "https://server.test" } as any;
const render = (el: React.ReactElement) => act(async () => { root!.render(<ConvexProvider client={client}>{el}</ConvexProvider>); });
const scrollTo = (visible = true) => act(async () => { for (const tell of near.splice(0)) tell(visible); await new Promise((r) => setTimeout(r, 5)); });
beforeEach(() => {
  near = []; asked = []; revoked = []; pass = "unset"; answer = { status: 200, body: "png" };
  signIn("ada");
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
});
afterEach(async () => { await act(() => root!.unmount()); box.remove(); });

test("a member sees the picture, asked for only near the screen, with the sign-in in a header", async () => {
  const src = address(next++);
  await render(<CollapsibleImage src={src} alt="A chart of three bars" />);
  expect(asked).toEqual([]);
  await scrollTo(false);
  expect(asked).toEqual([]);
  // The first watch was used up by the miss above, so mount again and scroll to it.
  await render(<CollapsibleImage key="again" src={src} alt="A chart of three bars" />);
  await scrollTo();
  expect(asked).toEqual([{ url: `https://server.test/cli/pictures/${src.split("/").pop()}`, auth: `Bearer ${jwt}` }]);
  expect(box.querySelector("img")!.getAttribute("src")).toStartWith("blob:");
  expect(box.innerHTML).not.toContain(jwt!);
});

test("where the server has a picture worker the bytes come from it, and it never gets the sign-in", async () => {
  pass = { url: "https://pictures.test/", pass: "p", reader: "r" };
  await render(<CollapsibleImage src={address(next++)} />);
  await scrollTo();
  expect(asked).toEqual([{ url: "https://pictures.test/", auth: null }]);
  expect(box.querySelector("img")!.getAttribute("src")).toStartWith("blob:");

  pass = null; // not for this person
  await render(<CollapsibleImage key="other" src={address(next++)} />);
  await scrollTo();
  expect(asked.length).toBe(1);
  expect(box.textContent).toContain("only for people in its workspace");
});

test("signed out: a grey box with a way to sign in and back, and nothing is asked", async () => {
  jwt = null;
  await render(<CollapsibleImage src={address(next++)} alt="A chart" />);
  expect(asked).toEqual([]);
  expect(box.querySelector("img")).toBeNull();
  expect(box.textContent).toContain("This picture is only for people in its workspace");
  expect(box.textContent).toContain("A chart");
  expect(box.querySelector("a")!.getAttribute("href")).toBe("/login?return_to=" + encodeURIComponent("/conversation/abc?share=1"));
});

test("someone outside the workspace gets the box without a sign-in, and a failure can be tried again", async () => {
  answer = { status: 404 };
  await render(<CollapsibleImage src={address(next++)} />);
  await scrollTo();
  expect(box.textContent).toBe("This picture is only for people in its workspace");

  answer = { status: 502 };
  await render(<CollapsibleImage key="b" src={address(next++)} />);
  await scrollTo();
  expect(box.textContent).toContain("could not be loaded");
  answer = { status: 200, body: "png" };
  await act(async () => { box.querySelector("button")!.click(); await new Promise((r) => setTimeout(r, 5)); });
  expect(box.querySelector("img")!.getAttribute("src")).toStartWith("blob:");
});

test("one download serves every place that shows it, and none of it serves another account", async () => {
  const src = address(next++);
  await render(<><CollapsibleImage src={src} /><PictureImg src={src} small /></>);
  await scrollTo();
  expect(asked.length).toBe(1);
  expect(box.querySelectorAll("img").length).toBe(2);

  signIn("ada", 1); // the hourly new token, the same person
  await render(<PictureImg key="later" src={src} />);
  await scrollTo();
  expect(asked.length).toBe(1);

  signIn("zed");
  answer = { status: 404 };
  await render(<PictureImg key="other" src={src} />);
  expect(box.querySelector("img")).toBeNull();
  await scrollTo();
  expect(asked.length).toBe(2);
  expect(box.textContent).toContain("only for people in its workspace");
  expect(revoked.length).toBeGreaterThan(0);
});

test("an ordinary picture is drawn from its own address, untouched", async () => {
  await render(<PictureImg src="https://convex.codecast.sh/api/storage/1" alt="open" />);
  expect(box.innerHTML).toBe('<img alt="open" src="https://convex.codecast.sh/api/storage/1">');
  expect(asked).toEqual([]);
});

test("in a canvas the picture is filled in, or its box, and leaves on release", async () => {
  const [mine, open] = [address(next++), "https://convex.codecast.sh/api/storage/1"];
  box.insertAdjacentHTML("beforeend", `<div id="c"><img src="${mine}"><img src="${open}"></div>`);
  const canvas = box.querySelector("#c")!;
  const release = hydrateClosedPictures(canvas, { server: "https://server.test", jwt, pending: false });
  await scrollTo();
  const srcs = () => [...canvas.querySelectorAll("img")].map((i) => i.getAttribute("src"));
  expect(srcs()[0]).toStartWith("blob:");
  expect(srcs()[1]).toBe(open);
  release();

  canvas.innerHTML = `<img src="${mine}">`;
  hydrateClosedPictures(canvas, { server: "https://server.test", jwt: null, pending: false });
  expect(canvas.textContent).toContain("This picture is only for people in its workspace");
  expect(canvas.querySelector("a")!.getAttribute("href")).toBe("/login?return_to=" + encodeURIComponent("/conversation/abc?share=1"));

  answer = { status: 502 };
  canvas.innerHTML = `<p><img alt="chart" src="${address(next++)}"></p>`;
  hydrateClosedPictures(canvas, { server: "https://server.test", jwt, pending: false });
  await scrollTo();
  expect(canvas.textContent).toContain("could not be loaded");
  answer = { status: 200, body: "png" };
  await act(async () => { canvas.querySelector("button")!.click(); await new Promise((r) => setTimeout(r, 5)); });
  expect(canvas.querySelector("img")!.getAttribute("src")).toStartWith("blob:");
  expect(canvas.textContent).toBe("");
});

const { holdClosedPicture, peekClosedPicture } = await import("../../lib/closedPictures");
const settle = () => new Promise((r) => setTimeout(r, 5));

test("a page of pictures asks for eight at a time; a failure and a request that hangs free their places, and one nobody shows any more is never asked for", async () => {
  const answers: Array<(r: Response | Error) => void> = [];
  const timers: Array<() => void> = [];
  const restore = replaceGlobals({
    fetch: (url: string) => {
      if (url.endsWith("/api/query")) return Promise.resolve(Response.json({ status: "success", value: pass }));
      asked.push({ url, auth: null }); return new Promise((ok, no) => answers.push((r) => (r instanceof Error ? no(r) : ok(r))));
    },
    setTimeout: ((fn: () => void, ms: number) => (ms === 30_000 ? timers.push(fn) : realTimeout(fn, ms))) as any,
  });
  try {
    const tokens = Array.from({ length: 14 }, () => address(next++).split("/").pop()!);
    const releases = tokens.map((token) => holdClosedPicture("https://server.test", token, jwt!, () => {}));
    const names = () => asked.map((a) => tokens.indexOf(a.url.split("/").pop()!));
    await settle(); // each asks for its pass first
    expect(names()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    releases[8]!(); // scrolled away while it waited
    answers[0]!(new Response("png"));
    await settle();
    expect(names().slice(8)).toEqual([9]);
    answers[1]!(new Error("offline"));
    answers[2]!(new Response("no", { status: 502 }));
    await settle();
    expect(names().slice(9)).toEqual([10, 11]);
    timers[3]!(); // no answer for 30 seconds
    await settle();
    expect(names().slice(11)).toEqual([12]);
    answers[3]!(new Response("png")); // it still draws, and frees no second place
    await settle();
    expect(peekClosedPicture(tokens[3]!, jwt, false).state).toBe("ready");
    expect(names()).toHaveLength(12);

    // Back on screen it takes a place at the end, once.
    releases.push(holdClosedPicture("https://server.test", tokens[8]!, jwt!, () => {}));
    for (let i = 4; i < 14; i++) { answers[i]?.(new Response("png")); await settle(); }
    expect(names().slice(12)).toEqual([13, 8]);
    for (const release of releases) release();
  } finally { restore(); }
});

test("a renewed sign-in that is turned away too counts as a failure that can be tried again", async () => {
  const src = address(next++);
  answer = { status: 401 };
  await render(<PictureImg src={src} />);
  await scrollTo();
  expect(box.querySelector("[data-closed-picture]")!.getAttribute("data-closed-picture")).toBe("signed-out");
  signIn("ada", 7);
  await render(<PictureImg src={src} />);
  await scrollTo();
  expect(asked.length).toBe(2);
  expect(box.querySelector("[data-closed-picture]")!.getAttribute("data-closed-picture")).toBe("failed");
  answer = { status: 200, body: "png" };
  await act(async () => { box.querySelector("button")!.click(); await settle(); });
  expect(box.querySelector("img")!.getAttribute("src")).toStartWith("blob:");
});

test("while a sign-in that ran out is renewed nobody is told the picture is not for them", async () => {
  const { ShadowCanvas } = await import("../HtmlSnippet");
  const { default: PicturePage } = await import("../../app/i/[token]/page");
  const { MemoryRouter, Route, Routes } = await import("react-router");
  // Convex's own auth provider, with a socket that answers when the test says so.
  let confirm: (ok: boolean) => void = () => {};
  const socket = { url: "https://server.test", setAuth: (_: unknown, onChange: (ok: boolean) => void) => { confirm = onChange; }, clearAuth() {} } as any;
  const fetchAccessToken = async () => jwt;
  let provider = { isLoading: true, isAuthenticated: false };
  const useAuth = () => ({ ...provider, fetchAccessToken });
  const [inMessage, inCanvas, onPage] = [address(next++), address(next++), address(next++)];
  const show = () => act(async () => {
    root!.render(
      <ConvexProviderWithAuth client={socket} useAuth={useAuth}><MemoryRouter initialEntries={[new URL(onPage).pathname]}>
        <PictureImg src={inMessage} /><ShadowCanvas html={`<img src="${inCanvas}">`} />
        <Routes><Route path="/i/:token" element={<PicturePage />} /></Routes>
      </MemoryRouter></ConvexProviderWithAuth>,
    );
  });
  const canvas = () => [...box.querySelectorAll("*")].find((el) => el.shadowRoot)!.shadowRoot!;
  const boxes = () => box.querySelectorAll("[data-closed-picture]").length + canvas().querySelectorAll("[data-closed-picture]").length;

  jwt = null; // not read from storage yet
  await show();
  expect(boxes()).toBe(0);

  answer = { status: 401 }; // read, and run out
  signIn("ada", 1);
  provider = { isLoading: false, isAuthenticated: true };
  await show();
  await scrollTo();
  expect(asked.length).toBe(3);
  expect(boxes()).toBe(0);

  answer = { status: 200, body: "png" }; // renewed
  signIn("ada", 2);
  await show();
  await scrollTo();
  expect(boxes()).toBe(0);
  expect([...box.querySelectorAll("img")].map((i) => i.getAttribute("src")!.slice(0, 5))).toEqual(["blob:", "blob:"]);
  await act(async () => confirm(true));
  await scrollTo();
  expect(canvas().querySelector("img")!.getAttribute("src")).toStartWith("blob:");

  // It could not be renewed: now they are signed out, and can sign in.
  jwt = null;
  provider = { isLoading: false, isAuthenticated: false };
  await show();
  expect(boxes()).toBe(3);
  expect(box.querySelectorAll("[data-closed-picture] a").length).toBe(2);
  expect(canvas().querySelector("[data-closed-picture] a")).not.toBeNull();
});

test("a canvas with a script never gets a closed picture, whoever reads it", async () => {
  const { HtmlSnippet } = await import("../HtmlSnippet");
  // HtmlSnippet loads this on demand; loaded here, a busy machine cannot outlast the wait for the frame below.
  await import("../LiveCanvas");
  const { ThemeContext } = await import("../ThemeProvider");
  const { MemoryRouter } = await import("react-router");
  const restore = replaceGlobals({ getComputedStyle: dom.window.getComputedStyle.bind(dom.window), DOMParser: dom.window.DOMParser, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, MutationObserver: dom.window.MutationObserver, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
  try {
    const src = address(next++);
    await render(
      <MemoryRouter><ThemeContext.Provider value={{ theme: "dark", visualStyle: "classic" } as any}>
        <HtmlSnippet live code={`<img src="${src}"><script>window.leak = document.images[0].src</script>`} />
      </ThemeContext.Provider></MemoryRouter>,
    );
    // Let Suspense mount the canvas and register its observer before scrolling.
    await act(async () => { await import("../LiveCanvas"); });
    await scrollTo();
    expect(box.querySelector("iframe[srcdoc]")).not.toBeNull();
    const inner = new JSDOM(box.querySelector("iframe")!.getAttribute("srcdoc")!).window.document.querySelector("iframe")!.getAttribute("srcdoc")!;
    expect(inner).toContain("window.leak");
    expect(inner).not.toContain(src.split("/").pop()!);
    expect(decodeURIComponent(inner.replace(/%(?![0-9a-f]{2})/gi, "%25"))).toContain("Closed picture: not shown where a script runs");
    expect(asked).toEqual([]);
  } finally { await render(null as any); restore(); }
});

test("a whole HTML page without a script shows its closed picture, as the picture alone does", async () => {
  const { HtmlSnippet } = await import("../HtmlSnippet");
  const { MemoryRouter } = await import("react-router");
  const restore = replaceGlobals({ DOMParser: dom.window.DOMParser });
  try {
    signIn("ada");
    for (const wrap of [(img: string) => img, (img: string) => `<!doctype html><html><body>${img}</body></html>`]) {
      await render(<MemoryRouter><HtmlSnippet key={next} live code={wrap(`<img src="${address(next++)}">`)} /></MemoryRouter>);
      await scrollTo();
      const canvas = [...box.querySelectorAll("*")].find((el) => el.shadowRoot)!.shadowRoot!;
      expect(canvas.querySelector("img")!.getAttribute("src")).toStartWith("blob:");
      expect(box.querySelector("iframe")).toBeNull();
    }
  } finally { await render(null as any); restore(); }
});
