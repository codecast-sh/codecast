import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, VIEWER_ID } from "../../test-helpers/missingBackend";
installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();
const React = await import("react");
const { useLocation } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { mount, order, row, task, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;
let location = "";
function Probe() { const l = useLocation(); location = l.pathname + l.search; return null; }
const sam = { mine: false, user_id: "user-sam", owner: "Sam Teammate", owner_image: null, person_pos: null, ai_rank: null, rank_source: null };
const TEAMMATE_ONLY = [row(5, "Sharded engine", 1, [task("ct-51", "Shadow", "open", "high")], { ...sam })];
const setUi = (v: any) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));

test("viewer with no priorities of their own", async () => {
  setUi(undefined);
  const p = await mount(<><Probe />{view({ rows: TEAMMATE_ONLY })}</>, "/priorities");
  try {
    console.log("ADDR", location, "ORDER", JSON.stringify(order(p.container)));
    console.log("FACE", p.container.querySelector("[data-filter-face-text]")?.textContent);
    console.log("TEXT", p.container.textContent?.slice(0, 600));
  } finally { await p.unmount(); }
});

test("pref arrives after viewer (cold device)", async () => {
  setUi(undefined);
  const ROWS = [row(1, "Mine", 1, [task("ct-1", "x", "open", "high")]), ...TEAMMATE_ONLY];
  const p = await mount(<><Probe />{view({ rows: ROWS })}</>, "/priorities");
  try {
    console.log("BEFORE PREF", location, JSON.stringify(order(p.container)));
    await act(async () => { setUi({ filters: { people: [] } }); });
    console.log("AFTER PREF", location, JSON.stringify(order(p.container)));
  } finally { await p.unmount(); }
});
