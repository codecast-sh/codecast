// The trigger form for a trigger the viewer does not own (ct-95585 review):
// what it runs (prompt, agent, read-only, checkout) is locked, so the form
// never offers a change the server refuses; the title and the schedule stay
// the viewer's to change. The owner's form is unlocked.
import { expect, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { TriggerForm } = await import("./page");

const convex = offlineConvexClient();
const trigger = { _id: "tr1", short_id: "tr-1", user_id: "users_samvit", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "grok", mode: "apply", project_path: "/repo" };

async function formFor(viewer: string) {
  useInboxStore.setState({ currentUser: { _id: viewer } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm editTask={trigger} onClose={() => {}} /></MemoryRouter>
    </ConvexProvider>,
  ));
  const q = (sel: string) => host.querySelector(sel) as HTMLInputElement | null;
  return {
    prompt: q("textarea"),
    title: q('input[placeholder^="Optional: named"]'),
    project: q('input[list="trigger-project-roots"]'),
    readOnly: q('input[type="checkbox"]'),
    agent: host.querySelector('select[aria-label="Agent"]') as HTMLSelectElement,
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

test("a teammate's form locks what the trigger runs and leaves its title open", async () => {
  const f = await formFor("users_mate");
  expect(f.prompt!.disabled).toBe(true);
  expect(f.project!.disabled).toBe(true);
  // grok cannot be fenced read-only, so the box is not offered at all.
  expect(f.readOnly).toBeNull();
  expect(f.agent.value).toBe("grok");
  expect(f.agent.disabled).toBe(true);
  expect(f.agent.title).toBe("Only its owner can change this");
  expect(f.prompt!.getAttribute("title")).toBe("Only its owner can change this");
  expect(f.title!.disabled).toBe(false);
  await f.unmount();
});

test("the owner's form is unlocked", async () => {
  const f = await formFor("users_samvit");
  expect(f.prompt!.disabled).toBe(false);
  expect(f.project!.disabled).toBe(false);
  expect(f.readOnly).toBeNull();
  expect(f.agent.disabled).toBe(false);
  await f.unmount();
});
