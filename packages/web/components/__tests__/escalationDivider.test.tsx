import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

// The session pill asks Convex for the row it names; only the transport is
// faked, the pill and the divider are real.
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));
const { classifyUserMessage, FOLD_KEPT_USER_KINDS, isStickyWorthy } = await import("../conversation/classify");
const { EscalationDivider, MachineMoveDivider } = await import("../conversation/blocks/systemBlocks");
const { IdentityPrefsOverride } = await import("../../hooks/useIdentityPrefs");
const { DEFAULT_IDENTITY_PREFS } = await import("../../lib/sessionIdentity");

// A session that moved between its role and the person while `cast escalate`
// existed (retired, org-staffing.md S28) left one machine message in both
// threads; it still renders as an inline divider: the role's face, the move,
// the whole line as markdown, the time. Never a bubble, never a sticky human
// prompt. The wire is a literal: nothing writes it any more.
const wire = [
  '<session-escalation move="handed" by="role" role="or-8" handle="calling" name="Calling" avatar="fox" session="jx7abcd" title="Market growth mandate" to="Ashot" at="1790000000000">',
  "how a market is **filled** is yours to call\n\n- 40 seats now\n- or 80 after the pilot",
  "</session-escalation>",
].join("\n");
const backWire = '<session-escalation move="back" by="person" role="or-8" handle="calling" name="Calling" session="jx7abcd" to="Ashot" at="1">\n\n</session-escalation>';
// The role's face is its character, which needs Characters on (off by
// default); static markup reads the store's initial state, so say it here.
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <MemoryRouter><IdentityPrefsOverride.Provider value={DEFAULT_IDENTITY_PREFS}>{node}</IdentityPrefsOverride.Provider></MemoryRouter>,
);

describe("escalation divider", () => {
  test("classifies as its own kind, kept when folded, never sticky", () => {
    const kind = classifyUserMessage({ _id: "m1", role: "user", content: wire, timestamp: 1 });
    expect(kind.kind).toBe("session_escalation");
    if (kind.kind !== "session_escalation") throw new Error("kind");
    expect(kind.escalation.role.handle).toBe("calling");
    expect(FOLD_KEPT_USER_KINDS.has(kind.kind)).toBe(false);
    expect(isStickyWorthy(kind)).toBe(false);
  });

  test("in the child's thread: the face, 'this session', the whole line as markdown, no pill", () => {
    const kind = classifyUserMessage({ _id: "m1", role: "user", content: wire, timestamp: 1 });
    if (kind.kind !== "session_escalation") throw new Error("kind");
    const html = render(<EscalationDivider escalation={kind.escalation} conversationShortId="jx7abcd" timestamp={1_790_000_000_000} />);
    expect(html).toContain('data-switch-divider="escalation-handed"');
    expect(html).toContain("@calling handed this session to Ashot");
    expect(html).toContain("<strong>filled</strong>");
    expect(html).toContain("<li>40 seats now</li>");
    expect(html).toContain("or 80 after the pilot");
    // The role's face is drawn; the session pill is not (it is this thread).
    expect(html).toMatch(/<img[^>]*alt="Calling"/);
    expect(html).not.toContain(">jx7abcd<");
  });

  test("in the role's thread: the session is named by its pill; a hand back has no body", () => {
    const kind = classifyUserMessage({ _id: "m1", role: "user", content: wire, timestamp: 1 });
    if (kind.kind !== "session_escalation") throw new Error("kind");
    const html = render(<EscalationDivider escalation={kind.escalation} conversationShortId="jx7rolee" timestamp={1_790_000_000_000} />);
    expect(html).toContain("@calling handed jx7abcd to Ashot");
    expect(html).toContain("jx7abcd");
    const back = classifyUserMessage({ _id: "m2", role: "user", content: backWire, timestamp: 2 });
    if (back.kind !== "session_escalation") throw new Error("kind");
    const backHtml = render(<EscalationDivider escalation={back.escalation} conversationShortId="jx7abcd" timestamp={2} />);
    expect(backHtml).toContain("this session is back with @calling");
    expect(backHtml).not.toContain("data-switch-divider-body");
  });
});

test("a session's move names the machine it left and why it moved", async () => {
  const { formatMachineSwitchNotice } = await import("@codecast/shared/contracts");
  const content = formatMachineSwitchNotice({ toLabel: "cloud-2", fromLabel: "cloud-1", why: "cloud-1 stopped taking input with work waiting" });
  const kind: any = classifyUserMessage({ role: "user", content, subtype: "machine_switch" } as any);
  expect(kind).toMatchObject({ kind: "machine_move", destination: "cloud-2", fromLabel: "cloud-1", why: "cloud-1 stopped taking input with work waiting" });
  const html = renderToStaticMarkup(<MemoryRouter><MachineMoveDivider content={content} destination={kind.destination} fromLabel={kind.fromLabel} why={kind.why} machineChanged={kind.machineChanged} timestamp={1} /></MemoryRouter>);
  for (const text of ["cloud-2", "was cloud-1", "cloud-1 stopped taking input with work waiting"]) expect(html).toContain(text);
});
