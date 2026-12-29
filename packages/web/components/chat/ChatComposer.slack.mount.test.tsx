import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { realInboxStore, restoreInboxStoreAfterAll } from "../__tests__/mockInboxStore";

restoreInboxStoreAfterAll();

async function verifySlackComposer() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/dm?m=root" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { createPortal } = await import("react-dom");
  let typed = 0;
  const { LINK_DEFAULTS } = await import("@codecast/convex/convex/lib/slackMirror");
  let link: any = { _id: "link", team_id: "team", chat_channel_id: "dm", kind: "dm", direction: "both", options: LINK_DEFAULTS, viewer_user_id: "samvit", viewer_slack_auth: "connect" };
  const sent: any[] = [];
  const opened: string[] = [];
  const requested: any[] = [];
  const captured: unknown[] = [];
  let answer: () => Promise<any> = async () => ({ ok: true, url: "https://slack.com/oauth/v2/authorize?test=1" });
  mock.module("convex/react", () => ({ useAction: () => async (args: unknown) => { requested.push(args); return answer(); } }));
  let search = "";
  const replaced: string[] = [];
  mock.module("next/navigation", () => ({
    usePathname: () => "/chat/dm",
    useSearchParams: () => new URLSearchParams(search),
    useRouter: () => ({ replace: (url: string) => { replaced.push(url); search = url.split("?")[1] ?? ""; } }),
  }));
  mock.module("./SlackSyncDialog", () => ({ SlackSyncDialog: () => createPortal(<input data-mirror-dialog />, document.body) }));
  mock.module("@sentry/react", () => ({ captureException: (error: unknown) => captured.push(error) }));
  mock.module("../../lib/desktop", () => ({ openExternalUrl: (url: string) => opened.push(url) }));
  mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useTrackedStore: () => ({ currentUser: { _id: "samvit" } }) }));
  mock.module("../../hooks/useChannelSlackLink", () => ({ useChannelSlackLink: () => link }));
  mock.module("../../hooks/useChatTyping", () => ({ useTypingReporter: () => ({ stop() {}, onTyping() { typed++; } }), useTypingMembers: () => [] }));
  mock.module("./TypingIndicator", () => ({ TypingIndicator: () => null }));
  mock.module("../calls/WalkiePtt", () => ({ WalkiePttButton: () => null }));
  mock.module("../KeyboardShortcutsHelp", () => ({ KeyCap: ({ children }: any) => <kbd>{children}</kbd>, MenuKeyCaps: () => null }));
  mock.module("../ui/popover", () => ({ Popover: ({ children }: any) => <div>{children}</div>, PopoverTrigger: ({ children }: any) => children, PopoverContent: ({ children }: any) => <div>{children}</div> }));
  mock.module("../MessageInput", () => ({ MessageInput: ({ onGateSend, composerFoot }: any) => {
    const [text, setText] = React.useState("Draft survives authorization");
    return <><textarea value={text} onChange={event => setText(event.target.value)} /><button type="button" data-send onClick={() => onGateSend(text, [])}>Send</button>{composerFoot}</>;
  } }));
  const { ChatComposer } = await import("./ChatComposer");
  const root = createRoot(document.getElementById("root")!);
  const render = (threadRootId?: string) => act(async () => root.render(<ChatComposer channelId="dm" teamId="team" threadRootId={threadRootId} placeholder="Message Samvit" onSend={(...args) => sent.push(args)} />));
  const checkbox = () => document.querySelector<HTMLInputElement>('.ch-composer-choice:not([data-hand-choice]) input')!;
  const button = () => document.querySelector<HTMLButtonElement>('.ch-slack-connect-button')!;
  const notice = () => document.querySelector(".ch-slack-connected");
  try {
    await render("root");
    assert.match(document.body.textContent!, /Your messages stay in Codecast/);
    assert.equal(checkbox().checked, false);
    assert.equal(checkbox().disabled, true);
    await act(async () => document.querySelector<HTMLButtonElement>('[data-send]')!.click());
    assert.deepEqual(sent[0][2], { syncLocalOnly: true });
    const draft = document.querySelector("textarea")!;
    await act(async () => button().click());
    assert.deepEqual(requested[0], { scope_type: "self", team_id: "team", return_to: "/chat/dm?m=root", origin: "https://local.codecast.sh" });
    assert.equal(opened.length, 1);
    assert.match(document.body.textContent!, /Finish connecting in Slack/);
    assert.equal(document.querySelector("textarea"), draft);
    assert.equal(draft.value, "Draft survives authorization");
    link = { ...link, viewer_slack_auth: "ready" };
    await render("root");
    // The connect finished in another window: this one says so, and keeps
    // saying it until the next message goes out.
    assert.match(notice()!.textContent!, /Slack connected.*now go to Slack too, as you/);
    assert.equal(button(), null);
    assert.equal(checkbox().disabled, false);
    assert.equal(checkbox().checked, true);
    assert.match(checkbox().parentElement!.textContent!, /Also send to Slack$/);
    assert.equal(document.querySelector("textarea"), draft);
    await act(async () => document.querySelector<HTMLButtonElement>('[data-send]')!.click());
    assert.equal(sent[1][2], undefined);
    assert.equal(notice(), null);
    await act(async () => checkbox().click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-send]')!.click());
    assert.deepEqual(sent[2][2], { syncLocalOnly: true });
    assert.equal(checkbox().checked, true);
    link = { ...link, viewer_slack_auth: "reconnect" };
    await render();
    assert.match(document.body.textContent!, /Slack needs permission to send as you/);
    assert.equal(button().textContent, "Allow replies");
    answer = async () => { throw new Error("offline"); };
    await act(async () => button().click());
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /Couldn’t open Slack/);
    assert.equal(captured.length, 1);
    assert.equal(opened.length, 1);
    let resolve!: (result: any) => void;
    answer = () => new Promise(done => { resolve = done; });
    await act(async () => { button().click(); button().click(); });
    assert.equal(button().disabled, true);
    assert.equal(requested.length, 3);
    await act(async () => resolve({ ok: true, url: "https://slack.com/oauth/v2/authorize?test=2" }));
    assert.equal(button().disabled, false);
    assert.equal(document.querySelector('[role="alert"]'), null);
    link = { ...link, viewer_user_id: "ashot", viewer_slack_auth: "ready" };
    await render();
    assert.match(document.body.textContent!, /Checking your Slack connection/);
    assert.equal(checkbox().checked, false);
    assert.equal(checkbox().disabled, true);
    await act(async () => document.querySelector<HTMLButtonElement>('[data-send]')!.click());
    assert.deepEqual(sent.at(-1)[2], { syncLocalOnly: true });
    link = { ...link, kind: "channel", slack_channel_name: "testing" };
    await render();
    assert.equal(checkbox().checked, true);
    assert.match(checkbox().parentElement!.textContent!, /Also send to Slack #testing/);
    // The browser tab Slack returns to: the marker is read once, off the URL.
    search = "m=line&slack=connected";
    await render();
    assert.deepEqual(replaced, ["/chat/dm?m=line"]);
    assert.match(notice()!.textContent!, /Slack connected/);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
    assert.equal(notice(), null);
    // Connected, but not to this DM's workspace: no claim that replies go out.
    const mirrored = link;
    link = { ...link, kind: "dm", viewer_user_id: "samvit", viewer_slack_auth: "connect" };
    search = "slack=connected";
    await render();
    assert.equal(notice(), null);
    assert.match(document.body.textContent!, /Slack connected.*can’t use it yet/);
    assert.equal(button().textContent, "Connect Slack");
    link = { ...link, viewer_slack_auth: "ready" };
    await render();
    assert.match(notice()!.textContent!, /now go to Slack too/);
    // Its mirror pauses while the notice is up: nothing goes to Slack now.
    link = { ...link, paused: true };
    await render();
    assert.match(notice()!.textContent!, /can now use your Slack account/);
    assert.doesNotMatch(notice()!.textContent!, /go to Slack too/);
    // The team's first install returns to a channel with no mirror yet.
    link = null;
    await render();
    assert.match(notice()!.textContent!, /choose the Slack channel to mirror/);
    await act(async () => button().click());
    // Typing in the dialog is not typing a message to the room.
    const type = (el: Element) => act(async () => { el.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
    typed = 0;
    await type(document.querySelector("textarea")!);
    assert.equal(typed, 1);
    await type(document.querySelector("[data-mirror-dialog]")!);
    assert.equal(typed, 1);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
    link = { ...mirrored, paused: true };
    await render();
    assert.equal(document.querySelector(".ch-slack-connect"), null);
    assert.equal(checkbox(), null);
  } finally {
    await act(async () => root.unmount());
    closeDomWindow(dom);
    restore();
  }
  console.log("Slack composer authorization, draft preservation, delivery, and retry: passed");
}

test("Slack composer authorization preserves drafts and enables delivery", verifySlackComposer, 60_000);
