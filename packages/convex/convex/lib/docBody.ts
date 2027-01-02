import { ConvexError } from "convex/values";
import { draftTextNodes } from "@codecast/shared/docs";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { packSnapshotContent } from "./docSnapshot";
import { canAccessDoc, canAccessPlan, nameOutside, resolveSessionConversation } from "./access";
import { resolveActor } from "./actor";
import { limitLeavesOpen } from "./limitedDoc";

// ── Whole-body writes ───────────────────────────────────────────────────────
// A doc's text lives in two places: `content` (markdown) and the collab
// editor's history (doc_snapshots + doc_deltas). The editor saves its live
// state back to `content` one second after the last keystroke
// (docSync.submitSnapshot), so until then the newest delta is ahead of the
// newest snapshot and `content` trails what the person sees.
//
// Every write that replaces the body goes through writeDocBody. It refuses
// while the editor holds unsaved steps (rewriting the collab history would
// delete them), refuses a write computed from an older read (its `base`), and
// writes `content` and the collab snapshot in one transaction so an open
// editor remounts on the new text. A role doc's after-write hook
// (orgRoles.afterRoleDocWrite) stays with the caller, which may already own it.

/** The collab history's newest version, and its newest delta when that delta
 *  is not in `content` yet. */
export async function docLiveState(ctx: QueryCtx, docId: string): Promise<{ version: number; unsaved: any | null }> {
  const delta = await ctx.db.query("doc_deltas").withIndex("id_version", (q: any) => q.eq("id", docId)).order("desc").first();
  const snapshot = await ctx.db.query("doc_snapshots").withIndex("id_version", (q: any) => q.eq("id", docId)).order("desc").first();
  const saved = snapshot?.version ?? 0;
  return { version: Math.max(delta?.version ?? 0, saved), unsaved: delta && delta.version > saved ? delta : null };
}

/** What a read saw: the collab version and a hash of `content`. A person's
 *  steps move the version; any other write changes the hash. */
export function docRevision(content: string | undefined | null, version: number): string {
  const text = content ?? "";
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${version}.${(h >>> 0).toString(36)}.${text.length.toString(36)}`;
}

function ago(at: number, now: number): string {
  if (!Number.isFinite(at)) return "earlier";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

async function personName(ctx: QueryCtx, userId: Id<"users"> | undefined): Promise<string> {
  const user = userId ? await ctx.db.get(userId) : null;
  return user?.name || (user as any)?.github_username || "Someone";
}

/** Refuse while the editor holds steps not saved to `content`: anything
 *  computed from `content` now (a whole body, a find-and-replace) would miss
 *  them, and rewriting the collab history would delete them. */
export async function refuseUnsavedEdits(
  ctx: QueryCtx,
  doc: Doc<"docs">,
  live?: { unsaved: any | null },
  reread = `re-read it with \`cast doc show ${doc._id} --full\``,
): Promise<void> {
  const { unsaved } = live ?? (await docLiveState(ctx, doc._id));
  const now = Date.now();
  if (!unsaved) {
    // Steps a person typed a moment ago may still be on their way: the editor
    // sends its cursor with every keystroke (CollabDocEditor's presence), so a
    // cursor that just moved means typing the server may not have yet.
    const typing = await ctx.db.query("doc_presence").withIndex("by_doc", (q: any) => q.eq("doc_id", String(doc._id)))
      .filter((q: any) => q.gt(q.field("updated_at"), now - CURSOR_MOVED_MS)).first();
    if (typing && typing.cursor_pos !== undefined) {
      throw docConflict("live_edit", `${typing.user_name} is editing it in the editor right now. Nothing was written. Wait a few seconds, ${reread}, and write again.`);
    }
    return;
  }
  const who = await personName(ctx, unsaved.user_id);
  const at = unsaved._creationTime;
  throw docConflict("live_edit", now - at < LIVE_EDIT_FRESH_MS
    ? `${who} is editing it in the editor right now and their last change is not saved to the doc yet. Nothing was written. Wait a few seconds, ${reread}, and write again.`
    : `${who}'s editor left changes unsaved ${ago(at, now)}. Opening the doc in the browser saves them; \`--force\` writes over them.`);
}

