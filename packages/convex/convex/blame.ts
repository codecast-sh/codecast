import {
  query,
  internalMutation,
  type MutationCtx,
} from "./functions";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { verifyApiToken } from "./apiTokens";
import { BLAME_ALGORITHM_VERSION, contentLinesToMatch, MAX_CONTENT_LINES } from "@codecast/shared/blame";
import { sessionPriorityBriefs } from "./lib/sessionPriority";
import { bodyBytes, readFileChangeBody, writeFileChange } from "./fileChangeBodies";
import {
  extractCommitHashFromContent,
  extractFileChanges,
  hasFileChangeToolCall,
} from "./fileChanges/extractor";
import {
  MatchLine,
  isValidBlameSha,
  matchCommitByOverlap,
  matchLinesToEdits,
} from "./blameCore";
import { MAX_SHAS, ResolvedSession, CommitDescriptor, FileEditRow, ResolveCaches, newResolveCaches, BlameViewer, accessibleConversation, sessionRefFor, resolveCommitSessions } from "./lib/commitSessions";
const MAX_UNCOMMITTED_LINES = MAX_CONTENT_LINES;
// Budget for the uncommitted-line content match: the newest edits to the file
// (uncommitted code is recent by definition) and the text bytes read for
// them, since a write row's text can be a whole file and the query has a byte
// limit.
const MAX_FILE_EDIT_ROWS = 80;
const MAX_FILE_EDIT_BYTES = 8 * 1024 * 1024;

/**
 * The session whose edit wrote each line, found by text.
 *
 * A session's edits to the file are stored with their new content, so a line
 * that appears verbatim in one of them was written there. This is the
 * authoring session, which beats the committing one: in a workflow where one
 * session commits everyone's work, the reasoning behind a line lives in the
 * session that typed it. Rows are matched newest first under each line's
 * deadline, so a later rewrite cannot claim an older line.
 */
export async function matchFileLines(
  ctx: { db: any },
  viewer: BlameViewer,
  filePaths: string[],
  lines: MatchLine[],
  caches: ResolveCaches = newResolveCaches(),
): Promise<Array<ResolvedSession & { line: string }>> {
  // Array of {line, ...} pairs, NOT a Record keyed by line text — Convex
  // field names must be ASCII, and source lines contain anything.
  const matches: Array<ResolvedSession & { line: string }> = [];
  const wanted = lines.slice(0, MAX_UNCOMMITTED_LINES);
  if (wanted.length === 0 || filePaths.length === 0) return matches;

  const editRows = await fileEditRows(ctx, viewer, filePaths, caches);
  for (const [line, row] of matchLinesToEdits(wanted, editRows)) {
    const conv = caches.conversations.get(row.conversation_id.toString())!;
    matches.push({
      line,
      ...(await sessionRefFor(ctx, conv, caches.users)),
      message_id: row.message_id,
      via: "edit",
    });
  }
  return matches;
}

/**
 * The session behind each commit nothing else named, by line overlap: the
 * commit's lines in the file against the lines each session's edits to it
 * wrote. Fills `resolved` in place, never overriding an existing answer.
 */
export async function inferCommitsByOverlap(
  ctx: { db: any },
  viewer: BlameViewer,
  filePaths: string[],
  descriptors: CommitDescriptor[],
  resolved: Record<string, ResolvedSession>,
  caches: ResolveCaches = newResolveCaches(),
): Promise<void> {
  const open = descriptors.filter((d) => d.lines?.length && !resolved[d.sha.toLowerCase()] && isValidBlameSha(d.sha.toLowerCase()));
  if (open.length === 0 || filePaths.length === 0) return;
  const editRows = await fileEditRows(ctx, viewer, filePaths, caches);
  if (editRows.length === 0) return;
  for (const d of open.slice(0, MAX_SHAS)) {
    const match = matchCommitByOverlap(d.lines!, d.author_time, editRows);
    if (!match) continue;
    const conv = caches.conversations.get(match.row.conversation_id.toString())!;
    resolved[d.sha.toLowerCase()] = {
      ...(await sessionRefFor(ctx, conv, caches.users)),
      message_id: match.row.message_id,
      via: "overlap",
      overlap: { matched: match.matched, total: match.total },
    };
  }
}

