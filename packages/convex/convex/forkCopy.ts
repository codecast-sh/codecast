// Chained fork copy — the per-batch logic.
//
// Split out from conversations.ts so it can be unit-tested without dragging
// in Convex's generated module graph. The real mutation wires up a Convex
// MutationCtx and the scheduler; the test supplies an in-memory mock and
// runs the chain manually.
//
// Invariants enforced here:
//   - Cursor (`fork_copy_cursor`) is strictly monotonic. Each batch queries
//     `timestamp > cursor`, so a retried batch can never double-insert.
//   - `message_count` and `fork_copied` are patched in the same transaction
//     as the inserts they describe.
//   - The daemon command is emitted at most once per fork: emit clears
//     `fork_daemon_args`, and subsequent runs find it undefined.
//   - A batch never exceeds `FORK_BATCH_DOCS` documents OR
//     `FORK_BATCH_MAX_BYTES` of message body bytes (whichever hits first),
//     so it stays under Convex's per-transaction limits.

import { isSessionNoticeUuid } from "@codecast/shared/contracts/sessionNotice";
import type { Id } from "./_generated/dataModel";
import { earlySummaryPatch } from "./lib/conversationRead";

export const FORK_BATCH_DOCS = 500;
export const FORK_BATCH_MAX_BYTES = 8 * 1024 * 1024;

export type ForkMessage = {
  message_uuid?: string;
  client_id?: string;
  from_user_id?: string;
  role: string;
  content?: string;
  thinking?: string;
  tool_calls?: unknown;
  tool_results?: unknown;
  images?: unknown;
  files?: unknown;
  subtype?: string;
  covers_until?: number;
  model?: string;
  timestamp: number;
  tokens_used?: unknown;
  usage?: unknown;
  nav_prompt?: true;
};

export type ForkConvRow = {
  _id: string;
  user_id: string;
  forked_from?: string;
  parent_conversation_id?: string;
  fork_status?: "copying" | "complete" | "failed";
  fork_copy_cursor?: number;
  fork_copied?: number;
  fork_cutoff_timestamp?: number;
  fork_daemon_args?: string;
  message_count?: number;
  early_summary?: { message_id: Id<"messages">; timestamp: number };
};

// Minimal ctx shape needed by advanceForkCopy. The real Convex MutationCtx
// is a superset; the test supplies an in-memory implementation.
export type ForkCopyCtx = {
  db: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    get(id: any): Promise<any>;
    queryMessages(opts: {
      conversationId: string;
      cursorGt: number;
      cutoffLte?: number;
      limit: number;
    }): Promise<ForkMessage[]>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    insertMessage(row: any): Promise<string>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    insertDaemonCommand(row: any): Promise<string>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    patchConv(id: string, patch: Record<string, any>): Promise<void>;
  };
  scheduleContinue(forkId: string): Promise<void>;
};

export function estimateMsgBytes(m: {
  content?: string;
  thinking?: string;
  tool_calls?: unknown;
  tool_results?: unknown;
  images?: unknown;
}): number {
  return (
    (m.content?.length ?? 0) +
    (m.thinking?.length ?? 0) +
    (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) +
    (m.tool_results ? JSON.stringify(m.tool_results).length : 0) +
    (m.images ? JSON.stringify(m.images).length : 0) +
    256
  );
}

async function emitForkDaemonCommand(ctx: ForkCopyCtx, fork: ForkConvRow): Promise<void> {
  if (!fork.fork_daemon_args) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fork.fork_daemon_args);
  } catch {
    return;
  }
  // Routing hint stashed in the args by forkFromMessage (this emit runs in the
  // copy-chain ctx, which can't query devices) — lift it onto the command row.
  const targetDeviceId = typeof parsed._target_device_id === "string" ? parsed._target_device_id : undefined;
  delete parsed._target_device_id;
  const now = Date.now();
  if (parsed.switch_agent === true) {
    await ctx.db.insertDaemonCommand({
      user_id: fork.user_id,
      command: "kill_session",
      args: JSON.stringify({ conversation_id: fork._id, session_id: parsed.session_id, cause: "switch_agent" }),
      created_at: now,
      target_device_id: targetDeviceId,
    });
  }
  await ctx.db.insertDaemonCommand({
    user_id: fork.user_id,
    command: "resume_session",
    args: JSON.stringify(parsed),
    created_at: now + (parsed.switch_agent === true ? 1 : 0),
    target_device_id: targetDeviceId,
  });
  await ctx.db.patchConv(fork._id, { fork_daemon_args: undefined });
}