/** A person's editor has sent steps more recently than this: they are typing,
 *  and the save lands in about a second. Older unsaved steps were left by a
 *  tab that closed or failed to save. */
const LIVE_EDIT_FRESH_MS = 30_000;

/** A cursor that moved this recently in the editor counts as typing in flight. */
const CURSOR_MOVED_MS = 3_000;

function docConflict(reason: "stale" | "live_edit" | "no_base", message: string): ConvexError<any> {
  return new ConvexError({ code: "CONFLICT", reason, message });
}

export type DocWriter = { name: string; session?: string };

/** The writer a CLI call acts as: the token's person, and the session it runs in. */
export async function cliDocWriter(ctx: MutationCtx, userId: Id<"users">, sessionRef: string | undefined): Promise<DocWriter> {
  const conv = sessionRef ? await resolveSessionConversation(ctx, userId, sessionRef) : null;
  const actor = await resolveActor(ctx, userId, conv);
  // The doc is about to name the session as its writer (content_writer.session), a pointer nothing indexes.
  if (conv) await nameOutside(ctx, userId, undefined, conv as any, "doc");
  return { name: actor.name ?? "Someone", session: (conv as any)?.short_id ?? undefined };
}

/**
 * Replace a doc's (content, title) as one write. `base` is the revision the
 * new text was computed from. A caller whose text came from outside this
 * transaction (a CLI, the assistant) passes `requireBase`, so a write that
 * names no base is refused rather than trusted; a write computed here from
 * the stored text needs none. The unsaved-steps check always runs. `force`
 * skips both, discarding whatever they protect.
 */
export async function writeDocBody(
  ctx: MutationCtx,
  doc: Doc<"docs">,
  fields: { content: string; title: string },
  opts: { writer: DocWriter; base?: string; requireBase?: boolean; force?: boolean; reread?: string; extra?: Record<string, unknown> },
): Promise<{ revision: string }> {
  const now = Date.now();
  // How this caller reads the doc again; each writer names its own read.
  const reread = opts.reread ?? `re-read it with \`cast doc show ${doc._id} --full\``;
  const live = await docLiveState(ctx, doc._id);
  if (!opts.force) await refuseUnsavedEdits(ctx, doc, live, reread);
  if (!opts.force && opts.requireBase && opts.base === undefined) {
    throw docConflict("no_base", `This write does not say which version of "${doc.title}" it was computed from, so it could undo edits made since. Nothing was written. ${reread[0].toUpperCase()}${reread.slice(1)} and write again (an older cast needs \`cast update\` first).`);
  }
  if (!opts.force && opts.base !== undefined && opts.base !== docRevision(doc.content, live.version)) {
    const baseVersion = Number(opts.base.split(".")[0]);
    const step = Number.isFinite(baseVersion) && live.version > baseVersion
      ? await ctx.db.query("doc_deltas").withIndex("id_version", (q: any) => q.eq("id", doc._id).gt("version", baseVersion)).order("desc").first()
      : null;
    const writer = (doc as any).content_writer as { name: string; session?: string; at: number } | undefined;
    const newer = step
      ? `${await personName(ctx, step.user_id)} edited it in the editor ${ago(step._creationTime, now)}`
      : writer
        ? `${writer.name}${writer.session ? ` (session ${writer.session})` : ""} wrote it ${ago(writer.at, now)}`
        : `it was edited ${ago(doc.updated_at, now)}`;
    throw docConflict("stale", `"${doc.title}" changed since you read it: ${newer}. Nothing was written. ${reread[0].toUpperCase()}${reread.slice(1)}, redo your change on that text, and write again.`);
  }
  const version = live.version + 1;
  await ctx.db.patch(doc._id, {
    content: fields.content,
    title: fields.title,
    updated_at: now,
    cli_edited_at: now,
    content_writer: { name: opts.writer.name, ...(opts.writer.session ? { session: opts.writer.session } : {}), at: now },
    ...opts.extra,
  } as any);
  await rewriteCollab(ctx, doc._id, fields.content, version);
  return { revision: docRevision(fields.content, version) };
}