// The newest edit and write rows for the file, from sessions the viewer may
// see, with their text, under the row and byte budgets.
async function fileEditRows(
  ctx: { db: any },
  viewer: BlameViewer,
  filePaths: string[],
  caches: ResolveCaches,
): Promise<FileEditRow[]> {
  const key = filePaths.join("\n");
  const cached = caches.edits.get(key);
  if (cached) return cached;
  const editRows: FileEditRow[] = [];
  let bytes = 0;
  for (const filePath of filePaths) {
    const recentEdits = await ctx.db
      .query("file_changes")
      .withIndex("by_file_path", (q: any) => q.eq("file_path", filePath))
      .order("desc")
      .take(MAX_FILE_EDIT_ROWS);
    for (const row of recentEdits) {
      if (row.change_type !== "edit" && row.change_type !== "write") continue;
      if (bytes >= MAX_FILE_EDIT_BYTES) break;
      if (!(await accessibleConversation(ctx, viewer, caches, row.conversation_id))) continue;
      const body = await readFileChangeBody(ctx, row.conversation_id, row.change_key, row);
      if (!body) continue;
      bytes += bodyBytes(body);
      editRows.push({ ...row, new_content: body.newContent });
    }
  }
  caches.edits.set(key, editRows);
  return editRows;
}

/**
 * Resolve git blame output to codecast sessions. The CLI sends the unique
 * full SHAs from `git blame --porcelain` (plus, optionally, the texts of
 * uncommitted lines); this maps each to the conversation that produced it.
 *
 * SHAs resolve through the shared resolver (the commit's trailer, commits
 * table, stored commit hashes, subject + time), visible if the caller owns the conversation or is
 * on its team. Uncommitted lines resolve by content match against recent
 * edits to the file — uncommitted code is local to the caller's machine, so
 * the caller's own sessions are the ones that can have written it.
 */
export const resolveBlame = query({
  args: {
    api_token: v.string(),
    // An agent is asking (the request names its session): a session started without memory is not named (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
    // Bare SHAs resolve via stored commit hashes only; entries in `commits`
    // additionally carry the blame porcelain's summary + author-time (ms) for
    // the subject/timestamp fallback, and the conversation id the commit's
    // Codecast-Session trailer names.
    shas: v.optional(v.array(v.string())),
    commits: v.optional(
      v.array(
        v.object({
          sha: v.string(),
          summary: v.optional(v.string()),
          author_time: v.optional(v.number()),
          session: v.optional(v.string()),
          lines: v.optional(v.array(v.string())),
        }),
      ),
    ),
    file_path: v.optional(v.string()),
    uncommitted_lines: v.optional(v.array(v.string())),
    // Line texts to attribute by content match against the file's edit rows.
    // `d` (ms) caps how new a claiming edit may be — committed lines pass
    // commit-time + slack so the authoring edit matches but later rewrites
    // can't steal the line. Uncommitted lines omit it.
    content_lines: v.optional(
      v.array(v.object({ t: v.string(), d: v.optional(v.number()) })),
    ),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) {
      return { error: "Unauthorized" };
    }
    const userId = auth.userId;
    const caches = newResolveCaches(args.agent_read);

    const descriptors = [...(args.shas ?? []).map((sha) => ({ sha })), ...(args.commits ?? [])];
    const resolved = await resolveCommitSessions(ctx, userId, descriptors, caches);
    if (args.file_path) await inferCommitsByOverlap(ctx, userId, [args.file_path], descriptors, resolved, caches);

    const lines: MatchLine[] = [
      ...(args.uncommitted_lines ?? []).map((text) => ({ text })),
      ...(args.content_lines ?? []).map((l) => ({ text: l.t, deadline: l.d })),
    ];
    const lineMatches = args.file_path
      ? await matchFileLines(ctx, userId, [args.file_path], lines, caches)
      : [];

    // Each session's priority, so a file's history names the priorities its lines served (cli historyPriorities).
    const priorityOf = sessionPriorityBriefs(ctx, userId);
    for (const ref of [...Object.values(resolved), ...lineMatches]) {
      const priority = await priorityOf(caches.conversations.get(String(ref.conversation_id)));
      if (priority) ref.priority = priority;
    }

    return { resolved, line_matches: lineMatches, algorithm_version: BLAME_ALGORITHM_VERSION };
  },
});

