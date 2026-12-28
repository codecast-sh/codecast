import { afterAll, expect, test, mock } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";
import type { ConversationData } from "./types";
import { mockInboxStore } from "../__tests__/mockInboxStore";
mockInboxStore(() => ({ userMessages: {} }));
installModernDom();

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const convex = { ...await import("convex/react") };
const query = { ...await import("../../hooks/useQueryNoThrow") };
afterAll(() => {
  mock.module("convex/react", () => convex);
  mock.module("../../hooks/useQueryNoThrow", () => query);
});
const generated = mock(async () => {});
mock.module("convex/react", () => ({ ...convex, useAction: () => generated }));
const overview = {
  now: "Draft saved", through: 20,
  steps: [
    { id: "one", at: 10, human: true, text: "Send the invoice." },
    { id: "two", at: 20, human: true, text: "Draft only." },
  ],
};
mock.module("../../hooks/useQueryNoThrow", () => ({
  ...query, useQueryNoThrow: () => ({ data: { overview, due: 0 } }),
}));
const { SessionOverview, useOverviewToggle, RolePanel } = await import("./SessionOverview");
const jump = mock(() => {});
const session = {
  _id: "example",
  messages: [
    { role: "user", timestamp: 10, content: "Send invoice", _id: "one" },
    { role: "user", timestamp: 30, content: "Use the new address", _id: "three" },
  ],
} as unknown as ConversationData;

function Page() {
  const { toggle, open, close } = useOverviewToggle(true);
  return <>{toggle}{open && <SessionOverview conversation={session} close={close} jump={jump} />}</>;
}

test("remembers the panel, yields to a role brief, shows new direction and jumps to the right message", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const click = async (selector: string) => React.act(async () => {
    document.querySelector<HTMLButtonElement>(selector)!.click();
  });
  try {
    await React.act(async () => root.render(<Page />));
    await click("[aria-expanded=false]");
    expect(localStorage.getItem("cc.sessionOverview.open")).toBe("1");
    expect(document.querySelectorAll("li")).toHaveLength(3);
    expect(document.body.textContent).toContain("Use the new address");
    expect(document.body.textContent).not.toContain("Draft saved");
    await click("li:nth-child(2) button");
    expect(jump).toHaveBeenCalledWith("two", 20);
    await React.act(async () => root.render(<RolePanel.Provider value={() => {}}><Page /></RolePanel.Provider>));
    expect(document.querySelector("aside")).toBeNull();
    await React.act(async () => root.render(<Page />));
    expect(document.querySelector("aside")).toBeTruthy();
    await click("[aria-label='Dismiss overview']");
    expect(localStorage.getItem("cc.sessionOverview.open")).toBe("0");
    expect(generated).not.toHaveBeenCalled();
  } finally {
    await React.act(async () => root.unmount());
  }
});
