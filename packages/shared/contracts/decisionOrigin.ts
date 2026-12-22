// Where a decision came from, read from the start of its chain: the words a
// person typed (or the call, or the task as it was filed) that set the work in
// motion, then every hop from there to the session that asked. The server
// builds it (convex lib/decisionOrigin.ts) and rides the decision's detail row,
// so every surface that draws a card (the queue, the session dock, the line,
// the document page, the phone) says the same thing about its source.

/** The thing at the very start: whole, in its author's own words. */
export type DecisionOriginRaw =
  | {
      kind: "message";
      /** What the person typed, as typed (paste markers and injected context left out). */
      text: string;
      /** The text was longer than the payload carries; the message itself holds the rest. */
      truncated?: boolean;
      by_name?: string;
      by_user_id?: string;
      at: number;
      conversation_id: string;
      conversation_title?: string;
      message_id: string;
    }
  | { kind: "call"; call_id: string; title?: string; summary?: string; at: number }
  | { kind: "task"; text: string; truncated?: boolean; by_name?: string; /** An agent filed it: the words are its own, whoever's account it ran on. */ by_agent?: true; at: number; task_short_id?: string };

/** One step between the raw thing and the decision, oldest first. */
export type DecisionOriginHop =
  | { kind: "session"; conversation_id: string; title?: string; /** Started by a program (a spawn, a run): its first words were a brief, not a person. */ launched?: boolean; readable: boolean }
  | { kind: "call"; call_id: string; title?: string; readable: boolean }
  | { kind: "task"; short_id?: string; title: string; source?: string };

export type DecisionOrigin = {
  raw: DecisionOriginRaw | null;
  hops: DecisionOriginHop[];
  /** The search stopped at its limits (too many hops, a long run of machine prompts) before reaching the chain's start. */
  exhausted?: boolean;
};

/** How many characters of the raw words ride the payload; the rest opens in place from the message. */
export const ORIGIN_TEXT_CAP = 6000;

/** The raw thing named in a few words, for a one-line row ("Ashot in Decision card source clarity"). */
export function originByline(raw: DecisionOriginRaw): string {
  if (raw.kind === "message") return [raw.by_name ?? "A person", raw.conversation_title ? `in ${raw.conversation_title}` : null].filter(Boolean).join(" ");
  if (raw.kind === "call") return raw.title ? `Call: ${raw.title}` : "A call";
  return `${raw.by_agent ? "An agent" : raw.by_name ?? "Someone"} filed ${raw.task_short_id ?? "the task"}`;
}

/** The raw words as one line, for a row too narrow for the whole of them. */
export function originLine(raw: DecisionOriginRaw): string {
  const t = raw.kind === "call" ? raw.summary ?? raw.title ?? "" : raw.text;
  return t.replace(/\s+/g, " ").trim();
}
