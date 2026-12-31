// `cast private`: mark a session private, list every private one, or check one
// (convex privateSessions.ts).
import type { Command } from "commander";
import type { GroupDeps } from "./commandGroups.js";
import { commandGroup } from "./commandGroupLookup.js";
import { DEFAULT_CONVEX_URL } from "./config/readLocalConfig.js";
import { serverErrorLine } from "./serverError.js";

type Row = { conversation_id: string; session_id: string; title: string; updated_at: number; message_count: number; project_path?: string };
type Page = { sessions: Row[]; cursor: string; done: boolean };
export type PrivateCheck = { ref: string; session_id: string; title: string; marked: boolean; team: "none" | "summary" | "content"; link: boolean; message_links: number; people: number };
type Client = { query: (name: any, args: any) => Promise<any>; mutation: (name: any, args: any) => Promise<any> };

/** Every private session, latest activity first. A page that fails fails the whole list: a part of it must not pass for all. */
export async function readPrivateSessions(client: Pick<Client, "query">, api_token: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Page = await client.query("privateSessions:page", { api_token, cursor });
    rows.push(...page.sessions);
    if (page.done) return rows.sort((a, b) => b.updated_at - a.updated_at);
    if (page.cursor === cursor) throw new Error("the server sent the same page twice, so the list is not complete");
    cursor = page.cursor;
  }
}

/** Private: marked so, nothing of it shows to the team, and no link opens it or any of its messages. */
export const isPrivate = (c: PrivateCheck): boolean => c.marked && c.team === "none" && !c.link && c.message_links === 0;

export function formatPrivateCheck(c: PrivateCheck): string[] {
  const why = [
    c.team === "content" && "your team can read it",
    c.team === "summary" && "your team sees its title and summary",
    c.link && "anyone with its share link can open it",
    c.message_links > 0 && `anyone with one of its ${c.message_links === 1 ? "message link" : `${c.message_links} message links`} can read those messages`,
    !c.marked && c.team === "none" && "it is not marked private, though no team sees it now",
  ].filter((line): line is string => !!line);
  return [
    `${isPrivate(c) ? "Private" : "Not private"}: ${c.ref}  ${c.title}`,
    ...why.map((line) => `  ${line}`),
    ...(c.people ? [`  ${c.people} other ${c.people === 1 ? "person was" : "people were"} let in by name`] : []),
  ];
}

/** The one session a check names: `--check <id>`, the argument, else the session this cast runs in. */
export const checkedRef = (check: string | true, sessionId: string | undefined, current: () => string | undefined): string | undefined =>
  (typeof check === "string" ? check : sessionId) ?? current();

function printList(sessions: Row[]): void {
  if (sessions.length === 0) {
    console.log("\nNo private conversations found.");
    console.log("Mark conversations as private using: cast private <session-id>");
    return;
  }
  console.log(`\nPrivate conversations (${sessions.length}):\n`);
  for (const s of sessions) {
    console.log(`  ${s.session_id}`);
    console.log(`    Title: ${s.title}`);
    console.log(`    Updated: ${new Date(s.updated_at).toLocaleDateString()}`);
    console.log(`    Messages: ${s.message_count}`);
    if (s.project_path) console.log(`    Project: ${s.project_path}`);
    console.log();
  }
}

/** `code` 2 from a check says it could not tell, which is neither answer. */
function stop(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}
const said = (err: unknown): string => serverErrorLine(err instanceof Error ? err.message : String(err));

export function registerPrivateCommand(program: Command, deps: GroupDeps): void {
  program
    .command("private")
    .description(commandGroup("private").description)
    .argument("[session-id]", "Session ID to mark as private/public")
    .option("--check [session-id]", "Say whether one session is private (default: the current session). Exits 0 when it is, 1 when it is not, 2 when that could not be read")
    .option("--list", "List all private conversations")
    .option("--remove", "Remove private flag (make visible to team)")
    .action(async (sessionId: string | undefined, options: { check?: string | true; list?: boolean; remove?: boolean }) => {
      const unknown = options.check ? 2 : 1;
      if (options.check && (options.list || options.remove || (typeof options.check === "string" && sessionId))) {
        stop("--check takes one session and goes with no other option.", unknown);
      }
      const config = deps.readConfig();
      if (!config?.auth_token) stop("Not authenticated. Run 'cast auth' first.", unknown);
      const api_token = config.auth_token;
      const { ConvexHttpClient } = await import("convex/browser");
      const client = new ConvexHttpClient(config.convex_url || DEFAULT_CONVEX_URL) as Client;

      if (options.check) {
        const session = checkedRef(options.check, sessionId, deps.flow.callingSession);
        if (!session) stop("Could not tell which session this is. Name one: cast private --check <session-id>", 2);
        let found: PrivateCheck | { ambiguous: string } | null;
        try {
          found = await client.query("privateSessions:check", { api_token, session });
        } catch (err) {
          stop(`Could not check the session: ${said(err)}`, 2);
        }
        if (!found) stop(`None of your sessions is ${session}.`, 2);
        if ("ambiguous" in found) stop(`Could not tell: ${found.ambiguous}`, 2);
        for (const line of formatPrivateCheck(found)) console.log(line);
        process.exitCode = isPrivate(found) ? 0 : 1;
        return;
      }

      if (options.list) {
        try {
          printList(await readPrivateSessions(client, api_token));
        } catch (err) {
          stop(`Failed to list private conversations: ${said(err)}`);
        }
        return;
      }

      if (!sessionId) {
        console.error("Session ID is required");
        console.log("Usage: cast private <session-id>");
        process.exit(1);
      }
      try {
        await client.mutation("conversations:setPrivacyBySessionId", { session_id: sessionId, is_private: !options.remove, api_token });
      } catch (err) {
        stop(`Failed to update conversation: ${said(err)}`);
      }
      if (options.remove) {
        console.log(`Removed private flag from conversation: ${sessionId}`);
        console.log("This conversation will now appear in team view");
      } else {
        console.log(`Marked conversation as private: ${sessionId}`);
        console.log("This conversation will no longer appear in team view");
      }
    });
}
