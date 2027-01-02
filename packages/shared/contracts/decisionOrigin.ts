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
  | { kind: "task"; text: string; truncated?: boolean; at: number; task_short_id?: string };

/** Who a task came from, read whether or not it was given a body: a person (named only to a viewer who may open the
 *  task), an outside tracker with its own id for the issue, or an agent, whoever's account that ran on. */
export type DecisionTaskAuthor = { by_person?: true; by_name?: string; by_agent?: true; tracker?: { name: string; ref: string } };

/** What an agent was told when another session or a trigger started it, as written. */
export type DecisionOriginBrief = {
  text: string;
  truncated?: boolean;
  at: number;
  message_id: string;
  /** The session that wrote it, which need not be the hop before this one. Absent when no session is known to have
   *  written it, or the viewer may not open the one that did. */
  by_title?: string;
};

/** One step between the raw thing and the decision, oldest first. */
export type DecisionOriginHop =
  | { kind: "session"; conversation_id: string; title?: string; /** Started by a program (a spawn, a run): its first words were a brief, not a person. */ launched?: boolean; /** The brief it was started with; left out for a flow's own stations, whose brief is the flow's. */ brief?: DecisionOriginBrief; readable: boolean }
  | { kind: "call"; call_id: string; title?: string; readable: boolean }
  | ({ kind: "task"; short_id?: string; title: string; source?: string } & DecisionTaskAuthor);

export type DecisionOrigin = {
  raw: DecisionOriginRaw | null;
  hops: DecisionOriginHop[];
  /** The search stopped at its limits (too many hops, a long run of machine prompts) before reaching the chain's start. */
  exhausted?: boolean;
  /** A person did write in one of these sessions, but something else opened the turn the work came out of, so their
   *  words are not named as its source. */
  set_aside?: boolean;
};

/** How many characters of the raw words ride the payload; the rest opens in place from the message. */
export const ORIGIN_TEXT_CAP = 6000;

/** One thing that happened on the way to the decision, oldest first: words somebody wrote, or a place the work passed. */
export type DecisionOriginStep = {
  key: string;
  kind: "message" | "call" | "brief" | "task" | "session";
  /** Who wrote it, when that is known by name. */
  by?: string;
  by_user_id?: string;
  /** An agent wrote it. */
  agent?: true;
  /** A person filed it, named or not. */
  person?: true;
  /** The session it was written in, or the one the brief started. */
  title?: string;
  /** The task's or the tracker issue's own id. */
  ref?: string;
  /** The words as written. Absent on a place the work only passed through. */
  text?: string;
  truncated?: boolean;
  at?: number;
  /** Where it opens; absent when the viewer may not open it. */
  open?: { kind: "session"; id: string; message_id?: string; at?: number } | { kind: "call"; id: string } | { kind: "task"; id: string };
  /** What set the work going: a person's words, else the task a person or a tracker filed (its title when it has no
   *  body), else the first brief, else the task as an agent filed it. */
  lead?: true;
};

/** The origin as an ordered read: every handoff with the words it was made in. */
export function originSteps(origin: DecisionOrigin): DecisionOriginStep[] {
  const { raw, hops } = origin;
  const steps: DecisionOriginStep[] = [];
  const message = (): DecisionOriginStep | null => raw?.kind !== "message" ? null : {
    key: `m:${raw.message_id}`, kind: "message", by: raw.by_name, by_user_id: raw.by_user_id, title: raw.conversation_title, text: raw.text, truncated: raw.truncated, at: raw.at,
    open: { kind: "session", id: raw.conversation_id, message_id: raw.message_id, at: raw.at },
  };
  for (const h of hops) {
    if (h.kind === "call") {
      const words = raw?.kind === "call" ? raw : null;
      steps.push({ key: `c:${h.call_id}`, kind: "call", title: h.title, text: words?.summary, at: words?.at, ...(h.readable ? { open: { kind: "call", id: h.call_id } } : {}) });
    } else if (h.kind === "task") {
      const words = raw?.kind === "task" ? raw : null;
      steps.push({
        key: `t:${h.short_id ?? h.title}`, kind: "task", title: h.title, ref: h.short_id, text: words?.text, truncated: words?.truncated, at: words?.at,
        by: h.tracker ? `${h.tracker.name} ${h.tracker.ref}` : h.by_name, ...(h.by_agent ? { agent: true as const } : {}), ...(h.by_person ? { person: true as const } : {}),
        ...(h.short_id ? { open: { kind: "task" as const, id: h.short_id } } : {}),
      });
    } else {
      const open = h.readable ? { kind: "session" as const, id: h.conversation_id } : undefined;
      if (h.brief) steps.push({
        key: `b:${h.conversation_id}`, kind: "brief", by: h.brief.by_title, agent: true, title: h.title, text: h.brief.text, truncated: h.brief.truncated, at: h.brief.at,
        open: { ...open!, message_id: h.brief.message_id, at: h.brief.at },
      });
      const typed = raw?.kind === "message" && raw.conversation_id === h.conversation_id ? message() : null;
      if (typed) steps.push(typed);
      else if (!h.brief) steps.push({ key: `s:${h.conversation_id}`, kind: "session", title: h.title, ...(h.launched ? { agent: true as const } : {}), ...(open ? { open } : {}) });
    }
  }
  const lead = steps.find((s) => s.text && (s.kind === "message" || s.kind === "call")) ?? steps.find((s) => s.kind === "task" && !s.agent && (s.text || s.person || s.by)) ?? steps.find((s) => s.text && s.kind === "brief") ?? steps.find((s) => s.text);
  if (lead) lead.lead = true;
  return steps;
}

/** What to say when no person's words open the source: the search stopped short, the viewer may not open where it began,
 *  or an agent started it by itself. Null when a person's words, or a call they can open, are there. */
export function originGap(origin: DecisionOrigin, steps: DecisionOriginStep[]): string | null {
  if (steps.some((s) => (s.lead && !s.agent) || (s.kind === "call" && s.open))) return null;
  if (origin.exhausted) return "The chain is too long to read to its start";
  if (origin.hops.some((h) => h.kind !== "task" && !h.readable)) return "It started somewhere you cannot open";
  if (origin.set_aside) return "It came out of a session working on several requests";
  return "No person asked for this directly";
}
