// Resolving commits to the sessions that wrote them, as a viewer may see them.
// A leaf, so session search (sessionQuerySearch, reached from conversations)
// does not load blame.ts and the priority reads behind it.
import type { Doc, Id } from "../_generated/dataModel";
import type { SessionPriorityBrief } from "./sessionPriority";
import { EditRowLite, isValidBlameSha, MIN_SHA_PREFIX, CommitRowLite, pickRowForSha, SUMMARY_MATCH_WINDOW_MS, rankRowsBySummary } from "../blameCore";
import { checkConversationAccess } from "../privacy";
import { roleWorkedFor } from "./actor";
import { leavesNoMemory } from "./searchSelf";
import { PAGE_BYTES, finderWithin, rowsWithin } from "./commitRows";

export const MAX_SHAS = 500;

export type SessionRef = {
  conversation_id: Id<"conversations">;
  short_id?: string;
  title: string;
  author_name?: string;
  author_image?: string;
  // The line run the session worked under and its role (fix loop).
  run_id?: Id<"workflow_runs">;
  role_id?: Id<"org_roles">;
  role_handle?: string;
  // The priority the session serves (its priority_id), when the viewer may read it: CLI resolves only (resolveBlame).
  priority?: SessionPriorityBrief;
};

// How a line reached its session. `trailer`: the commit's own
// Codecast-Session trailer names it. `commit`: the commits table names the
// session (daemon publish or webhook). `hash`: a file_changes commit row whose
// stored short hash prefixes the sha. `subject`: a commit row matched by
// subject line and time. `overlap`: nothing named the commit, but enough of
// its lines match what the session's edits wrote (shared/blame's gate).
// `edit`: the line's text found in an edit the session made, which is the
// authoring session even when a different one committed.
export type BlameVia = "trailer" | "commit" | "hash" | "subject" | "overlap" | "edit";

export type ResolvedSession = SessionRef & {
  message_id?: Id<"messages">;
  via: BlameVia;
  // For `overlap`: matched lines out of the commit's lines in the file.
  overlap?: { matched: number; total: number };
};

// `session` is the conversation id the commit's Codecast-Session trailer
// names, read from the message by the caller that has it (the CLI, from git).
// Callers without the message still reach the trailer: ingest writes the
// session it names onto the commits row.
// `lines` are the commit's normalized lines in the blamed file, for the
// overlap match.
export type CommitDescriptor = { sha: string; summary?: string; author_time?: number; session?: string; lines?: string[] };

export type FileEditRow = EditRowLite & { message_id: Id<"messages"> };

export type ResolveCaches = {
  conversations: Map<string, Doc<"conversations"> | null>;
  users: Map<string, { name?: string; image?: string }>;
  // Edit rows per file path list, read once for the line and commit matches.
  edits: Map<string, FileEditRow[]>;
  /** An agent is asking: a session started without memory is not a session it may be told of (lib/noMemory.ts). */
  leaveOutNoMemory?: boolean;
  // What is left to read of the rows that hold a sha, which anybody may write.
  findCommit: ReturnType<typeof finderWithin>;
  hashRoom: { bytes: number };
};

/** Commit rows sharing a sha's first characters that one lookup reads, and what all of them read together. */
const HASH_ROWS = 100;
const HASH_BYTES = 3 * 1024 * 1024;

export function newResolveCaches(leaveOutNoMemory?: boolean): ResolveCaches {
  return { conversations: new Map(), users: new Map(), edits: new Map(), findCommit: finderWithin(PAGE_BYTES), hashRoom: { bytes: HASH_BYTES }, ...(leaveOutNoMemory ? { leaveOutNoMemory } : {}) };
}

/**
 * Who is asking. A user id resolves only the sessions that person owns or
 * shares a team with. `null` is a reader with no account at all — the public
 * repository pages — for whom every session resolves, and the caller then
 * reduces each one to what a stranger may see (repoSessions.publicSessionRef).
 */
export type BlameViewer = Id<"users"> | null;

export async function accessibleConversation(
  ctx: { db: any },
  viewer: BlameViewer,
  caches: Pick<ResolveCaches, "conversations" | "leaveOutNoMemory">,
  conversationId: Id<"conversations">,
): Promise<Doc<"conversations"> | null> {
  const cache = caches.conversations;
  const key = conversationId.toString();
  if (cache.has(key)) return cache.get(key) ?? null;
  const conv = await ctx.db.get(conversationId);
  let visible: Doc<"conversations"> | null = null;
  if (conv) {
    if (viewer === null) visible = conv;
    else {
      const access = await checkConversationAccess(ctx, viewer, conv);
      if ((access === "owner" || access === "team") && !(caches.leaveOutNoMemory && leavesNoMemory(conv))) visible = conv;
    }
  }
  cache.set(key, visible);
  return visible;
}