// Process one page of messages for the historical materialization backfill:
// for each message that carries edit/write/commit tool calls, insert the
// file_changes rows it should have produced at ingest (and repair commit rows
// whose subject the old heredoc-blind extractor mis-parsed). Idempotent —
// skips change_keys that already exist. Commit rows land hash-less here (the
// hash is in the NEXT message's result); backfillCommitHashes fills them after.
async function materializeMessagePage(
  ctx: MutationCtx,
  cursor: string | null,
  numItems: number,
): Promise<{ inserted: number; repaired: number; scanned: number; cursor: string | null; done: boolean }> {
  // Exactly one paginate() per invocation — Convex forbids more. Throughput is
  // tuned via numItems + the scheduler hop, not by looping pages here.
  const page = await ctx.db.query("messages").paginate({ numItems, cursor });

  let inserted = 0;
  let repaired = 0;
  for (const m of page.page) {
    try {
      const msg = {
        _id: m._id,
        timestamp: m.timestamp,
        tool_calls: m.tool_calls,
        tool_results: m.tool_results,
      };
      if (!hasFileChangeToolCall(msg)) continue;
      for (const fc of extractFileChanges([msg])) {
        const existing = await ctx.db
          .query("file_changes")
          .withIndex("by_conversation_change_key", (q) =>
            q.eq("conversation_id", m.conversation_id).eq("change_key", fc.id),
          )
          .first();
        if (existing) {
          if (
            existing.change_type === "commit" &&
            fc.commitMessage &&
            existing.commit_message !== fc.commitMessage
          ) {
            await ctx.db.patch(existing._id, { commit_message: fc.commitMessage });
            repaired++;
          }
          continue;
        }
        await writeFileChange(ctx, null, {
          conversation_id: m.conversation_id,
          change_key: fc.id,
          message_id: m._id,
          tool_call_id: fc.toolCallId,
          seq: fc.sequenceIndex,
          file_path: fc.filePath,
          change_type: fc.changeType,
          commit_message: fc.commitMessage,
          commit_hash: fc.commitHash,
          timestamp: fc.timestamp,
        }, { oldContent: fc.oldContent, newContent: fc.newContent });
        inserted++;
      }
    } catch {
      // One unparseable message must not sink the crawl.
    }
  }

  return {
    inserted,
    repaired,
    scanned: page.page.length,
    cursor: page.continueCursor,
    done: page.isDone,
  };
}

/**
 * Historical materialization: create the file_changes rows for messages that
 * were synced before materializeFileChanges ran on ingest (or through a path
 * that skipped it). Without this, blame can't attribute lines from those
 * sessions — the union-mobile case.
 *
 * Self-scheduling so it survives a full-table sweep without hitting any single
 * function's time limit (a one-shot action driver times out / drops the
 * connection mid-run). Each invocation does one page then schedules the next;
 * when the messages table is exhausted it kicks off the commit-hash fill.
 * Idempotent — safe to re-run; it skips already-materialized change_keys. Run:
 *   packages/convex/run.sh blame:backfillMaterialize
 */
