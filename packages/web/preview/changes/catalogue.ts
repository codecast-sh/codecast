// What the gallery can show, by the name its address carries (?view=change.live). The change pages come from two tables
// the repo already keeps: the page's mount test (test-helpers/changeStates) and the render gallery (lib/renderGalleryChanges).
// This file says which state each page is and dresses it as one piece of invented work at Acme (lib/acmeWorld).
import type { GalleryChangeKey } from "../../lib/renderGalleryChanges";

/** `test`: a state of the mount test's table, by its name there. `gallery`: one of the render gallery's. */
export type Source = { test: string } | { gallery: GalleryChangeKey };
export type Sample = {
  key: string; label: string; from: Source;
  title: string; summary: string; repo: string; branch: string;
  /** Hours since its last movement. */
  ago: number;
  who?: "me" | "sarah" | "maya" | "jordan" | "priya";
  task?: string;
  /** What this page shows beyond its state. */
  extra?: "findings" | "notes" | "asked" | "guide" | "code_failed" | "code_private" | "others_card" | "asks_in_words" | "resume" | "waits";
};

const branchOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").split("-").slice(0, 4).join("-").replace(/-(?:a|an|the|to|with|for|by|on|in|its|from|under|of|when|you|is|than|beside|after)$/, "");
const s = (key: string, label: string, from: Source, repo: string, ago: number, title: string, summary: string, over: Partial<Sample> = {}): Sample =>
  ({ key, label, from, repo: `acme/${repo}`, ago, title, summary, branch: branchOf(title), ...over });
const t = (test: string): Source => ({ test });
const g = (gallery: GalleryChangeKey): Source => ({ gallery });