export async function sessionRefFor(
  ctx: { db: any },
  conv: Doc<"conversations">,
  users: ResolveCaches["users"],
): Promise<SessionRef> {
  const userKey = conv.user_id.toString();
  if (!users.has(userKey)) {
    const user = await ctx.db.get(conv.user_id);
    users.set(userKey, { name: user?.name ?? undefined, image: user?.image ?? undefined });
  }
  const user = users.get(userKey)!;
  // The line run and role the session worked under (fix loop: an introducing
  // commit is traced to a run and a role through its session).
  const role: any = await roleWorkedFor(ctx, conv);
  return {
    conversation_id: conv._id,
    short_id: conv.short_id ?? undefined,
    title: conv.title || "Untitled",
    author_name: user.name,
    author_image: user.image,
    run_id: conv.workflow_run_id ?? undefined,
    role_id: role?._id ?? undefined,
    role_handle: role?.handle ?? undefined,
  };
}

/**
 * The session behind each commit sha, for a caller who may see it.
 *
 * Four sources, surest first. A Codecast-Session trailer in the commit message
 * is the session's own record that it made the commit, so it decides when the
 * viewer may see that session. The commits table names a session outright
 * when the daemon that made the commit published it. Sessions also
 * record every commit they run as a file_changes row whose stored hash is the
 * short prefix git printed, so a range scan over [sha7, sha] finds it. When
 * neither names the sha (compound commands print no hash; a rebase rewrites
 * it) a commit row with the same subject inside a short time window is taken.
 */
export async function resolveCommitSessions(
  ctx: { db: any },
  viewer: BlameViewer,
  descriptors: CommitDescriptor[],
  caches: ResolveCaches = newResolveCaches(),
  onCommit?: (row: Doc<"commits">) => void,
): Promise<Record<string, ResolvedSession>> {
  const byKey = new Map<string, CommitDescriptor>();
  for (const d of descriptors) byKey.set(d.sha.toLowerCase(), d);
  const shas = [...byKey.keys()].filter(isValidBlameSha).slice(0, MAX_SHAS);

  const resolved: Record<string, ResolvedSession> = {};
  for (const sha of shas) {
    const desc = byKey.get(sha)!;
    let conv: Doc<"conversations"> | null = null;
    let messageId: Id<"messages"> | undefined;
    let via: BlameVia = "trailer";

    const trailerId = desc.session ? ctx.db.normalizeId("conversations", desc.session) : null;
    if (trailerId) conv = await accessibleConversation(ctx, viewer, caches, trailerId);

    if (!conv) {
      via = "commit";
      const named: AsyncIterable<Doc<"commits">> = ctx.db.query("commits").withIndex("by_sha", (q: any) => q.eq("sha", sha));
      await caches.findCommit(named, async (row) => {
        onCommit?.(row);
        if (row.conversation_id) conv = await accessibleConversation(ctx, viewer, caches, row.conversation_id);
        return !!conv;
      });
    }

    if (!conv) {
      // Stored hashes are short prefixes of the full SHA, so every stored
      // prefix of `sha` sorts within [sha7, sha]. Same-prefix non-matches can
      // land in the range too; pickRowForSha verifies with startsWith.
      const prefix = sha.slice(0, MIN_SHA_PREFIX);
      const room = { rows: HASH_ROWS, bytes: caches.hashRoom.bytes };
      const candidates: any[] = await rowsWithin(
        ctx.db.query("file_changes").withIndex("by_commit_hash", (q: any) => q.gte("commit_hash", prefix).lte("commit_hash", sha)),
        room,
      );
      caches.hashRoom.bytes = room.bytes;
      const accessible: CommitRowLite[] = [];
      for (const row of candidates) {
        if (await accessibleConversation(ctx, viewer, caches, row.conversation_id))
          accessible.push(row);
      }
      const best = pickRowForSha(sha, accessible);
      if (best) {
        conv = caches.conversations.get(best.conversation_id.toString()) ?? null;
        messageId = best.message_id as Id<"messages">;
        via = "hash";
      }
    }

    if (!conv && desc.summary && desc.author_time) {
      // Subject match is cheap, so filter before paying for access checks.
      const windowRows = await ctx.db
        .query("file_changes")
        .withIndex("by_type_timestamp", (q: any) =>
          q
            .eq("change_type", "commit")
            .gte("timestamp", desc.author_time! - SUMMARY_MATCH_WINDOW_MS)
            .lte("timestamp", desc.author_time! + SUMMARY_MATCH_WINDOW_MS),
        )
        .take(400);
      for (const row of rankRowsBySummary(desc.summary, desc.author_time, windowRows)) {
        const candidate = await accessibleConversation(
          ctx,
          viewer,
          caches,
          row.conversation_id as Id<"conversations">,
        );
        if (candidate) {
          conv = candidate;
          messageId = row.message_id as Id<"messages">;
          via = "subject";
          break;
        }
      }
    }

    if (conv) {
      resolved[sha] = { ...(await sessionRefFor(ctx, conv, caches.users)), message_id: messageId, via };
    }
  }
  return resolved;
}
