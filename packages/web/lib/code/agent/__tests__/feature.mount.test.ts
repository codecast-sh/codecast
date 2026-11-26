// The editor's agent verbs against stubbed store actions: Cmd-L adds a pending
// quote to the linked session's composer and flashes the range, Cmd-L with no
// link asks for a session first, and Cmd-K's send leaves a "sent" marker that
// the session's finished turn takes down. Nothing reaches a real session.
import { installEditorDom } from "../../../../components/code/__tests__/editorDom";

installEditorDom();

const { afterAll, beforeEach, describe, expect, it } = await import("bun:test");
const { EditorSelection, EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { featureBase } = await import("../../features");
const { useInboxStore } = await import("../../../../store/inboxStore");
const { useVaultStore } = await import("../../../../store/vaultStore");
const { useAgentStore } = await import("../agentStore");
const { agentMarks, agentMarksExtension } = await import("../editorMarks");
const { agentKeys, openInlineInstruction, quoteSelection, selectedRange } = await import("../feature");
const { instructionMessage, sendInstruction } = await import("../compose");

const inboxBefore = useInboxStore.getState();
const vaultBefore = useVaultStore.getState();
afterAll(() => {
  useInboxStore.setState(inboxBefore as never, true);
  useVaultStore.setState(vaultBefore as never, true);
});

const quotes: Array<[string, Record<string, unknown>]> = [];
const sends: unknown[][] = [];

beforeEach(() => {
  quotes.length = 0;
  sends.length = 0;
  useVaultStore.setState({ vaults: [{ id: "v", root: "/r/app", name: "app" }] } as never);
  useInboxStore.setState({
    sessions: { s1: { _id: "s1", title: "Fix the parser", agent_type: "claude_code", updated_at: 1 } },
    addReviewComment: (id: string, c: Record<string, unknown>) => quotes.push([id, c]),
    addOptimisticMessage: (id: string, text: string) => {
      sends.push(["optimistic", id, text]);
      return "client-1";
    },
    sendMessageWhenReady: (...args: unknown[]) => sends.push(["send", ...args]),
  } as never);
  useAgentStore.setState({ links: {}, picker: null, inline: null });
});

const MOD = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
const cmdL = () => new window.KeyboardEvent("keydown", { key: "l", keyCode: 76, ...MOD, bubbles: true, cancelable: true });

const DOC = ["import x", "", "function add(a, b) {", "  return a + b;", "}", "", "export {}"].join("\n");

function mount(doc = DOC) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const ctx = { vaultId: "v", path: "src/math.ts", languageId: "typescript", languageName: "TypeScript", sizeBytes: 1, largeFile: false };
  return new EditorView({ parent, state: EditorState.create({ doc, extensions: [featureBase(ctx), agentMarksExtension(), agentKeys] }) });
}

describe("the range", () => {
  it("an empty selection is the cursor's line; a linewise drag stops above the line it ends on", () => {
    const view = mount();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(4).from + 3) });
    expect(selectedRange(view, "/r/app")).toMatchObject({ absPath: "/r/app/src/math.ts", startLine: 4, endLine: 4, code: "  return a + b;", lang: "ts" });
    view.dispatch({ selection: EditorSelection.range(view.state.doc.line(3).from, view.state.doc.line(6).from) });
    const r = selectedRange(view, "/r/app")!;
    expect([r.startLine, r.endLine]).toEqual([3, 5]);
    expect(r.context.linesFrom).toBe(1);
  });
});

describe("Cmd-L", () => {
  it("adds a pending quote to the session's composer with the vault-absolute path, and flashes the range", () => {
    const view = mount();
    view.dispatch({ selection: EditorSelection.range(view.state.doc.line(3).from, view.state.doc.line(5).to) });
    expect(quoteSelection(view, "s1")).toBe(true);
    expect(quotes).toHaveLength(1);
    const [sid, c] = quotes[0];
    expect(sid).toBe("s1");
    expect(c).toMatchObject({ filePath: "/r/app/src/math.ts", fileLine: 5, blockIndex: 3, messageId: "file:/r/app/src/math.ts", body: "" });
    expect(String(c.quote).startsWith("/r/app/src/math.ts:L3-5\n```ts\nfunction add")).toBe(true);
    expect(c.anchorLines).toBeTruthy();
    expect(agentMarks(view.state).flashes.map((f) => f.kind)).toEqual(["quote"]);
  });

  it("with no linked session, the key asks for one first and quotes once it is picked", () => {
    const view = mount();
    view.contentDOM.dispatchEvent(cmdL());
    const picker = useAgentStore.getState().picker;
    expect(picker?.vaultId).toBe("v");
    expect(quotes).toHaveLength(0);
    picker!.then!("s1");
    expect(quotes.map((q) => q[0])).toEqual(["s1"]);
  });

  it("with a linked session, the key quotes straight away", () => {
    const view = mount();
    useAgentStore.getState().setLink("v", { sessionId: "s1", source: "folder" });
    view.contentDOM.dispatchEvent(cmdL());
    expect(useAgentStore.getState().picker).toBeNull();
    expect(quotes.map((q) => q[0])).toEqual(["s1"]);
  });
});

describe("Cmd-K", () => {
  it("opens the inline box under the range, and a send leaves a 'sent to' marker on it", () => {
    const view = mount();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(4).from) });
    expect(openInlineInstruction(view)).toBe(true);
    const req = useAgentStore.getState().inline!;
    expect(req.range).toMatchObject({ startLine: 4, endLine: 4 });
    expect(agentMarks(view.state).inline?.id).toBe(req.id);

    // What the box does on Enter: one message through the store's send path.
    expect(sendInstruction(useInboxStore.getState() as never, "s1", req.range, "use checked addition")).toBe("client-1");
    const text = instructionMessage(req.range, "use checked addition");
    expect(sends).toEqual([
      ["optimistic", "s1", text],
      ["send", "s1", text, undefined, "client-1"],
    ]);
    req.onSent("s1");
    const st = agentMarks(view.state);
    expect(st.inline).toBeNull();
    expect(st.sent).toHaveLength(1);
    expect(st.sent[0]).toMatchObject({ sessionId: "s1", label: "Fix the parser" });
    expect(view.dom.querySelector(".cm-agentSentNote")?.textContent).toBe("sent to Fix the parser");
  });
});
