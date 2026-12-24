// Images for blog posts, drawn over the same Acme world as the docs images.
import type { Shot } from "../manifest";

const SWITCH = "[data-team-record-huddles] [role=switch]";

export const BLOG_SHOTS: Shot[] = [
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
