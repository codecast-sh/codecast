// A person's text to codecast's number, as the session it reaches reads it
// (docs/proposals/personal-integrations.md section 1): one bracketed note for
// the agent (who texted, and how to answer by text), a blank line, then their
// words. Convex writes it (channels/linqInbound.ts); the user-row classifier
// reads it back (parseTextArrival in web's conversation/classify.ts, which the
// phone runs too through lib/userRowKinds), so in both apps the person sees
// their words under their name and "by text", never the note for the agent.

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A free-form text into the person's own personal agent. */
export function formatAnchorText(opts: { name?: string; handle: string; body: string; decision?: { short_id?: string; id: string; question: string } | null }): string {
  const who = opts.name?.trim() ? `${opts.name.trim()}'s phone` : `their phone (${opts.handle})`;
  const lines = [
    `[A text from ${who} to codecast's number. It came by text, so your reply goes back by text: send it with \`cast text me "<reply>"\`, short enough to read on a phone.]`,
  ];
  if (opts.decision) lines.push(`[It replies to the text about decision ${opts.decision.short_id ?? opts.decision.id}: "${opts.decision.question}"]`);
  lines.push("", opts.body);
  return lines.join("\n");
}

/** A person's reply to an agent's text, into the session that sent it. */
export function formatTextReply(opts: { fromName?: string; handle?: string; toSelf: boolean; asked: string; body: string }): string {
  const name = opts.fromName?.trim() || (opts.handle ? `@${opts.handle}` : "They");
  const who = opts.toSelf ? `${name} (your person)` : `${name}${opts.handle && opts.fromName?.trim() ? ` (@${opts.handle})` : ""}`;
  const back = opts.toSelf ? "cast text me" : `cast text @${opts.handle ?? "<handle>"}`;
  return [
    `[${who} replied by text to what you texted: "${oneLine(opts.asked, 120)}". To answer by text, \`${back} "<reply>"\`, short enough to read on a phone.]`,
    "",
    opts.body,
  ].join("\n");
}

const ANCHOR_HEAD = /^\[A text from (?:(.+?)'s phone|their phone \(([^)]+)\)) to codecast's number\.[^\n]*\]$/;
const REPLY_HEAD = /^\[(.+?)(?: \(your person\)| \(@[\w.-]+\))? replied by text to what you texted: [^\n]*\]$/;

/** Who texted and what they wrote, from either note; null for anything else. */
export function parseTextArrival(content: string): { from: string; body: string } | null {
  const text = content.replace(/^\s+/, "");
  if (!text.startsWith("[")) return null;
  const blank = text.indexOf("\n\n");
  if (blank === -1) return null;
  const head = text.slice(0, blank).split("\n");
  const anchor = ANCHOR_HEAD.exec(head[0]);
  const reply = anchor ? null : REPLY_HEAD.exec(head[0]);
  if (!anchor && !reply) return null;
  if (head.slice(1).some((l) => !/^\[.*\]$/.test(l))) return null;
  const from = anchor ? (anchor[1] ?? anchor[2]) : reply![1];
  return { from: `${from} · by text`, body: text.slice(blank + 2) };
}
