// A copy of a pinned trigger shows the pin it will carry (the server takes it off the original), and only while the
// copy is on an agent that can take one. The form never lets a person type an account.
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
const pinned = { _id: "tr1", short_id: "tr-1", user_id: "users_samvit", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", cc_account: "work", mode: "apply", project_path: "/repo" };

async function mount(props: Record<string, unknown>) {
  useInboxStore.setState({ currentUser: { _id: "users_samvit" } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}
const pinText = (host: HTMLElement) => [...host.querySelectorAll("span")].find((s) => s.textContent === "account work");

test("a copy shows the pin it carries, and drops it with the agent that cannot take it", async () => {
  const f = await mount({ seedTask: pinned });
  expect(pinText(f.host)).toBeTruthy();
  const codex = [...f.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "codex")!;
  await act(async () => (codex as HTMLButtonElement).click());
  expect(pinText(f.host)).toBeUndefined();
  await f.unmount();
});

test("a copy of a teammate's pinned trigger says it has no pin, and sends none", async () => {
  const f = await mount({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } });
  expect(pinText(f.host)).toBeUndefined();
  expect([...f.host.querySelectorAll("span")].some((s) => s.textContent === "no pin")).toBe(true);
  await f.unmount();
});

test("a new trigger and an edit show none", async () => {
  const fresh = await mount({});
  expect(pinText(fresh.host)).toBeUndefined();
  await fresh.unmount();
  const edit = await mount({ editTask: pinned });
  expect(pinText(edit.host)).toBeUndefined();
  await edit.unmount();
});
