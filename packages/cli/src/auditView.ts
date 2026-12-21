// `cast audit` as a person reads it: one line per authority event, naming
// who acted (and the session or token they acted through), what it was
// about, and, for a session's owners, who owned it before and after. The
// server sends the names it resolved for the reader (`labels`); an id it
// could not name prints as its first characters.
import { AUTHORITY_EVENT_KINDS } from "@codecast/shared/contracts/authorityEvents";

export const AUDIT_KINDS: readonly string[] = AUTHORITY_EVENT_KINDS;

/** The kinds `--kind` takes, wrapped for the help text. */
export function auditKindsHelp(width = 78): string {
  const lines: string[] = [];
  let line = " ";
  for (const kind of AUDIT_KINDS) {
    if (line.length + kind.length + 1 > width) {
      lines.push(line);
      line = " ";
    }
    line += ` ${kind}`;
  }
  lines.push(line);
  return lines.join("\n");
}

type Row = Record<string, any> & { kind: string; created_at: number; labels?: Record<string, string> };

const short = (id: unknown) => String(id).slice(0, 8);

/** `paint`: the terminal's colors, the time dim and the kind cyan. */
export function auditLine(r: Row, opts: { when: (ts: number) => string; paint?: { dim: string; cyan: string; reset: string } }): string {
  const p = opts.paint ?? { dim: "", cyan: "", reset: "" };
  const name = (id: unknown) => (id ? r.labels?.[String(id)] ?? short(id) : "");
  const through = [r.actor_conversation_id && `from session ${name(r.actor_conversation_id)}`, r.actor_token_id && `token ${name(r.actor_token_id)}`].filter(Boolean);
  const actor = r.actor_key_id ? `key ${short(r.actor_key_id)}` : `${name(r.actor_user_id)}${through.length ? ` (${through.join(", ")})` : ""}`;
  const owners = r.kind === "session_owners_changed";
  const subject = [
    r.conversation_id && `session ${name(r.conversation_id)}`,
    r.team_id && `team ${name(r.team_id)}`,
    // An owners change names its people in the owners part.
    !owners && r.target_user_id && `user ${name(r.target_user_id)}`,
    !owners && r.role_id && `role ${name(r.role_id)}`,
  ].filter(Boolean).join(" ");
  const change = owners ? `owners ${ownersText(r.detail?.before, name)} → ${ownersText(r.detail?.after, name)}`
    : r.kind === "session_wait_passed_up" ? `answered by ${answeredBy(r.detail?.before?.answered_by, name)} → ${answeredBy(r.detail?.after?.answered_by, name)}`
    : r.detail?.after ? JSON.stringify(r.detail.after) : "";
  return [`${p.dim}${opts.when(r.created_at)}${p.reset}`, `${p.cyan}${r.kind}${p.reset}`, `by ${actor}`, subject, change, r.detail?.via && `via ${r.detail.via}`].filter(Boolean).join("  ");
}

// One owners snapshot (convex lib/ownersAudit OwnersSnapshot) as names.
function ownersText(s: any, name: (id: unknown) => string): string {
  if (!s || typeof s !== "object") return "?";
  const parts: string[] = [];
  const people: string[] = Array.isArray(s.people) ? s.people : [];
  if (people.length) parts.push(people.map(name).join(", "));
  else if (s.implicit) parts.push(`${name(s.implicit)} (starter)`);
  if (s.team) parts.push(`team ${name(s.team)}`);
  if (s.role) parts.push(`role ${name(s.role)}`);
  if (s.parent) parts.push(`parent session ${name(s.parent)}`);
  return parts.join(", ") || "nobody";
}

function answeredBy(a: any, name: (id: unknown) => string): string {
  if (a === "people") return "its people";
  if (a?.kind === "session") return `session ${name(a.id)}`;
  if (a?.kind === "role") return `role ${name(a.id)}`;
  return "?";
}