export const SAMPLES: ReadonlyArray<Sample> = [
  s("not_started", "Not started", t("named, and nobody has started"), "billing", 20, "Email the owner when a payout is held", "An owner learns of a held payout from support today. They should get an email with the reason and the date it clears."),
  s("between_turns", "Session between turns", t("no run yet, and a session is on it"), "web", 1, "Keep the date filter when you open an invoice", "Going back from an invoice kept the search but dropped the dates. Both stay now."),
  s("starting", "Run starting", g("starting"), "billing", 0, "Show tax on its own line in receipts", "Tax was folded into the total. A receipt lists it under the subtotal, with the rate."),
  s("checking", "At its checks", t("at its checks"), "billing", 0, "Retry failed webhooks with backoff", "A failed delivery is tried again after 2, 4, 8 and 16 seconds. After the fifth try it goes to the dead letter queue with its last status.", { task: "ct-4201", extra: "guide" }),
  s("reviewing", "At its review", t("at its review"), "web", 0, "Show every attempt on a failed webhook", "The webhook's page lists each try with its time and status, and a Retry button for the last one.", { who: "maya", task: "ct-4201", extra: "findings" }),
  s("fixing", "Sent back by its run", t("sent back by its run"), "gateway", 1, "Limit each API key to 4,000 requests a second", "A key over its limit gets a 429 with the seconds to wait. Keys under it are not slowed.", { who: "jordan", task: "ct-4202", extra: "findings" }),
  s("fixing_asked", "Changes asked on its pull request", t("sent back by a reviewer on its pull request"), "web", 3, "Group receipts by the day they arrived", "Receipts sort by the day they reached you instead of the day they were issued.", { extra: "asked" }),
  s("your_card", "Your card", g("gate"), "billing", 0, "Charge late fees after five days", "An unpaid invoice gains a fee of 1.5% on the sixth day. Accounts can turn it off."),
  s("others_card", "Someone else's card", g("gate"), "billing", 2, "Round invoice totals to the cent the bank uses", "Totals now round half to even, as the bank does, so the monthly statement matches.", { who: "sarah", extra: "others_card" }),
  s("asks", "Session asks you", g("asks"), "billing", 0, "Read settlement files in the bank's new format", "The bank adds two columns next month. The parser takes both layouts."),
  s("asks_in_words", "Session waits, no card", t("sent back by its run"), "web", 1, "Move the export button beside the filters", "Export used what you had filtered, from the far end of the page. It sits next to the filters.", { extra: "asks_in_words" }),
  s("landing", "Landing", t("landing"), "billing", 0, "Answer a repeated refund with the first one", "Sending the same refund twice returns the first refund. No second one is made.", { who: "sarah" }),
  s("in_line", "In the merge line", g("in_line"), "gateway", 0, "Drop the second copy of the time zone table", "Two tables disagreed on three zones. One is left, from the current release."),
  s("main_red", "Waiting on a red main", g("main_red"), "web", 0, "Load the invoice list from the last visit first", "The list paints what you saw last and then updates, so it never opens empty."),
  s("handed", "Handed to the release role", g("handed"), "billing", 1, "Raise the upload limit to 200 MB", "Statements over 50 MB failed without a reason. The limit is 200 MB and the message names it."),
  s("stopped", "Stopped at its checks", t("stopped at its checks"), "web", 4, "Remember the search box after a reload", "The text you typed is still there when the page loads again.", { extra: "resume" }),
  s("cancelled", "Stopped by a person", t("stopped by a person"), "web", 6, "Move the filters under the title", "On a narrow window the filters pushed the title off the screen."),
  s("given_up", "Given up by its session", t("given up by whoever drove its run"), "gateway", 8, "Retry a refused webhook once", "The provider already sends it again, so a retry of ours would deliver it twice."),
  s("stopped_waits", "Stopped, waiting for another change", t("stopped at its checks"), "billing", 4, "Send receipts in the reader's language", "A receipt is written in the language the account is set to.", { extra: "waits" }),
  s("stopped_alone", "Stopped, and nobody has it", t("stopped at its checks"), "gateway", 6, "Refuse keys that were switched off", "A switched off key got an empty answer. It now gets a 401 that says so."),
  s("machine_died", "Its machine went away", g("machine_died"), "gateway", 5, "Warn before a draft rule is thrown away", "Leaving the rule editor with changes asks first."),
  s("landing_unknown", "Landing unknown", t("landing unknown"), "billing", 2, "Count a merged account once", "Merged accounts were counted twice in the monthly total."),
  s("needs_review", "Needs a review", g("needs_review"), "web", 7, "Keep a pinned customer at the top", "Sorting the list moved pinned customers with the rest. They stay first."),
  s("ready", "Ready to land", t("ready to land, with only a pull request"), "web", 5, "Close the menu on a second press", "Pressing the button again closes its menu. It used to open it twice."),
  s("checks_failed", "Checks failed", g("checks_failed"), "web", 3, "Sort customer names without their accents", "Émile sorts beside Emily instead of after Zoe."),
  s("conflicts", "Conflicts with main", g("conflicts"), "billing", 26, "Rename Overdue to Past due", "The word matches the one in the emails customers get."),
  s("draft", "Draft pull request", g("draft"), "web", 49, "Try a denser invoice table", "Rows are 28 pixels tall, so 30 fit on a laptop screen."),
  s("deploy_held", "Deploy waits for a press", g("deploy_held"), "gateway", 1, "Turn off the old webhook address", "Nothing has called it for 60 days. It answers 410 with the new address."),
  s("deploy_waiting", "Deploy waits for main's CI", g("deploy_waiting"), "web", 0, "Use the short month in date chips", "“14 Nov” instead of “14 November”, so two fit on a phone."),
  s("deploying", "Going out", t("landed, and its deploy is going out"), "web", 0, "Print an invoice on one page", "The print view drops the sidebar and keeps the table from splitting a row."),
  s("deploying_two", "Going out to two targets", g("reach_going_out"), "billing", 0, "Let a payout run weekly or monthly", "Each connected account picks its schedule in settings. Weekly stays the default."),
  s("deploy_queued", "Deploy queued", g("reach_queued"), "web", 0, "Show when an invoice was edited", "The time of the last edit sits under the number, with who made it."),
  s("deploy_failed", "Deploy failed", t("its deploy failed"), "web", 1, "Serve fonts from our own address", "Pages no longer ask another company's server for their fonts."),
  s("live", "Live", t("live"), "billing", 5, "Sign webhook payloads", "Every delivery carries a signature made with the endpoint's secret, so a receiver can check who sent it.", { task: "ct-4201", extra: "notes" }),
  s("live_two", "Live on two targets", g("reach_live"), "billing", 28, "Answer a slow report with its last copy", "A report that takes over two seconds shows the last one, marked with its time, and updates when it is ready.", { who: "priya" }),
  s("landed", "Landed, nothing deploys it", t("landed, and nothing deploys it"), "gateway", 30, "Say how a rate limit reads in the guide", "The guide shows the headers a limited request gets back."),
  s("reach_unread", "Landed, deploys unread", t("a landing whose deploys could not be read"), "gateway", 9, "Name the key in every limit error", "The error says which key hit its limit."),
  s("rolled_back", "Rolled back", g("rolled_back"), "gateway", 3, "Cache the account list for a minute", "The gateway asked for the account list on each request."),
  s("reverted", "Reverted", t("reverted"), "web", 8, "Highlight a row while it is dragged", "The row you drag keeps its colour, so you can follow it."),
  s("dropped", "Dropped", g("dropped"), "web", 31, "Add a second search box to settings", "Settings had no search of its own."),
  s("put_back", "Live, and it reverts another", t("live"), "web", 8, "Stop highlighting a dragged row", "The highlight hid the line that shows where the row will drop."),
  s("private_run", "A private attempt", t("a run the reader may not see is on it"), "billing", 1, "Match refunds to their settlement line", "Each refund links to the line of the bank file that paid it.", { who: "priya" }),
  s("private_pull", "A private pull request", t("a private pull request"), "gateway", 2, "Refuse a key that was revoked an hour ago", "A revoked key worked for up to an hour. It stops within a second.", { who: "priya" }),
  s("shared_checkout", "One pass by several sessions", g("pass"), "web", 0, "Name each billing setting by what it does", "Four sessions worked through the settings page together."),
  s("code_failed", "Code didn't load", t("at its checks"), "billing", 0, "Write payout dates in the account's time zone", "A payout on the 1st showed as the 31st for accounts west of Greenwich.", { extra: "code_failed" }),
  s("code_private", "Code you may not see", t("live"), "gateway", 50, "Rotate the signing key every 90 days", "Old signatures stay valid for a day after a new key starts.", { who: "priya", repo: "acme/keys", extra: "code_private" }),
];