/** Replace the collab history with `content` as one snapshot at `version`,
 *  which must be past every version an open editor holds, snapshots AND
 *  deltas (the newest snapshot often trails the deltas). A version at or
 *  below one a tab already reached would let that tab keep syncing steps
 *  written against the old content on top of the new (docSync's stepsAfter
 *  refuses only clients behind the rewrite). */
export async function rewriteCollab(ctx: MutationCtx, docId: string, content: string, version: number): Promise<void> {
  const snapshots = await ctx.db.query("doc_snapshots").withIndex("id_version", (q: any) => q.eq("id", docId)).collect();
  const deltas = await ctx.db.query("doc_deltas").withIndex("id_version", (q: any) => q.eq("id", docId)).collect();
  for (const d of deltas) await ctx.db.delete(d._id);
  const content_gz = packSnapshotContent(JSON.stringify(markdownToDoc(content)));
  const [keep, ...rest] = snapshots.sort((a: any, b: any) => b.version - a.version);
  // Write the compressed form and drop any legacy uncompressed content so the
  // row carries exactly one representation (see doc_snapshots in schema.ts).
  if (keep) await ctx.db.patch(keep._id, { content_gz, content: undefined, version });
  else await ctx.db.insert("doc_snapshots", { id: docId, version, content_gz });
  for (const s of rest) await ctx.db.delete(s._id);
}


// The markdown a CLI or API write stores, as the collab editor's document.
type DocNode = { type: string; attrs?: Record<string, any>; content?: DocNode[]; text?: string };

