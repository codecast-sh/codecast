// Reporting a sidebar row that sits in the wrong section (ct-112381). The
// person picks the section it belongs in; the app writes the rest of the
// report from what it already holds: the row's short id and title, the
// section the sidebar drew it in, and the facts that placed it there, read
// through sidebarPlacementOf, the reader the status chip uses, so the report
// names the section the person is looking at. The report goes to one session the person chose once
// (clientState.ui.wrong_section_destination) as an ordinary message, so the
// person never leaves the page they were on.

import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import type { InboxBucket } from "@codecast/shared/contracts";
import { sidebarPlacementOf, useInboxStore, type InboxSectionKey, type InboxSession, type RailPlacement } from "../store/inboxStore";
import { sendToSession } from "./sendToSession";

/** The section names the sidebar draws, by placement bucket. */
const SECTION_NAME: Partial<Record<InboxBucket, string>> = {
  questions: "Questions",
  pinned: "Pinned",
  new: "New",
  needs_input: "Needs You",
  working: "Working",
  dormant: "Sleeping",
  done: "Done",
};

/** The sections a row can be said to belong in: the sidebar's status sections. */
export const WRONG_SECTION_CHOICES: Array<{ bucket: InboxBucket; label: string }> = (
  ["needs_input", "working", "dormant", "done"] as const
).map((bucket) => ({ bucket, label: SECTION_NAME[bucket]! }));

export function sectionName(bucket: InboxBucket): string {
  return SECTION_NAME[bucket] ?? bucket;
}

const BUCKET_OF_SECTION: Record<InboxSectionKey, InboxBucket> = {
  questions: "questions", pinned: "pinned", newSessions: "new", needsInput: "needs_input",
  working: "working", dormant: "dormant", done: "done",
};

type ReadState = Parameters<typeof sidebarPlacementOf>[0];

/** Where the sidebar shows this row now: the section it drew the row in, or
 *  the row's own placement when no drawn section holds it; with the work
 *  state of that same placement. */
export function sitsIn(session: InboxSession, now = Date.now(), state: ReadState = useInboxStore.getState()): RailPlacement {
  const { section, placement } = sidebarPlacementOf(state, session, now);
  return { bucket: section ? BUCKET_OF_SECTION[section] : placement.bucket, state: placement.state };
}

function age(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** The report's text. Everything but the picked section and the note comes
 *  from the row and its placement. */
export function buildWrongSectionReport(
  session: InboxSession, belongs: InboxBucket, note: string | undefined, now = Date.now(), state: ReadState = useInboxStore.getState(),
): string {
  const placed = sitsIn(session, now, state);
  const pin = session.thread_state_status
    ? `${session.thread_state_status}${session.thread_state_at ? `, ${age(now - session.thread_state_at)} old` : ""}${session.thread_state ? `: "${session.thread_state.split("\n")[0]}"` : ""}`
    : "none";
  const facts = [
    `- pinned status: ${pin}`,
    `- agent status: ${session.agent_status ?? "unknown"}`,
    `- work state: ${placed.state}`,
    ...(session.settle_verdict ? [`- settle verdict: ${session.settle_verdict}`] : []),
  ];
  return [
    `Sidebar row in the wrong section: ${session._id.slice(0, 7).toLowerCase()} "${session.title || "Untitled"}"`,
    `Sits in: ${sectionName(placed.bucket)} (bucket ${placed.bucket})`,
    `Belongs in: ${sectionName(belongs)}`,
    `Why the sidebar put it there:`,
    ...facts,
    ...(note ? [`Note: ${note}`] : []),
  ].join("\n");
}

export function wrongSectionDestination(): string | null {
  return useInboxStore.getState().clientState?.ui?.wrong_section_destination ?? null;
}

function destinationTitle(id: string): string {
  const s = useInboxStore.getState();
  return (s.sessions[id]?.title || s.conversations[id]?.title || id.slice(0, 7)) as string;
}

function send(destination: string, session: InboxSession, belongs: InboxBucket, note?: string) {
  sendToSession(destination, buildWrongSectionReport(session, belongs, note));
  toast.success(tActive("Reported: belongs in {section}", { section: sectionName(belongs) }), {
    description: tActive("Sent to {title}", { title: destinationTitle(destination) }),
    action: { label: tActive("Open"), onClick: () => useInboxStore.getState().openSidePanel(destination) },
  });
}

/** Sends the report to the remembered session, or asks for one first. With
 *  `choose`, asks even when one is remembered, and takes a note on the way. */
export function reportWrongSection(session: InboxSession, belongs: InboxBucket, opts: { choose?: boolean } = {}) {
  const remembered = wrongSectionDestination();
  if (remembered && !opts.choose) return send(remembered, session, belongs);
  useInboxStore.getState().openPalette({
    pick: {
      title: `Send the report (belongs in ${sectionName(belongs)}) to…`,
      kinds: ["session"],
      extras: remembered
        ? [{ key: "remembered", label: destinationTitle(remembered), description: "Where reports go now", icon: "sparkles", primary: true }]
        : undefined,
      notePlaceholder: "Add a note (optional)",
      confirmLabel: "Send report",
      onPick: (target, result) => {
        const destination = target.kind === "session" ? target.id : target.kind === "extra" && target.key === "remembered" ? remembered : null;
        if (!destination) return;
        useInboxStore.getState().updateClientUI({ wrong_section_destination: destination });
        send(destination, session, belongs, result.note);
      },
    },
  });
}
