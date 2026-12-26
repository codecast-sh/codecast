// The review before agents may open more in a machine's own Chrome (Settings > Devices, convex/hostBrowser.ts).
import type { HostBrowserPosition } from "@codecast/shared/contracts/hostBrowser";
import type { SwitchLedger } from "./ConsequentialSwitch";

export const HOST_BROWSER_LABEL: Record<HostBrowserPosition, string> = { off: "Off", own_pages: "Its own pages", every_page: "Every page" };

export function hostBrowserLedger(o: { machine: string; from: HostBrowserPosition; to: HostBrowserPosition }): SwitchLedger {
  const every = o.to === "every_page";
  return {
    name: "Agents use its browser",
    subject: o.machine,
    shift: [HOST_BROWSER_LABEL[o.from], HOST_BROWSER_LABEL[o.to]],
    figures: [],
    rows: [
      { k: "Agents open", v: every ? "Any address" : "Only pages this machine serves", tone: every ? "warn" : undefined },
      { k: "Logins", v: every ? "Any that browser holds" : "No other site", tone: every ? "warn" : undefined },
      { k: "Logged", v: "Machine, time, setting" },
    ],
    stop: "Press Off here",
    confirm: every ? "Allow every page" : "Allow its own pages",
    keep: o.from === "off" ? "Keep off" : "Keep its own pages",
  };
}