export async function advanceForkCopy(
  ctx: ForkCopyCtx,
  forkId: string,
): Promise<{ done: boolean; copied: number }> {
  const fork = (await ctx.db.get(forkId)) as ForkConvRow | null;
  if (!fork || fork.fork_status !== "copying") {
    return { done: true, copied: 0 };
  }
  const sourceId = fork.forked_from ?? fork.parent_conversation_id;
  if (!sourceId) {
    await ctx.db.patchConv(forkId, { fork_status: "failed" });
    return { done: true, copied: 0 };
  }

  const cursor = fork.fork_copy_cursor ?? 0;
  const cutoff = fork.fork_cutoff_timestamp;

  const batch = await ctx.db.queryMessages({
    conversationId: sourceId,
    cursorGt: cursor,
    cutoffLte: cutoff,
    limit: FORK_BATCH_DOCS,
  });

  if (batch.length === 0) {
    // message_count is NOT patched here: per-batch increments already cover the
    // copied rows, and the fast-path daemon may have attached the session
    // mid-copy — live messages landed their own increments that an absolute
    // set would erase.
    await ctx.db.patchConv(forkId, { fork_status: "complete" });
    await emitForkDaemonCommand(ctx, fork);
    return { done: true, copied: 0 };
  }

  let copied = 0;
  let bytes = 0;
  let lastTs = cursor;
  let earlySummary: ReturnType<typeof earlySummaryPatch> = {};
  for (const msg of batch) {
    const sz = estimateMsgBytes(msg);
    // First message always goes regardless of size, so we make progress even
    // if a single message body somehow exceeds the per-batch byte cap.
    if (copied > 0 && bytes + sz > FORK_BATCH_MAX_BYTES) break;
    // A notice says how ONE session opened (a fork that could not keep its account): a later fork does not inherit it.
    if (isSessionNoticeUuid(msg.message_uuid)) {
      lastTs = msg.timestamp;
      continue;
    }
    const copyId = await ctx.db.insertMessage({
      conversation_id: forkId,
      from_user_id: msg.from_user_id,
      message_uuid: msg.message_uuid,
      // Kept so a web-sent prompt keeps its row key (messageRowKey) when this
      // copy replaces the row the client seeded from the parent.
      client_id: msg.client_id,
      role: msg.role,
      content: msg.content,
      thinking: msg.thinking,
      tool_calls: msg.tool_calls,
      tool_results: msg.tool_results,
      images: msg.images,
      files: msg.files,
      subtype: msg.subtype,
      model: msg.model,
      timestamp: msg.timestamp,
      covers_until: msg.covers_until,
      tokens_used: msg.tokens_used,
      usage: msg.usage,
      nav_prompt: msg.nav_prompt,
    });
    earlySummary = { ...earlySummary, ...earlySummaryPatch(earlySummary.early_summary ?? fork.early_summary, { _id: copyId as Id<"messages">, timestamp: msg.timestamp, covers_until: msg.covers_until }) };
    copied++;
    bytes += sz;
    lastTs = msg.timestamp;
  }

  const newCopied = (fork.fork_copied ?? 0) + copied;
  await ctx.db.patchConv(forkId, {
    fork_copy_cursor: lastTs,
    fork_copied: newCopied,
    // Increment, never set: the fork session can be live mid-copy (fast-path
    // daemon attach), so absolute writes would erase concurrent live-message
    // increments. The mutation is one serializable transaction, so this
    // composes with them correctly.
    message_count: (fork.message_count ?? 0) + copied,
    ...earlySummary,
  });

  const moreExpected = copied < batch.length || batch.length === FORK_BATCH_DOCS;
  if (moreExpected) {
    await ctx.scheduleContinue(forkId);
    return { done: false, copied };
  }

  await ctx.db.patchConv(forkId, { fork_status: "complete" });
  await emitForkDaemonCommand(ctx, { ...fork, fork_copied: newCopied });
  return { done: true, copied };
}
