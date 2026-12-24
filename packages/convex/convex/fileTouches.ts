import { mutation, internalMutation } from "./functions";
import { v } from "convex/values";
import { verifyApiToken } from "./apiTokens";
import { cliSessionClassifier } from "./cliSessionClassifier";
import { resolveConversationRef } from "./conversations";
import { resolveSearchSelf, selfFamilyTest } from "./lib/searchSelf";
import { Doc, Id } from "./_generated/dataModel";
import { leavesNoMemory } from "./lib/searchSelf";

export const recordTouch = internalMutation({
  args: {
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    file_path: v.string(),
    operation: v.union(
      v.literal("read"),
      v.literal("edit"),
      v.literal("write"),
      v.literal("delete"),
      v.literal("glob"),
      v.literal("grep")
    ),
    line_range: v.optional(v.string()),
    message_index: v.number(),
    timestamp: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("file_touches", args);
  },
});

export const findByFile = mutation({
  args: {
    api_token: v.string(),
    file_path: v.string(),
    limit: v.optional(v.number()),
    // An agent is asking (the request names its session): a session started without memory is left out (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const result = await verifyApiToken(ctx, args.api_token);
    if (!result) {
      return { error: "Unauthorized" };
    }

    const limit = args.limit ?? 20;

    const touches = await ctx.db
      .query("file_touches")
      .withIndex("by_user_file", (q) =>
        q.eq("user_id", result.userId).eq("file_path", args.file_path)
      )
      .order("desc")
      .take(limit);

    const conversationIds = [...new Set(touches.map((t) => t.conversation_id))];
    const conversations = await Promise.all(
      conversationIds.map((id) => ctx.db.get(id))
    );
    const convMap = new Map(
      conversations.filter(Boolean).map((c) => [c!._id.toString(), c])
    );

    const results = touches.filter((t) => !args.agent_read || !leavesNoMemory(convMap.get(t.conversation_id.toString()) ?? {})).map((t) => {
      const conv = convMap.get(t.conversation_id.toString());
      return {
        conversation_id: t.conversation_id,
        session_id: conv?.session_id,
        title: conv?.title || "Untitled",
        operation: t.operation,
        line_range: t.line_range,
        message_index: t.message_index,
        timestamp: new Date(t.timestamp).toISOString(),
      };
    });

    return { touches: results, count: results.length };
  },
});

export const findSimilar = mutation({
  args: {
    api_token: v.string(),
    file_path: v.optional(v.string()),
    session_id: v.optional(v.string()),
    limit: v.optional(v.number()),
    // The calling session (lib/searchSelf): it and its workers are left out
    // of file matches unless include_self is set, as in searchForCLI.
    self_conversation_id: v.optional(v.string()),
    self_session_id: v.optional(v.string()),
    include_self: v.optional(v.boolean()),
    // An agent is asking (the request names its session): a session started without memory is left out (lib/noMemory.ts).
    agent_read: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const result = await verifyApiToken(ctx, args.api_token);
    if (!result) {
      return { error: "Unauthorized" };
    }

    const limit = args.limit ?? 10;

    if (args.file_path) {
      const touches = await ctx.db
        .query("file_touches")
        .withIndex("by_user_file", (q) =>
          q.eq("user_id", result.userId).eq("file_path", args.file_path!)
        )
        .order("desc")
        .take(100);

      const conversationIds = [...new Set(touches.map((t) => t.conversation_id))];
      const selfId = args.include_self
        ? null
        : await resolveSearchSelf(ctx, result.userId, { conversation_id: args.self_conversation_id, session_id: args.self_session_id });
      const inSelfFamily = selfId ? selfFamilyTest(ctx, selfId) : null;
      const conversations: Doc<"conversations">[] = [];
      let excludedSelf = 0;
      for (const id of conversationIds) {
        if (conversations.length >= limit) break;
        const conv = await ctx.db.get(id);
        if (!conv || (args.agent_read && leavesNoMemory(conv))) continue;
        if (inSelfFamily && (await inSelfFamily(conv))) { excludedSelf++; continue; }
        conversations.push(conv);
      }

      // Same liveness fields as a feed or search row, so `cast context` can
      // show whether a file match is live, done, or long gone.
      const classifier = cliSessionClassifier(ctx, Date.now());
      const results = await Promise.all(conversations.map(async (c) => ({
        conversation_id: c!._id,
        // The id `cast read` and search rows use, so a session found both by
        // text and by file is one row.
        short_id: c!.short_id || c!._id.toString().slice(0, 7),
        session_id: c!.session_id,
        title: c!.title || "Untitled",
        project_path: c!.project_path,
        updated_at: new Date(c!.updated_at).toISOString(),
        message_count: c!.message_count,
        ...(await classifier.rowFields(c!)),
        match_type: "file",
        match_detail: args.file_path,
      })));

      const self = excludedSelf && selfId ? await ctx.db.get(selfId) : null;
      return {
        sessions: results,
        count: results.length,
        // Same shape as searchForCLI's.
        ...(excludedSelf ? { excluded_self: { id: self?.short_id || String(selfId).slice(0, 7), sessions: excludedSelf } } : {}),
      };
    }

    if (args.session_id) {
      const allConvs = await ctx.db
        .query("conversations")
        .withIndex("by_user_id", (q) => q.eq("user_id", result.userId))
        .order("desc")
        .take(500);

      // A short id older than the 500 newest goes through the shared resolver;
      // only the caller's own sessions are compared, as before.
      const resolved = allConvs.find(
        (c) => c._id.toString().startsWith(args.session_id!) ||
               c.session_id?.startsWith(args.session_id!)
      ) ?? await resolveConversationRef(ctx, args.session_id, result.userId);
      const sourceConv = resolved && resolved.user_id.toString() === result.userId.toString() ? resolved : null;

      if (!sourceConv) {
        return { error: `No session ${args.session_id} of yours. Find ids with \`cast sessions\` or \`cast search <words>\`.` };
      }

      const sourceTouches = await ctx.db
        .query("file_touches")
        .withIndex("by_conversation", (q) => q.eq("conversation_id", sourceConv._id))
        .collect();

      const sourceFiles = [...new Set(sourceTouches.map((t) => t.file_path))];

      if (sourceFiles.length === 0) {
        const sameProject = await ctx.db
          .query("conversations")
          .withIndex("by_user_id", (q) => q.eq("user_id", result.userId))
          .filter((q) => q.eq(q.field("project_path"), sourceConv!.project_path))
          .order("desc")
          .take(limit + 1);

        const results = sameProject
          .filter((c) => c._id.toString() !== sourceConv!._id.toString() && !(args.agent_read && leavesNoMemory(c)))
          .slice(0, limit)
          .map((c) => ({
            conversation_id: c._id,
            session_id: c.session_id,
            title: c.title || "Untitled",
            project_path: c.project_path,
            updated_at: new Date(c.updated_at).toISOString(),
            message_count: c.message_count,
            match_type: "project",
            match_detail: c.project_path,
          }));

        return { sessions: results, count: results.length };
      }

      const relatedConvIds = new Map<string, { count: number; files: string[] }>();
      for (const filePath of sourceFiles.slice(0, 20)) {
        const touches = await ctx.db
          .query("file_touches")
          .withIndex("by_user_file", (q) =>
            q.eq("user_id", result.userId).eq("file_path", filePath)
          )
          .take(50);

        for (const t of touches) {
          const convId = t.conversation_id.toString();
          if (convId === sourceConv._id.toString()) continue;

          const existing = relatedConvIds.get(convId) || { count: 0, files: [] };
          existing.count++;
          if (!existing.files.includes(filePath)) {
            existing.files.push(filePath);
          }
          relatedConvIds.set(convId, existing);
        }
      }

      const sortedConvIds = Array.from(relatedConvIds.entries())
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, limit);

      const conversations: Array<Doc<"conversations"> | null> = await Promise.all(
        sortedConvIds.map(([id]) => ctx.db.get(id as Id<"conversations">))
      );

      const results = conversations.map((c, i) => ({ c, files: sortedConvIds[i][1].files })).filter(({ c }) => c && !(args.agent_read && leavesNoMemory(c))).map(({ c, files }) => ({
        conversation_id: c!._id,
        session_id: c!.session_id,
        title: c!.title || "Untitled",
        project_path: c!.project_path,
        updated_at: new Date(c!.updated_at).toISOString(),
        message_count: c!.message_count,
        match_type: "files",
        match_detail: `${files.length} shared files`,
      }));

      return { sessions: results, count: results.length };
    }

    return { sessions: [], count: 0, error: "Must specify file_path or session_id" };
  },
});