export type Step = { hover: string } | { press: string; nth?: number } | { wait: string } | { scroll: string };
/** `server`: how the list's own read answers. `steps`: what the gallery does once the page is up. */
export type View = { id: string; group: string; label: string; path: string; server?: "empty" | "cold" | "failed" | "busy"; steps?: Step[] };

const FIRST = 1240;
/** A sample's `chg-N`. */
export const shortOf = (key: string): string => { const i = SAMPLES.findIndex((x) => x.key === key); if (i < 0) throw new Error(`no sample ${key}`); return `chg-${FIRST + i}`; };
const page = (key: string) => `/changes/${shortOf(key)}`;
const REFERENCES = "/conversation/{references}";

const extraViews: View[] = [
  { id: "list.full", group: "The list", label: "Every group", path: "/changes" },
  { id: "list.mine", group: "The list", label: "Mine, one repository", path: "/changes?mine=1&repo=acme/web" },
  { id: "list.busy", group: "The list", label: "A busy day", path: "/changes", server: "busy" },
  { id: "list.target", group: "The list", label: "One target picked", path: "/changes?target=web", server: "busy" },
  { id: "track.busy", group: "The track", label: "A busy day", path: "/changes?view=track", server: "busy" },
  { id: "track.target", group: "The track", label: "One target picked", path: "/changes?view=track&target=web", server: "busy" },
  { id: "track.full", group: "The track", label: "Three repositories", path: "/changes?view=track" },
  { id: "list.empty", group: "The list", label: "Empty", path: "/changes", server: "empty" },
  { id: "list.cold", group: "The list", label: "Still loading", path: "/changes", server: "cold" },
  { id: "list.failed", group: "The list", label: "Didn't load", path: "/changes", server: "failed" },
  ...SAMPLES.map((x): View => ({ id: `change.${x.key}`, group: "A change", label: x.label, path: page(x.key) })),
  { id: "change.cold", group: "A change, not there", label: "Still loading", path: "/changes/chg-1238" },
  { id: "change.missing", group: "A change, not there", label: "No such change", path: "/changes/chg-1239" },
  { id: "change.failed", group: "A change, not there", label: "Didn't load", path: "/changes/chg-1237" },
  { id: "act.drop", group: "In use", label: "The Drop review", path: page("checking"), steps: [{ press: "[data-change-drop]" }] },
  { id: "act.drop_pull", group: "In use", label: "The Drop review, with a pull request", path: page("fixing_asked"), steps: [{ press: "[data-change-drop]" }] },
  { id: "act.work", group: "In use", label: "Work opened", path: page("live"), steps: [{ press: '.cho-stage[data-stage="work"]' }] },
  { id: "act.check", group: "In use", label: "Check opened", path: page("live"), steps: [{ press: '.cho-stage[data-stage="check"]' }] },
  { id: "act.deploy", group: "In use", label: "Deploy opened", path: page("live_two"), steps: [{ press: '.cho-stage[data-stage="deploy"]' }] },
  { id: "act.share", group: "In use", label: "The Share panel", path: page("live"), steps: [{ press: '[data-change-page] [aria-label*="hare"]' }] },
  { id: "refs.message", group: "Named in a message", label: "In prose and alone on a line", path: REFERENCES },
  { id: "refs.hover", group: "Named in a message", label: "Its card on hover", path: REFERENCES, steps: [{ hover: `a.entity-ref[href="${page("fixing")}"]` }] },
  { id: "run.checking", group: "An attempt (run page)", label: "Running", path: `/workflows/runs/{run:checking}` },
  { id: "run.fixing", group: "An attempt (run page)", label: "Sent back", path: `/workflows/runs/{run:fixing}` },
  { id: "run.stopped", group: "An attempt (run page)", label: "Stopped", path: `/workflows/runs/{run:stopped}` },
  { id: "run.done", group: "An attempt (run page)", label: "Finished", path: `/workflows/runs/{run:live}` },
  { id: "task.several", group: "A task", label: "With three changes", path: "/tasks/ct-4201", steps: [{ scroll: "[data-task-changes]" }] },
  { id: "task.one", group: "A task", label: "With one change", path: "/tasks/ct-4202", steps: [{ scroll: "[data-task-changes]" }] },
  { id: "deploys.shipping", group: "Deploys", label: "The Shipping column", path: "/deploys" },
  ...(["checking", "live", "deploy_failed", "reverted", "dropped"] as const).map((k): View => ({ id: `share.${k}`, group: "The public page", label: SAMPLES.find((x) => x.key === k)!.label, path: `/share/change/sample-${k}` })),
];
export const VIEWS: ReadonlyArray<View> = extraViews;
export const viewOf = (id: string | null): View => VIEWS.find((v) => v.id === id) ?? VIEWS[0]!;
export const LOOKS = ["modern", "classic", "minimal"] as const;
export type Look = (typeof LOOKS)[number];
/** What an address asks for. `at`: a page reached by pressing links inside, instead of the view's own. */
export type Address = { view: View; look: Look; mode: "light" | "dark"; at: string | null };
export function addressOf(search: string): Address {
  const p = new URLSearchParams(search);
  return { view: viewOf(p.get("view")), look: LOOKS.find((l) => l === p.get("look")) ?? "modern", mode: p.get("mode") === "dark" ? "dark" : "light", at: p.get("at") };
}
