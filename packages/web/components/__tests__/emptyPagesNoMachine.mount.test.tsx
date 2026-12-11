// A PAGE THAT IS EMPTY ONLY BECAUSE NO MACHINE IS CONNECTED SAYS SO, AND
// OFFERS SETUP RIGHT THERE (ct-108879).
//
// A new customer with no CLI toured Decisions, Chat, Calls and the session
// rail, met "Nothing needs you.", "No channels yet", "No calls yet" and "No
// active sessions", and left without reaching setup. Each surface is mounted
// on its own (outside the dashboard shell, so the shell's SetupPromptBanner
// cannot answer for it) over the real store and components, with every list
// it reads answered empty:
//
//   no machine   the empty state names the missing machine and carries a
//                control that starts setup (a link to /settings/cli, or the
//                "Set up this machine" button)
//   a machine    the same empty state offers no setup: the person already
//                did it, and the page reads as it does today
//
// "Connected" is the fact hooks/useSetupProgress reads: the viewer's
// cli_version / daemon_last_seen, or a local machine in the roster.
// Run: cd packages/web && bun test --isolate components/__tests__/emptyPagesNoMachine.mount.test.tsx
import { expect, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, VIEWER_ID, type MountedSurface } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/inbox");
await installMissingBackend({
  answers: {
    "chat:listChannels": [],
    "transcripts:webListCalls": [],
  },
});
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={typeof href === "string" ? href : String(href?.pathname ?? "")} {...props}>{children}</a>,
}));
// The pages mount without the dashboard chrome: the sidebar's own setup
// meter must not answer for the page's empty state.
const dashboard = { ...(await import("../DashboardLayout")) };
mock.module("../DashboardLayout", () => ({ ...dashboard, DashboardLayout: ({ children }: any) => <>{children}</> }));
await seedViewer();

const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");
const { DecisionsPage } = await import("../decisions/DecisionsPage");
const { default: ChatPage } = await import("../../app/chat/page");
const { default: CallsPage } = await import("../../app/calls/page");

function setConnected(connected: boolean) {
  const base = { _id: VIEWER_ID, name: "Dana Viewer", email: "dana@degrade.test", username: "dana" };
  useInboxStore.setState({
    currentUser: connected ? { ...base, cli_version: "1.1.398", daemon_last_seen: Date.now() } : base,
    machineRoster: connected ? [{ device_id: "laptop", hostname: "laptop", label: "laptop", platform: "darwin", is_remote: false, online: true, last_seen: Date.now() }] : [],
  } as any);
}

const SURFACES: { name: string; path: string; empty: RegExp; node: () => React.ReactNode }[] = [
  { name: "session rail", path: "/inbox", empty: /No active sessions/, node: () => <SessionListPanel /> },
  { name: "decisions", path: "/decisions", empty: /Nothing waits on you/, node: () => <DecisionsPage /> },
  { name: "chat", path: "/chat", empty: /No channels yet/, node: () => <ChatPage /> },
  { name: "calls", path: "/calls", empty: /No calls yet/, node: () => <CallsPage /> },
];

async function mount(path: string, node: React.ReactNode): Promise<MountedSurface> {
  return mountSurface(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

// A control that starts setup: a link to the CLI setup page, or the
// one-click "Set up this machine" flow.
function setupControl(page: MountedSurface): Element | null {
  const link = page.container.querySelector('a[href^="/settings/cli"]');
  if (link) return link;
  return [...page.container.querySelectorAll("button")].find((b) => /set up this machine/i.test(b.textContent ?? "")) ?? null;
}

for (const surface of SURFACES) {
  test(`${surface.name}: empty with no machine connected, it says why and offers setup`, async () => {
    setConnected(false);
    const page = await mount(surface.path, surface.node());
    try {
      // On base this surface shows its ordinary empty state; after the fix it
      // may replace that copy, so the empty copy is not asserted here.
      const text = page.text();
      expect({ surface: surface.name, saysNoMachine: /machine/i.test(text), text: text.slice(0, 300) })
        .toMatchObject({ saysNoMachine: true });
      expect(setupControl(page)).not.toBeNull();
    } finally {
      await page.unmount();
    }
  }, 60_000);

  test(`${surface.name}: empty with a machine connected, it offers no setup`, async () => {
    setConnected(true);
    const page = await mount(surface.path, surface.node());
    try {
      expect(page.text()).toMatch(surface.empty);
      expect(setupControl(page)).toBeNull();
    } finally {
      await page.unmount();
    }
  }, 60_000);
}