export const backfillMaterialize = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    inserted: v.optional(v.number()),
    repaired: v.optional(v.number()),
    scanned: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // One paginate per invocation (Convex limit). 400 messages amortizes the
    // scheduler hop without risking the mutation read-size budget — most
    // messages have no edit/commit tool calls, so the per-row work is cheap.
    const r = await materializeMessagePage(ctx, args.cursor ?? null, 400);
    const inserted = (args.inserted ?? 0) + r.inserted;
    const repaired = (args.repaired ?? 0) + r.repaired;
    const scanned = (args.scanned ?? 0) + r.scanned;

    if (!r.done) {
      await ctx.scheduler.runAfter(0, internal.blame.backfillMaterialize, {
        cursor: r.cursor,
        inserted,
        repaired,
        scanned,
      });
    } else {
      console.log(
        `backfillMaterialize done: ${scanned} messages, ${inserted} inserted, ${repaired} repaired. Filling hashes…`,
      );
      await ctx.scheduler.runAfter(0, internal.blame.backfillCommitHashes, {});
    }
    return { scanned, inserted, repaired, done: r.done };
  },
});

/**
 * Backfill commit_hash on existing file_changes commit rows. Two reasons they
 * are hash-less historically: the original extractor regex required the whole
 * `[...]` to be hex (git prints `[branch abc1234]`), and the Bash RESULT
 * carrying the hash lands on the message AFTER the one that materialized the
 * row. For each hash-less commit row, scan the conversation's messages from
 * the row's timestamp forward for the matching tool_result and patch the hash.
 * Self-schedules until the table is exhausted; kick off with:
 *   packages/convex/run.sh blame:backfillCommitHashes
 */
// One page of the commit-hash fill: for each hash-less commit row, scan a few
// messages forward from its timestamp for the `git commit` result and patch in
// the parsed `[branch hash]`. One paginate() per call (Convex limit).
async function commitHashPage(
  ctx: MutationCtx,
  cursor: string | null,
): Promise<{ patched: number; scanned: number; cursor: string | null; done: boolean }> {
  const page = await ctx.db.query("file_changes").paginate({ numItems: 300, cursor });

  let patched = 0;
  for (const row of page.page) {
    try {
      if (row.change_type !== "commit" || row.commit_hash) continue;
      const toolCallId = row.tool_call_id ?? row.change_key;
      const windowMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q: any) =>
          q.eq("conversation_id", row.conversation_id).gte("timestamp", row.timestamp),
        )
        .take(12);
      for (const message of windowMessages) {
        const result = message.tool_results?.find(
          (tr: any) => tr.tool_use_id === toolCallId && !tr.is_error,
        );
        if (!result) continue;
        const hash = extractCommitHashFromContent(result.content ?? "");
        if (hash) {
          await ctx.db.patch(row._id, { commit_hash: hash });
          patched++;
        }
        break;
      }
    } catch {
      // One unreadable row must not sink the crawl.
    }
  }

  return { patched, scanned: page.page.length, cursor: page.continueCursor, done: page.isDone };
}

/**
 * Fill commit_hash on hash-less commit rows. Self-scheduling (one page per hop)
 * so it survives the full file_changes table without hitting a function time
 * limit — a one-shot action driver dies with "upstream error" partway. Chained
 * automatically at the end of backfillMaterialize; also runnable directly:
 *   packages/convex/run.sh blame:backfillCommitHashes
 */
export const backfillCommitHashes = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    patched: v.optional(v.number()),
    scanned: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const r = await commitHashPage(ctx, args.cursor ?? null);
    const patched = (args.patched ?? 0) + r.patched;
    const scanned = (args.scanned ?? 0) + r.scanned;
    if (!r.done) {
      await ctx.scheduler.runAfter(0, internal.blame.backfillCommitHashes, {
        cursor: r.cursor,
        patched,
        scanned,
      });
    } else {
      console.log(`backfillCommitHashes done: scanned ${scanned}, patched ${patched}`);
    }
    return { scanned, patched, done: r.done };
  },
});
