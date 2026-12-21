import { c } from "./colors.js";
import { isSlackInbound } from "./chatJson.js";

// One chat line as `cast chat read` and `cast chat thread` print it.
// The queries return an `authors` map (one bounded read per distinct author in
// the page), so a line carries a real name — including an author who has since
// left the team. `--json` carries the whole row for anything that needs more.
export function printChatMessage(row: any, authors?: Map<string, any>) {
  // A closed "thinking" row (chatSessionReplies): an agent that read the line
  // and did not answer here. It says nothing, so it prints nothing.
  if (row.deleted_at && row.agent_status === "passed") return;
  const author = authors?.get(String(row.user_id));
  const humanName = author?.name || String(row.user_id).slice(0, 7);
  // A Slack line the workspace bridge carried in names its writer in
  // external_author. A session-typed line wears the session's name
  // (snapshotted server-side at send), with the human it ran as in a dim credit.
  const slack = isSlackInbound(row) ? ` ${c.dim}(Slack)${c.reset}` : "";
  const who = row.external_author
    ? `${row.external_author.is_bot ? c.magenta : c.cyan}${row.external_author.name || "Someone"}${c.reset}${slack}`
    : row.author_kind === "agent"
      ? `${c.magenta}${author?.name || "anchor"}${c.reset}`
      : row.origin_session_title
        ? `${c.magenta}${row.origin_session_title}${c.reset} ${c.dim}(session · via ${humanName})${c.reset}`
        : `${c.cyan}${humanName}${c.reset}${slack}`;
  const when = new Date(row.created_at).toLocaleTimeString();
  const status = row.agent_status && row.agent_status !== "done"
    ? ` ${c.dim}[${row.agent_status}]${c.reset}`
    : "";
  const body = row.deleted_at ? `${c.dim}(deleted)${c.reset}` : row.content;
  // The session the human was looking at when they wrote it.
  const from = row.context_session_id ? ` ${c.dim}from${c.reset} ${String(row.context_session_id).slice(0, 7)}` : "";
  console.log(`  ${c.dim}${when}${c.reset} ${who}${from}${status} ${c.dim}·${c.reset} ${String(row._id).slice(0, 10)}`);
  for (const line of String(body).split("\n")) console.log(`    ${line}`);
}
