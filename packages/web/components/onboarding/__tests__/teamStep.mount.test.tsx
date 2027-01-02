// Step 1 of the first run, over each answer convex/teamDiscovery.ts gives a
// person about teams at their work domain: none open, an address still to
// prove, teams to ask into, free mail, and no answer yet. The whole SetupFlow
// is mounted, since the emailed code must not submit the team name's form.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/start", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "HTMLInputElement", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const { getFunctionName } = await import("convex/server");
const { ConvexError } = await import("convex/values");
const FOUND = "teamDiscovery:teamsForMyDomain";
const MINE = "teamDiscovery:myWorkDomain";
let answers: Record<string, any> = {};
const calls: Array<[string, any]> = [];
mock.module("../../../hooks/useQueryNoThrow", () => ({
  useQueryNoThrow: (ref: any) => ({ data: answers[getFunctionName(ref)], error: undefined, retry() {} }),
}));
const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useQuery: () => undefined,
  useConvex: () => ({ query: async () => null }),
  useMutation: (ref: any) => async (args: any) => { const name = getFunctionName(ref); calls.push([name, args]); if (answers[`${name}:throws`]) throw answers[`${name}:throws`]; return answers[`${name}:result`] ?? {}; },
}));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, back() {} }),
  usePathname: () => "/start",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

const { useInboxStore } = await import("../../../store/inboxStore");
const { SetupFlow } = await import("../SetupFlow");

const before = { teams: useInboxStore.getState().teams, currentUser: useInboxStore.getState().currentUser, createTeam: useInboxStore.getState().createTeam };
afterAll(() => useInboxStore.setState(before as any));

let root: Root;
let created: any[] = [];
const render = (mode: "welcome" | "create" = "welcome") => act(async () => root.render(<SetupFlow mode={mode} />));
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
const settle = () => new Promise((r) => setTimeout(r, 0));
const click = (label: string) => act(async () => { button(label)!.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })); await settle(); });
const type = (el: Element, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const NAMING = "Use your company's name";
const NONE_OPEN = "is open to join yet";

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  answers = {};
  calls.length = 0;
  created = [];
  useInboxStore.setState({
    teams: [],
    currentUser: { _id: "u1", name: "Pat", email: "pat@acme.dev" },
    createTeam: (args: any) => { created.push(args); return new Promise(() => {}); },
  } as any);
});
afterEach(async () => { await act(async () => root.unmount()); });

test("no team open at the domain is said, with how to name the first one", async () => {
  answers[MINE] = { domain: "acme.dev", proven: true };
  answers[FOUND] = null;
  await render();
  expect(text()).toContain("No team at @acme.dev is open to join yet.");
  expect(text()).toContain(NAMING);
});

test("an unproven address is offered the code before any name, then sees the teams", async () => {
  answers[MINE] = { domain: "acme.dev", proven: false };
  answers[FOUND] = { domain: "acme.dev", needs_proof: true, teams: [] };
  await render();
  expect(text()).toContain("@acme.dev may already have a team");
  expect(text()).not.toContain(NONE_OPEN);
  await type(document.querySelector("#teamName")!, "Acme Storage");

  await click("Email me a code");
  expect(text()).toContain("signs you out on other devices");
  const code = document.querySelector("input[aria-label=Code]") as HTMLInputElement;
  // The code's form stands alone: nested, its Enter would create the team.
  expect(code.closest("form")!.querySelector("#teamName")).toBeNull();
  expect(code.closest("form")!.parentElement!.closest("form")).toBeNull();

  answers["teamDiscovery:confirmWorkEmailCode:result"] = { proven: false, error: "That code is not right" };
  await type(code, "000000");
  await click("Confirm");
  expect(text()).toContain("That code is not right");

  answers["teamDiscovery:confirmWorkEmailCode:result"] = { proven: true };
  await type(document.querySelector("input[aria-label=Code]")!, "123456");
  await click("Confirm");
  expect(calls).toEqual([
    ["teamDiscovery:sendWorkEmailCode", {}],
    ["teamDiscovery:confirmWorkEmailCode", { code: "000000" }],
    ["teamDiscovery:confirmWorkEmailCode", { code: "123456" }],
  ]);
  expect(created).toEqual([]);

  answers[MINE] = { domain: "acme.dev", proven: true };
  answers[FOUND] = { domain: "acme.dev", needs_proof: false, teams: [{ _id: "t1", name: "Acme", member_count: 5, request: "none" }] };
  await render();
  expect(button("Ask to join")).toBeDefined();
  expect(document.querySelector("input[aria-label=Code]")).toBeNull();
  expect((document.querySelector("#teamName") as HTMLInputElement).value).toBe("Acme Storage");
});

test("an expired code can be sent again without losing the team name", async () => {
  answers[MINE] = { domain: "acme.dev", proven: false };
  answers[FOUND] = { domain: "acme.dev", needs_proof: true, teams: [] };
  answers["teamDiscovery:confirmWorkEmailCode:throws"] = new ConvexError({ message: "That code expired, send a new one" });
  await render();
  await type(document.querySelector("#teamName")!, "Acme");
  await click("Email me a code");
  await type(document.querySelector("input[aria-label=Code]")!, "123456");
  await click("Confirm");
  expect(text()).toContain("That code expired, send a new one");
  await click("Send a new code");
  expect(calls.filter(([n]) => n === "teamDiscovery:sendWorkEmailCode")).toHaveLength(2);
  expect(text()).not.toContain("That code expired");
  expect((document.querySelector("input[aria-label=Code]") as HTMLInputElement).value).toBe("");
  expect((document.querySelector("#teamName") as HTMLInputElement).value).toBe("Acme");
});

test("a team open at the domain is listed, without the none-open line", async () => {
  answers[MINE] = { domain: "acme.dev", proven: true };
  answers[FOUND] = { domain: "acme.dev", needs_proof: false, teams: [{ _id: "t1", name: "Acme", member_count: 5, request: "none" }] };
  await render();
  expect(text()).toContain("5 from @acme.dev");
  expect(text()).not.toContain(NONE_OPEN);
  // Naming a second team after the same company is not the advice here.
  expect(text()).not.toContain(NAMING);
  await click("Ask to join");
  expect(calls).toEqual([["teamDiscovery:requestToJoin", { team_id: "t1" }]]);
});

test("nothing claims there is no team while that is unknown or untrue", async () => {
  answers[MINE] = { domain: "acme.dev", proven: true };
  // Loading or failed.
  await render();
  expect(text()).not.toContain(NONE_OPEN);
  // A team exists and declined them.
  answers[FOUND] = { domain: "acme.dev", needs_proof: false, teams: [{ _id: "t1", name: "Acme", member_count: 5, request: "declined" }] };
  await render();
  expect(text()).not.toContain(NONE_OPEN);
  // An admin let them in while the page was open, so the list emptied.
  answers[FOUND] = null;
  await act(async () => useInboxStore.setState({ teams: [{ _id: "t1", name: "Acme" }] } as any));
  await render();
  expect(text()).not.toContain(NONE_OPEN);
  expect(text()).not.toContain(NAMING);
});

test("free mail and a later team see neither line", async () => {
  answers[MINE] = { domain: null, proven: false };
  answers[FOUND] = null;
  await render();
  expect(text()).not.toContain(NONE_OPEN);
  expect(text()).not.toContain(NAMING);
  answers[MINE] = { domain: "acme.dev", proven: true };
  await render("create");
  expect(text()).not.toContain(NONE_OPEN);
  expect(text()).not.toContain(NAMING);
});
