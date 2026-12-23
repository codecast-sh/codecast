// The Vault redaction feed in pages. Convex refuses a returned array past
// 8,192 entries, and a long file counts thousands (redactionValuesOf's
// pieces): on 2026-12-23 four copies of one list took a person's feed to
// 13,523, and none of their daemons could fetch it. secrets.redactionValues
// returns pages; the /cli/vault/redaction-values route joins them, so a daemon
// reads one list of any length.

const PAGE = 8_000;

type RedactionValue = { name: string; value: string };
export type RedactionFeed = { version: string; values: RedactionValue[] };
/** `values` is the first page, `more` the rest. */
export type PagedRedactionFeed = RedactionFeed & { more?: RedactionValue[][] };

export function pageRedactionFeed({ version, values }: RedactionFeed): PagedRedactionFeed {
  if (values.length <= PAGE) return { version, values };
  const more: RedactionValue[][] = [];
  for (let i = PAGE; i < values.length; i += PAGE) more.push(values.slice(i, i + PAGE));
  return { version, values: values.slice(0, PAGE), more };
}

/** The feed as the daemon reads it; a refusal passes through. */
export function joinRedactionFeed(reply: PagedRedactionFeed | { error: string }): RedactionFeed | { error: string } {
  if ("error" in reply || !reply.more) return reply;
  return { version: reply.version, values: reply.values.concat(...reply.more) };
}