export function markdownToDoc(text: string): DocNode {
  const lines = text.split("\n");
  const content: DocNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const node: DocNode = { type: "codeBlock" };
      if (lang) node.attrs = { language: lang };
      if (codeLines.length > 0) node.content = [{ type: "text", text: codeLines.join("\n") }];
      content.push(node);
      continue;
    }

    if (/^---+$/.test(line.trim())) { content.push({ type: "horizontalRule" }); i++; continue; }

    // The editor has headings 1 to 3 (web editorExtensions); a deeper one
    // stays its literal text in a paragraph rather than showing as an H1.
    const hm = line.match(/^(#{1,3})\s+(.+)/);
    if (hm) {
      content.push({ type: "heading", attrs: { level: hm[1].length }, content: draftTextNodes(hm[2]) });
      i++;
      continue;
    }

    if (line.startsWith("> ")) {
      const ql: string[] = [];
      while (i < lines.length && lines[i].startsWith("> ")) { ql.push(lines[i].slice(2)); i++; }
      content.push({ type: "blockquote", content: [{ type: "paragraph", content: draftTextNodes(ql.join("\n")) }] });
      continue;
    }

    if (/^[-*]\s/.test(line)) {
      const items: DocNode[] = [];
      while (i < lines.length && /^[-*]\s/.test(lines[i])) {
        items.push({ type: "listItem", content: [{ type: "paragraph", content: draftTextNodes(lines[i].replace(/^[-*]\s/, "")) }] });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    if (line.trim() === "") { i++; continue; }

    // A paragraph runs until a line another block claims. Its first line is
    // always its own: a line no block above took ("#tag", "#### Deep") would
    // otherwise stop the loop without consuming anything.
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() !== "" &&
           !/^#{1,3}\s+\S/.test(lines[i]) && !lines[i].startsWith("```") &&
           !lines[i].startsWith("> ") && !/^[-*]\s/.test(lines[i]) &&
           !/^---+$/.test(lines[i].trim())) {
      paraLines.push(lines[i]);
      i++;
    }
    const pc: DocNode[] = [];
    paraLines.forEach((pl, idx) => {
      if (idx > 0) pc.push({ type: "hardBreak" });
      // Drafting spans (@codecast/shared/docs drafting) open as live editor marks.
      pc.push(...draftTextNodes(pl));
    });
    if (pc.length > 0) content.push({ type: "paragraph", content: pc });
  }

  if (content.length === 0) content.push({ type: "paragraph" });
  return { type: "doc", content };
}

// A whole-body write refuses while a person's editor holds steps it has not
// saved yet (writeDocBody). The editor saves a second after
// its last step reaches the server, which on a live rig measured about five
// seconds after the last keystroke, so wait that out before answering.
// wait_ms bounds the wait.
export async function waitingOutLiveEdits<T>(body: any, run: (args: any) => Promise<T>): Promise<T> {
  const { wait_ms, ...args } = body;
  const deadline = Date.now() + (typeof wait_ms === "number" ? Math.min(Math.max(wait_ms, 0), 15_000) : 10_000);
  for (;;) {
    try {
      return await run(args);
    } catch (e: any) {
      if (e?.data?.reason !== "live_edit" || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}


// ── Plan versions (planVersionsSchema.ts) ───────────────────────────────────
// docs.create answers a plan_mode save that names its tool call (`tool_use_id`
// and `called_at`) from these rows, not from what any machine remembers: an id
// already held does nothing, the doc shows the newest call, and text a person
// typed is kept before a version replaces it.

/** The version the CLI sends with: what is sent, if it is well formed. */
export function planVersionCall(args: { tool_use_id?: string; called_at?: number }): { toolUseId: string; calledAt: number } | undefined {
  const id = args.tool_use_id;
  if (typeof id !== "string" || !id || id.length > 256 || typeof args.called_at !== "number" || !Number.isFinite(args.called_at) || args.called_at <= 0) return undefined;
  return { toolUseId: id, calledAt: args.called_at };
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The row that holds this tool call for this person, from any session. */
export async function heldPlanVersion(ctx: QueryCtx, userId: Id<"users">, toolUseId: string): Promise<Doc<"plan_versions"> | null> {
  return await ctx.db.query("plan_versions").withIndex("by_user_tool", (q) => q.eq("user_id", userId).eq("tool_use_id", toolUseId)).first();
}

/** Is a newer agent version already held for the doc? Then this one is stored, not shown. */
export async function isLatePlanVersion(ctx: QueryCtx, docId: Id<"docs">, calledAt: number): Promise<boolean> {
  const newest = await ctx.db.query("plan_versions").withIndex("by_doc_called", (q) => q.eq("doc_id", docId)).order("desc").filter((q) => q.eq(q.field("kind"), "agent")).first();
  return !!newest && newest.called_at >= calledAt;
}

/** The doc's newest version with exactly this text. By index: a doc can hold more text over its versions than one call may read. */
export async function versionWithHash(ctx: QueryCtx, docId: Id<"docs">, hash: string): Promise<Doc<"plan_versions"> | null> {
  return await ctx.db.query("plan_versions").withIndex("by_doc_hash", (q) => q.eq("doc_id", docId).eq("hash", hash)).order("desc").first();
}

/** The doc's text, kept as a row when no row holds it: a person typed it, or an older CLI saved it. Call before replacing it. */
export async function keepEditedText(ctx: MutationCtx, doc: Doc<"docs">, plan_id: Id<"plans"> | undefined): Promise<void> {
  const text = doc.content ?? "";
  if (!text) return;
  const hash = await sha256Hex(text);
  if (await versionWithHash(ctx, doc._id, hash)) return;
  await ctx.db.insert("plan_versions", { user_id: doc.user_id, doc_id: doc._id, plan_id, kind: "edit", called_at: doc.updated_at ?? doc.created_at, content: text, hash, created_at: Date.now() });
}

/**
 * Write one version row. An agent version carries its tool call (`toolUseId`); the text of a file asked for review has no
 * call, and text an older CLI saved is an `edit` row (kind), as keepEditedText keeps it. The review rounds point at the row
 * this returns (lib/planReview versionOfRound).
 */
export async function insertPlanVersion(ctx: MutationCtx, row: { userId: Id<"users">; docId: Id<"docs">; planId?: Id<"plans">; conversationId?: Id<"conversations">; sessionId?: string; toolUseId?: string; calledAt: number; content: string; kind?: "agent" | "edit" }): Promise<Id<"plan_versions">> {
  return await ctx.db.insert("plan_versions", {
    user_id: row.userId, doc_id: row.docId, plan_id: row.planId, conversation_id: row.conversationId, session_id: row.sessionId,
    kind: row.kind ?? "agent", ...(row.toolUseId ? { tool_use_id: row.toolUseId } : {}), called_at: row.calledAt, content: row.content, hash: await sha256Hex(row.content), created_at: Date.now(),
  });
}

/** Was a plan of this conversation saved under this key, whatever became of its doc? Then a missing doc was removed. A Plan subagent's plan on the same session has no key and says nothing about the session's own. */
export async function keyHadPlan(ctx: QueryCtx, conversationId: Id<"conversations">, sourceFile: string): Promise<boolean> {
  return !!(await ctx.db.query("plans").withIndex("by_created_from_conversation_id", (q) => q.eq("created_from_conversation_id", conversationId)).filter((q) => q.eq(q.field("plan_mode_key"), sourceFile)).first());
}

export async function deletePlanVersionsOf(ctx: MutationCtx, docId: Id<"docs">): Promise<void> {
  for (const row of await ctx.db.query("plan_versions").withIndex("by_doc_called", (q) => q.eq("doc_id", docId)).collect()) await ctx.db.delete(row._id);
}

/** A plan's (or a doc's) versions, newest call first, for the people who can read that plan. */
export async function readPlanVersions(ctx: QueryCtx, userId: Id<"users">, ref: { plan_id?: Id<"plans">; doc_id?: Id<"docs"> }, limit: number): Promise<Doc<"plan_versions">[]> {
  if (ref.plan_id) {
    const plan = await ctx.db.get(ref.plan_id);
    if (!plan || !(await canAccessPlan(ctx, userId, plan))) return [];
    const rows = await ctx.db.query("plan_versions").withIndex("by_plan_called", (q) => q.eq("plan_id", ref.plan_id)).order("desc").take(limit);
    // A doc limited to its owner closes every text it held, though the plan stays open to its own readers.
    const open = new Map<string, boolean>();
    for (const id of new Set(rows.map((row) => row.doc_id))) { const doc = await ctx.db.get(id); open.set(String(id), !doc || (await limitLeavesOpen(ctx, doc, userId))); }
    return rows.filter((row) => open.get(String(row.doc_id)));
  }
  if (!ref.doc_id) return [];
  const doc = await ctx.db.get(ref.doc_id);
  if (!doc || !(await canAccessDoc(ctx, userId, doc))) return [];
  const rows = await ctx.db.query("plan_versions").withIndex("by_doc_called", (q) => q.eq("doc_id", ref.doc_id!)).order("desc").take(limit);
  // A row with a plan is read by that plan's readers (an access change on the plan is the plan's to make): the doc's say does not widen it.
  const plans = new Map<string, boolean>();
  const out: Doc<"plan_versions">[] = [];
  for (const row of rows) {
    if (row.plan_id) {
      const key = String(row.plan_id);
      if (!plans.has(key)) { const plan = await ctx.db.get(row.plan_id); plans.set(key, !!plan && (await canAccessPlan(ctx, userId, plan))); }
      if (!plans.get(key)) continue;
    }
    out.push(row);
  }
  return out;
}
