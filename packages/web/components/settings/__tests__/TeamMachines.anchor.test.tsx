// ct-106892: an agent told a person "go to Settings → Team → Machines and press
// Join" in plain text, and they spent four minutes finding it. A link has to be
// able to take them there: /settings/team#machines opens Settings on Team with
// the Machines list (and each machine's Join button) scrolled into view, both
// when it is clicked in the app (the modal opens in place and hands the
// fragment over through rememberSettingsAnchor) and on a hard load (the
// fragment stays in the location).
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useConvex: () => ({ query: async () => undefined, mutation: async () => undefined }),
}));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { TeamMachines } = await import("../TeamMachines");
const { useInboxStore } = await import("../../../store/inboxStore");
const { rememberSettingsAnchor, clearSettingsAnchor } = await import("../../../lib/settingsSections");

const machine = {
  _id: "tm1", team_id: "team1", team_name: "Union", name: "union-team-armen", platform: "linux",
  admin_name: "Ashot", admin_linux_user: "ashot", admin_online: true, can_manage: false, load: null, members: [], created_at: 1,
};

let root: Root;
let scrolled: Element[] = [];

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  scrolled = [];
  (window as any).Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  clearSettingsAnchor();
  dom.reconfigure({ url: "https://codecast.test/" });
  useInboxStore.setState({ currentUser: { _id: "u2", name: "Armen", email: "armen@example.com" }, teamMachines: [machine], machineRoster: [] } as any);
});
afterEach(async () => { await act(async () => root.unmount()); clearSettingsAnchor(); });

async function mount() {
  await act(async () => root.render(<TeamMachines teamId="team1" />));
  await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
}

function landedOnMachines() {
  const target = document.getElementById("machines");
  expect(target, "Settings → Team draws no element a #machines link can land on").not.toBeNull();
  expect(target!.querySelector("[data-team-machine-join]"), "the #machines target does not hold the machine's Join button").not.toBeNull();
  expect(scrolled.some((el) => el === target || target!.contains(el) || el.contains(target!)), "opening /settings/team#machines does not scroll Machines into view").toBe(true);
}

test("a /settings/team#machines link clicked in the app lands on Machines with Join in view", async () => {
  rememberSettingsAnchor("/settings/team#machines");
  await mount();
  landedOnMachines();
});

test("a hard load of /settings/team#machines lands on Machines with Join in view", async () => {
  dom.reconfigure({ url: "https://codecast.test/settings/team#machines" });
  await mount();
  landedOnMachines();
});
