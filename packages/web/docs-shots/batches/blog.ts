// Images for blog posts, drawn over the same Acme world as the docs images.
import { CONVERSATIONS } from "../../lib/acmeWorld/conversations";
import type { Shot } from "../manifest";

const SWITCH = "[data-team-record-huddles] [role=switch]";

const READ_REPLY = "#msg-hero-bk-m4";

export const BLOG_SHOTS: Shot[] = [
  {
    name: "blog/hear-a-reply/setting",
    route: "/inbox",
    viewport: { width: 1280, height: 820 },
    steps: [
      { js: "__inboxStore.getState().setReadAloud(true); __inboxStore.getState().openSettingsModal('voice')" },
      { wait: "[role=switch][aria-label='Read aloud']" },
      { js: `document.querySelector("[role=switch][aria-label='Read aloud']").scrollIntoView({ block: "center" })` },
      { sleep: 700 },
    ],
    frame: "window",
    out: "public/blog/hear-a-reply/setting.webp",
  },
  // The clip it plays is a minute of silence (lib/acmeWorld/readAloud.ts).
  {
    name: "blog/hear-a-reply/reading",
    route: `/conversation/${CONVERSATIONS.backoff._id}`,
    viewport: { width: 1280, height: 820 },
    steps: [
      { js: "__inboxStore.getState().closeSettingsModal(); __inboxStore.getState().setReadAloud(true)" },
      { wait: READ_REPLY },
      { hover: READ_REPLY },
      { click: `${READ_REPLY} button[aria-label='Read aloud']` },
      { wait: "[data-cc-read-aloud=playing]" },
      { hover: READ_REPLY },
      { sleep: 700 },
    ],
    frame: "window",
    out: "public/blog/hear-a-reply/reading.webp",
  },
  {
    name: "blog/record-every-huddle/setting",
    route: "/inbox",
    viewport: { width: 1280, height: 820 },
    steps: [
      { js: "__inboxStore.getState().openSettingsModal('team')" },
      { wait: SWITCH },
      { js: `document.querySelector("${SWITCH}").scrollIntoView({ block: "center" })` },
      { sleep: 700 },
      { click: SWITCH },
      { wait: "[role=dialog]", text: "Same as a recording started by hand" },
      { sleep: 700 },
    ],
    crop: { selector: "[data-switch-review]", pad: 0 },
    ready: "[data-cc-shell]",
    frame: "element",
    out: "public/blog/record-every-huddle/setting.webp",
  },
  // Last: it joins the huddle in this tab. The room films since its first seat (__acmeScene.recordedHuddle in lib/acmeWorld/calls.ts).
  {
    name: "blog/record-every-huddle/in-call",
    route: "/chat",
    viewport: { width: 1280, height: 820 },
    steps: [
      { js: "__inboxStore.getState().closeSettingsModal()" },
      { js: "__acmeScene.recordedHuddle()" },
      { wait: "[data-open-call]" },
      { click: "[data-open-call]" },
      { wait: ".call-stage" },
      { sleep: 700 },
      { js: "void (document.querySelector('.call-stage aside') || document.querySelector(\".call-stage button[aria-label^='Open the thread']\").click())" },
      { wait: ".call-stage aside", text: "as this team records every huddle" },
      { sleep: 900 },
    ],
    frame: "window",
    out: "public/blog/record-every-huddle/in-call.webp",
  },
];
