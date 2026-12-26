// What a failed cloud start says, and to whom (cloud.reportPlacementFailure).

import { formatScheduledTask, isClosedSession, noRoomText, type CloudPlacementProgress } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import { machineNamer } from "./cloudPlacement";
import { distinctShortRef } from "./conversationSessionLookup";
import { enqueuePendingMessage } from "./pendingMessages";

/** The error the session shows. A full host is told with the machines' own names instead of their registry ids, and the ones that have room. */
export async function placementFailureText(ctx: { db: any }, userId: Id<"users">, p: CloudPlacementProgress | undefined, error: string): Promise<string> {
  if (!p?.no_room) return error;
  const named = await machineNamer(ctx, userId);
  const nameOf = (h: { host_id: string; host_device_id?: string }) => named(h.host_device_id) ?? h.host_id;
  return noRoomText(nameOf(p), p.no_room, nameOf);
}

/** The session that spawned this one, told of every failure and how to go on: it waits on work that will not start by itself. */
export async function tellSpawnerNotStarted(ctx: any, conv: any, error: string, token: string | undefined): Promise<void> {
  const spawnerId = conv.parent_conversation_id ?? conv.spawned_by_conversation_id;
  const spawner = spawnerId ? await ctx.db.get(spawnerId) : null;
  if (!spawner || String(spawner.user_id) !== String(conv.user_id) || spawner.inbox_killed_at || isClosedSession(spawner) || conv.inbox_killed_at) return;
  const ref = await distinctShortRef(ctx, conv);
  await enqueuePendingMessage(ctx, spawner, conv.user_id, {
    content: formatScheduledTask({
      title: `${ref} did not start`,
      body: `${ref}${conv.title ? ` "${conv.title}"` : ""} did not start: ${error}\n\nIts brief waits on it. Spawn it again with --device naming another machine and end this one with \`cast kill ${ref}\`, or have a person pick a machine on its page.`,
    }),
    origin: "scheduler",
    client_id: `start-failed:${conv._id}:${token ?? ""}`,
  });
}
