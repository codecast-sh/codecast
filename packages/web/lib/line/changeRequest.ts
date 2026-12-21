// A change request a person asked for, read out of the finding its filer wrote
// (kind "request"). The filer is an agent writing prose, so every part is
// optional: a "cr-418, asked by cameron@union.app." line, then the request
// quoted, with labelled sections ("WHY:", "WHERE IT CHANGES:") inside it.

export type RequestSection = { label: string; text: string };
export type ChangeRequestText = {
  /** The request's number in the product that took it ("cr-418"). */
  ref: string | null;
  /** Who asked: an email or a name, as the filer wrote it. */
  askedBy: string | null;
  /** What they asked for, before any labelled section. */
  ask: string;
  sections: RequestSection[];
  /** The filer cut the words short ("…"): the rest is at the request itself. */
  truncated: boolean;
};

const HEAD = /^\s*([A-Za-z]{1,6}-\d+)?[,:]?\s*asked by\s+(\S+@[^\s,]+?|[^.,:\n]+?)[.,:]?(?:\s+(.*))?$/i;
// An upper-case label of one to four words that opens a section ("WHY:", "WHERE IT CHANGES:").
const LABEL = /(?:^|\s)([A-Z]{2,}(?: [A-Z]{2,}){0,3}):\s+/g;

const sentenceCase = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

/** The finding's body as it was filed, without the header the problem description adds above it. */
export function requestBody(description: string): string {
  const paras = description.split(/\n\s*\n/);
  let i = 0;
  while (i < paras.length && /^(Opened by |About: |Where it was seen: )/.test(paras[i].trim())) i++;
  return paras.slice(i).join("\n\n").trim();
}

/** The address of the request, from a problem description's "Where it was seen" line. */
export function requestUrl(description: string): string | null {
  const m = /^Where it was seen: (?:\[[^\]]*\]\((\S+?)\)|(\S+))\s*$/m.exec(description);
  return m ? m[1] ?? m[2] : null;
}

export function parseChangeRequest(body: string): ChangeRequestText {
  const lines = body.trim().split("\n");
  let ref: string | null = null;
  let askedBy: string | null = null;
  const head = lines.length ? HEAD.exec(lines[0]) : null;
  if (head) {
    ref = head[1] ?? null;
    askedBy = head[2].trim();
    lines.shift();
  }
  // The quoted request as prose: a quote marker on each line, blank quote lines as paragraph breaks.
  const text = lines.map((l) => l.replace(/^\s*>\s?/, "")).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const truncated = /(…|\.\.\.)$/.test(text);
  const clean = truncated ? text.replace(/\s*(…|\.\.\.)$/, "…") : text;

  const marks = [...clean.matchAll(LABEL)];
  const ask = (marks.length ? clean.slice(0, marks[0].index) : clean).trim();
  const sections = marks.map((m, i) => {
    const start = m.index! + m[0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index! : clean.length;
    const text = clean.slice(start, end).trim();
    // A section reads as its own sentence under its label: "in the two weeks…" opens "In the two weeks…".
    return { label: sentenceCase(m[1]), text: text.charAt(0).toUpperCase() + text.slice(1) };
  }).filter((s) => s.text);
  return { ref, askedBy, ask, sections, truncated };
}

/** The finder that filed a request, from a problem description's "Opened by a request from union.change-request." line. */
export function requestSource(description: string): string | null {
  // The description's first line, as causeDescription writes it: a later line that says the same is not this header.
  return /^Opened by a request from (\S+?)\.?(?:\n|$)/.exec(description)?.[1] ?? null;
}

/** The product a request came from, as people name it: "union.change-request" reads "Union". */
export function requestSourceName(source: string): string {
  const head = source.split(/[.:/]/)[0] ?? source;
  return head.charAt(0).toUpperCase() + head.slice(1);
}

/** A problem opened by a person's request, and joined by nothing else. Before its findings sync, its description says so. */
export function isChangeRequest(task: { description?: string }, signals: ReadonlyArray<{ kind: string }>): boolean {
  return signals.length ? signals.every((s) => s.kind === "request") : requestSource(task.description ?? "") !== null;
}
