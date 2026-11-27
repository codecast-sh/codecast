// "Pick" mode for the command palette (Cmd+K).
//
// A feature that needs the user to choose a session, doc, task or plan — to
// send something to it, link it, move under it — must not grow its own list
// popover. It opens the palette with a PalettePick: the palette shows the
// title, the feature's own extra rows (e.g. "new agent session"), then the
// same recents + search groups the root palette already has, restricted to
// the allowed kinds. Choosing a target calls `onPick` and closes the palette
// — unless `notePlaceholder` is set, in which case the palette first shows a
// confirm step (chosen target, optional note, confirm button) and completes
// from there. Open it with `useInboxStore.getState().openPalette({ pick })`.

// "person" lists teammates and "role" the org roles that have a standing
// agent; a role row's id is that agent's session.
import { matchScore } from "./mentionRanking";

export type PalettePickKind = "session" | "doc" | "task" | "plan" | "channel" | "person" | "role";

export type PalettePickTarget =
  | { kind: PalettePickKind; id: string; label: string }
  // Offered only when kinds includes "channel": a teammate with no DM room
  // yet. The caller opens the DM (openDmChannel) with this member id.
  | { kind: "person"; id: string; label: string }
  // One of the caller's extra rows.
  | { kind: "extra"; key: string };

export type PalettePickExtra = {
  key: string;
  label: string;
  description?: string;
  icon?: "sparkles" | "doc" | "slack" | "scribe";
  // Highlight as the promoted default (first row, accent styling).
  primary?: boolean;
  // Listed above the people and roles, as the list's first row.
  lead?: boolean;
  // The row is only offered once the search box has text (e.g. "use what I
  // typed as a Slack channel id").
  needsQuery?: boolean;
};

export type PalettePickResult = {
  // Text from the optional note field, trimmed; undefined when empty.
  note?: string;
  // The search box text at the moment of the pick, trimmed.
  query: string;
  // Images from the confirm-step composer. Chat sends attach them; other
  // pickers ignore them.
  attachments?: Array<{
    storage_id: string;
    mime?: string;
    name?: string;
    width?: number;
    height?: number;
  }>;
};

export type PalettePick = {
  title: string;
  preview?: { title: string; text?: string; url: string };
  kinds: PalettePickKind[];
  // Ids of people and role sessions to leave out (already there).
  exclude?: string[];
  // People and role sessions shown but not pickable, each with why ("In the
  // call", "Ringing"). Read from the store for as long as the pick is open,
  // so the rows follow the room: someone who leaves becomes pickable at once,
  // and nobody vanishes from the list without a word.
  marks?: (state: any) => Record<string, string>;
  extras?: PalettePickExtra[];
  // Collect an optional note. With this set, picking becomes two steps:
  // choose a target from the list, then a confirm view shows the chosen
  // target, the same composer the chat box uses (mentions, image paste,
  // auto-grow), and a confirm button. Without it, picking completes immediately.
  notePlaceholder?: string;
  // Label for the confirm button in the two-step flow. Defaults to "Send".
  confirmLabel?: string;
  // One on/off choice that rides along with the pick, shown as a switch beside
  // the title (e.g. an agent joining a call with or without its video avatar).
  // The caller holds the value; the switch reports each change.
  toggle?: { label: string; value: boolean; onChange: (value: boolean) => void };
  onPick: (target: PalettePickTarget, result: PalettePickResult) => void;
};

type WhoOption = { key: string; label: string; hint?: string };
export type PickWhoRow<O extends WhoOption> = { kind: "person" | "role"; id: string; o: O; mark?: string };

/** The person and role rows of a pick: teammates by user id, roles by their
 *  standing agent's session (a role with none has no row), less the viewer
 *  and the caller's exclusions, matched against the query. A marked row
 *  (already in the call, ringing) stays, after the pickable ones. */
export function pickWhoRows<O extends WhoOption>(opts: {
  people: readonly O[] | null;
  roles: readonly O[] | null;
  standing: ReadonlyMap<string, string | undefined>;
  skip: ReadonlySet<string>;
  marks?: Readonly<Record<string, string>>;
  query: string;
}): PickWhoRow<O>[] {
  const marks = opts.marks ?? {};
  const q = opts.query.trim().toLowerCase();
  const rows: PickWhoRow<O>[] = [
    ...(opts.people ?? []).map((o) => ({ kind: "person" as const, id: String(o.key), o })),
    ...(opts.roles ?? []).map((o) => ({ kind: "role" as const, id: opts.standing.get(String(o.key)) ?? "", o })),
  ];
  return rows
    .filter((r) => r.id && !opts.skip.has(r.id) && matchScore(`${r.o.label} ${r.o.hint ?? ""}`, q) !== Infinity)
    .map((r) => (marks[r.id] ? { ...r, mark: marks[r.id] } : r))
    .sort((a, b) => Number(a.kind === "role") - Number(b.kind === "role") || Number(!!a.mark) - Number(!!b.mark))
    .slice(0, 12);
}
