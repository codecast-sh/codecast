// Texting's card follows the paired phone: until one is paired its switch
// opens the pairing and changes no machine; once one is, it is an ordinary
// switch for the machine on screen.
import { expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { snippetBySlug } from "@codecast/shared/contracts";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";

const replaced: string[] = [];
const navigation = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: (to: string) => replaced.push(to) }),
  usePathname: () => "/agent-features",
  useSearchParams: () => new URLSearchParams(),
}));
const { FeatureBoard } = await import("./AgentFeaturesPage");

const line = "+14155550100";
const machine = (on?: boolean) =>
  ({ device_id: "m1", label: "Laptop", platform: "darwin", last_seen: 0, is_remote: false, online: true, settings: { snippets: on === undefined ? {} : { texting: on } } }) as any;

test("unpaired opens the pairing, paired switches the machine", async () => {
  const dom = new JSDOM("<div></div>", { url: "https://codecast.test/" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const body = dom.window.document.body;
  const root = createRoot(body);
  const sent: unknown[] = [];
  const panel = { pending: new Set<string>(), run: (_k: string, fn: () => unknown) => fn(), setSnippet: async (c: unknown) => { sent.push(c); } } as any;
  const show = (phone: object, on?: boolean) => act(async () => {
    useInboxStore.setState({ myPhone: { line, opted_out: false, ...phone } } as any);
    root.render(<FeatureBoard d={machine(on)} features={[snippetBySlug("texting")!]} panel={panel} />);
  });
  const card = () => body.querySelector("[data-feature-card=texting]")!;
  const toggle = () => card().querySelector<HTMLElement>("[role=switch]")!;
  try {
    // The machine still reports it on for the beat or two after an unpair.
    await show({ verified: false }, true);
    expect(card().textContent).toContain("Pair your phone");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle().click());
    expect(replaced).toEqual(["/agent-features?feature=texting"]);

    await show({ verified: true, opted_out: true });
    expect(card().textContent).toContain("Texts off");
    expect(sent).toEqual([]);

    await show({ verified: true }, true);
    expect(card().textContent).toContain("Phone paired");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle().click());
    expect(sent).toEqual([{ device_id: "m1", snippet: "texting", enabled: false }]);
  } finally {
    await act(async () => root.unmount());
    closeDomWindow(dom);
    restore();
  }
});