export const getConversationTouches = mutation({
  args: {
    api_token: v.string(),
    conversation_id: v.string(),
  },
  handler: async (ctx, args) => {
    const result = await verifyApiToken(ctx, args.api_token);
    if (!result) {
      return { error: "Unauthorized" };
    }

    const conv = await ctx.db
      .query("conversations")
      .filter((q) => {
        const idMatch = q.eq(q.field("_id"), args.conversation_id as any);
        const sessionMatch = q.eq(q.field("session_id"), args.conversation_id);
        return q.or(idMatch, sessionMatch);
      })
      .first();

    if (!conv) {
      const allConvs = await ctx.db
        .query("conversations")
        .withIndex("by_user_id", (q) => q.eq("user_id", result.userId))
        .take(1000);

      const match = allConvs.find(
        (c) => c._id.toString().includes(args.conversation_id) ||
               c.session_id?.includes(args.conversation_id)
      );

      if (!match) {
        return { error: "Conversation not found" };
      }

      const touches = await ctx.db
        .query("file_touches")
        .withIndex("by_conversation", (q) => q.eq("conversation_id", match._id))
        .collect();

      const fileStats = new Map<string, { reads: number; edits: number; writes: number }>();
      for (const t of touches) {
        const stats = fileStats.get(t.file_path) || { reads: 0, edits: 0, writes: 0 };
        if (t.operation === "read") stats.reads++;
        else if (t.operation === "edit") stats.edits++;
        else if (t.operation === "write") stats.writes++;
        fileStats.set(t.file_path, stats);
      }

      const files = Array.from(fileStats.entries()).map(([path, stats]) => ({
        file_path: path,
        ...stats,
      }));

      return { files, count: files.length };
    }

    if (conv.user_id.toString() !== result.userId.toString()) {
      return { error: "Unauthorized" };
    }

    const touches = await ctx.db
      .query("file_touches")
      .withIndex("by_conversation", (q) => q.eq("conversation_id", conv._id))
      .collect();

    const fileStats = new Map<string, { reads: number; edits: number; writes: number }>();
    for (const t of touches) {
      const stats = fileStats.get(t.file_path) || { reads: 0, edits: 0, writes: 0 };
      if (t.operation === "read") stats.reads++;
      else if (t.operation === "edit") stats.edits++;
      else if (t.operation === "write") stats.writes++;
      fileStats.set(t.file_path, stats);
    }

    const files = Array.from(fileStats.entries()).map(([path, stats]) => ({
      file_path: path,
      ...stats,
    }));

    return { files, count: files.length };
  },
});
