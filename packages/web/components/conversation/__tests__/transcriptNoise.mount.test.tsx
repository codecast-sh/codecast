// What a web transcript shows closed: an update a machine wrote is one line with what it says, and an agent's
// working note beside words for the person is one line too. Both open to the whole text.
// Run: cd packages/web && bun test components/conversation/__tests__/transcriptNoise.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { GIST_VERSION } from "@codecast/shared/contracts/messageGist";
import { fixtureId, installDom, installMissingBackend, seedViewer, VIEWER_ID, type MountedSurface } from "../../../test-helpers/missingBackend";

const { mountSurface } = installDom("http://localhost/");
// Every read stays unanswered, so the transcript draws what the store holds.
await installMissingBackend({ answers: new Proxy({}, { has: () => true }) });
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ShortcutProvider } = await import("../../../shortcuts");
const { ConversationView } = await import("../../ConversationView");
await seedViewer();

const CONV = fixtureId("noisyconversation");
const AT = Date.now() - 5 * 3_600_000;
const row = (id: string, second: number, role: string, content: string, over = {}) => ({ _id: fixtureId(id), message_uuid: id, role, content, timestamp: AT + second * 1000, ...over });

let surface: MountedSurface | undefined;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 200)); });
const close = async () => { await surface?.unmount(); surface = undefined; };
afterEach(close);
async function show(messages: any[], over: Record<string, unknown> = {}) {
  const conversation = { _id: CONV, user_id: VIEWER_ID, is_own: true, title: "Noisy", status: "active", agent_type: "claude_code", message_count: messages.length };
  useInboxStore.setState({ sessions: { [CONV]: conversation }, messages: { [CONV]: messages }, messageGists: {}, ...over } as any);
  surface = await mountSurface(<MemoryRouter><ShortcutProvider><ConversationView conversation={{ ...conversation, messages } as any} backHref="/" hideHeader showMessageInput={false} initialDensity="full" /></ShortcutProvider></MemoryRouter>);
  await settle();
}
const words = () => document.body.textContent ?? "";
const press = async (said: string | RegExp) => {
  const at = [...document.querySelectorAll<HTMLElement>("[aria-expanded=false]")].filter((n) => (typeof said === "string" ? n.textContent!.includes(said) : said.test(n.textContent!))).at(-1);
  if (!at) throw new Error(`no closed line that says ${said}`);
  await act(async () => { at.click(); });
  await settle();
};

const FIRST = "The checkout fix can go on because the payment change it waited for has landed.";
const REST = "Read the new refund rules in the payments folder before touching the form, then run the whole checkout against the test shop and say what it charged.";
const machine = {
  "Automatic update": row("wake", 10, "user", `${FIRST}\n\n${REST}`, { client_id: "task-wait:ct-7:cleared" }),
  "Workflow task": row("brief", 10, "user", `[Workflow harness — computed task] Written by the workflow script.\n  ${FIRST}\n\n  ${REST}`),
};
for (const [label, message] of Object.entries(machine)) {
  test(`${label}: one line with its first sentence, or its summary once written, which opens to the whole text`, async () => {
    await show([message, row("m2", 20, "assistant", "On it.")]);
    expect(words()).toContain(label);
    expect(words()).toContain(FIRST);
    expect(words()).not.toContain(REST);
    await press(FIRST);
    expect(words()).toContain(REST);
    await close();

    await show([message, row("m2", 20, "assistant", "On it.")], { messageGists: { [message._id]: { _id: message._id, conversation_id: CONV, gist: "Checkout is unblocked; test a refund", version: GIST_VERSION } } });
    expect(words()).toContain("Checkout is unblocked; test a refund");
    expect(words()).not.toContain(REST);
  });
}

const NOTE = "[internal]Checked the worker and told it to rebase.[/internal]";
const SAID = "The refund form is ready to try.";
for (const [order, content] of [["before", `${NOTE}\n\n${SAID}`], ["after", `${SAID}\n\n${NOTE}`]]) {
  test(`a working note ${order} words for the person folds to a line that opens, and the words stay`, async () => {
    await show([row("m1", 10, "assistant", content)]);
    expect(words()).toContain(SAID);
    expect(words()).not.toMatch(/\[\/?internal\]/);
    expect(words()).not.toContain("told it to rebase");
    await press(/internal note/i);
    expect(words()).toContain("Checked the worker and told it to rebase.");
    expect(words()).not.toMatch(/\[\/?internal\]/);
    expect(words()).toContain(SAID);
  });
}
