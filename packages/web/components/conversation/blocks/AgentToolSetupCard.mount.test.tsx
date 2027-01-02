import "fake-indexeddb/auto";
import { afterEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { installModernDom } from "../../../test-helpers/modernDom";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = installModernDom();
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { AgentToolSetupCard } = await import("./AgentToolSetupCard");
const { SharedBlockerCard } = await import("../../inbox/SharedBlockerCard");

let serial = 0;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

// Only the network boundary is replaced. Both real cards, the setup hook,
// effects, shared cache, query hook and command watcher run as in the app.
async function mount(surface: "transcript" | "inbox") {
  const id = `setup-permission-${++serial}`;
  const client = offlineConvexClient();
  let machine: unknown;
  const listeners = new Set<() => void>();
  const commands: Array<Record<string, unknown>> = [];
  client.watchQuery = ((query: any) => ({
    onUpdate: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    localQueryResult: () => getFunctionName(query) === "devices:getConversationMachine" ? machine : undefined,
    localQueryLogs: () => undefined,
    journal: () => undefined,
  })) as any;
  client.mutation = (async (_query: any, args: Record<string, unknown>) => {
    commands.push(args);
    return { command_id: `command-${commands.length}` };
  }) as any;
  const host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
    await client.close();
  };
  await act(async () => root.render(
    <ConvexProvider client={client}>
      {surface === "transcript"
        ? <AgentToolSetupCard tool="browser" conversationId={id} />
        : <SharedBlockerCard group={{ key: id, tool: "browser", since: 1, sessions: [{ _id: id, title: "Waiting session" }] } as any} onOpen={() => {}} />}
    </ConvexProvider>,
  ));
  return {
    commands,
    host,
    async answer(value: unknown) {
      await act(async () => { machine = value; for (const cb of [...listeners]) cb(); });
    },
  };
}

for (const surface of ["transcript", "inbox"] as const) {
  describe(`${surface} setup permission`, () => {
    test("an unresolved lookup sends no command; a teammate's machine stays read-only", async () => {
      const page = await mount(surface);
      expect(page.commands).toHaveLength(0);
      await page.answer({ is_mine: false, label: "Teammate's Mac" });
      expect(page.commands).toHaveLength(0);
      expect(page.host.textContent).toContain("Whoever runs this session can set it up");
      expect(page.host.querySelector('button[aria-label="Check again"]')).toBeNull();
    });

    test("a missing machine stays read-only", async () => {
      const page = await mount(surface);
      await page.answer(null);
      expect(page.commands).toHaveLength(0);
    });

    test("a failed lookup sends no command", async () => {
      const page = await mount(surface);
      await page.answer(new Error("Machine lookup failed"));
      expect(page.commands).toHaveLength(0);
    });

    test("confirmed ownership starts one shared check", async () => {
      const page = await mount(surface);
      expect(page.commands).toHaveLength(0);
      await page.answer({ is_mine: true, label: "My Mac" });
      expect(page.commands).toHaveLength(1);
      expect(page.commands[0]).toMatchObject({ tool: "browser", op: "check" });
      await page.answer({ is_mine: true, label: "My renamed Mac" });
      expect(page.commands).toHaveLength(1);
    });
  });
}
