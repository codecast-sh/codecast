// The Vault redaction feed, cut to fit. A Convex function returns at most
// 16 MiB and arrays of at most 8,192 entries, and an HTTP action answers with
// at most 20 MiB (HTTP_ACTION_BODY_LIMIT in the revision production runs). A
// long file counts thousands of values (redactionValuesOf's pieces), so a
// person's feed passes all three. The /cli/vault/redaction-values route reads
// it a part at a time (secrets.redactionPlan, then redactionPart), joins the
// parts into the one list every daemon expects, and compresses a list too long
// to send plain.

import { gzipSync } from "fflate";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { SecretKind } from "@codecast/shared/contracts/secrets";
import { CLI_CORS_HEADERS } from "./cliRoute";
import type { FeedRef, ValueRef } from "./secretFeed";

const PAGE = 8_000;
// Characters of JSON in one part, checked after each value read: at three bytes a character, and one 512 KB value past it, still under 16 MiB.
const PART_CHARS = 3_000_000;
/** Refs one part is offered, and how many of their ciphertexts it holds at once. */
const PART_REFS = 256;
const LOAD_REFS = 32;
const WARN_BYTES = 12 * 1024 * 1024;
// Past this a reply goes out compressed: sent plain it would soon be refused.
const PLAIN_BYTES = 18 * 1024 * 1024;
// Convex drops the pieces of a stream past its 20 MiB and answers 200 all the
// same: the list would arrive short and still parse. So a longer one is refused here.
const SENT_BYTES = 20 * 1024 * 1024 - 1024;

type RedactionValue = { name: string; value: string };
export type RedactionFeed = { version: string; values: RedactionValue[] };
/** `values` is the first page, `more` the rest. */
export type PagedRedactionFeed = RedactionFeed & { more?: RedactionValue[][] };

/** What a person's feed holds, as refs: opening one takes redactionPart, which asks again whether it is still theirs. */
export type RedactionPlan = { user_id: Id<"users">; version: string; rows: { id: Id<"secrets">; name: string; kind: SecretKind; workspace: string; values: ValueRef[] }[] };
/** The values of the first `read` refs, as the inside of a JSON array. */
export type RedactionPart = { text: string; count: number; read: number };

export function pageRedactionFeed({ version, values }: RedactionFeed): PagedRedactionFeed {
  if (values.length <= PAGE) return { version, values };
  const more: RedactionValue[][] = [];
  for (let i = PAGE; i < values.length; i += PAGE) more.push(values.slice(i, i + PAGE));
  return { version, values: values.slice(0, PAGE), more };
}

/** Opens refs in order until the part is full; at least one, so a reader always moves on. */
export async function readPart(
  refs: FeedRef[],
  load: (refs: FeedRef[]) => Promise<(string | null)[]>,
  open: (ref: FeedRef, enc: string | null) => Promise<string[]>,
  limit = PART_CHARS,
): Promise<RedactionPart> {
  const out: string[] = [];
  const sent = new Set<string>();
  let chars = 0;
  for (let at = 0; at < refs.length; at += LOAD_REFS) {
    const some = refs.slice(at, at + LOAD_REFS);
    const encs = await load(some);
    for (const [i, ref] of some.entries()) {
      for (const value of await open(ref, encs[i])) {
        // Kept versions of one entry mostly repeat its values.
        const item = JSON.stringify({ name: ref.name, value });
        if (sent.has(item)) continue;
        sent.add(item);
        out.push(item);
        chars += item.length + 1;
      }
      if (chars >= limit) return { text: out.join(","), count: out.length, read: at + i + 1 };
    }
  }
  return { text: out.join(","), count: out.length, read: refs.length };
}

/** The pieces as one body, each let go once sent: joined first, a long list would sit in the action's 64 MB twice. */
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
}

/**
 * A reply built piece by piece: plain up to `plainMax` bytes, gzip past it when
 * the client reads gzip. Each piece is a gzip member of its own, which a reader
 * joins: fflate 0.4.8's streaming Gzip writes blocks that do not unpack for
 * some piece sizes, and one gzipSync would hold the whole list twice.
 */
export function replyBody(gzip: boolean, plainMax = PLAIN_BYTES) {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let zipped = false;
  const pack = (piece: Uint8Array) => gzipSync(piece, { level: 1 });
  return {
    add(text: string) {
      const piece = encoder.encode(text);
      bytes += piece.length;
      if (!zipped && gzip && bytes > plainMax) {
        zipped = true;
        chunks.forEach((c, i) => { chunks[i] = pack(c); });
      }
      chunks.push(zipped ? pack(piece) : piece);
    },
    end: () => ({ sent: chunks.reduce((n, c) => n + c.length, 0), body: streamOf(chunks), bytes, gzipped: zipped }),
  };
}

/**
 * The feed as the daemon reads it, `{version, values}`; a refusal passes through.
 * The version is the plan's, so a change made while the parts are read moves it
 * and the daemon asks again. A part that fails fails the reply: a short list
 * never goes out. Parts run one after another, since every machine asks at once.
 */
export async function redactionReply(ctx: any, body: any, request: Request, sentMax = SENT_BYTES): Promise<Response | { error: string }> {
  const plan: RedactionPlan | { error: string } = await ctx.runAction((internal as any).secrets.redactionPlan, { api_token: body.api_token });
  if ("error" in plan) return plan;
  const refs: FeedRef[] = plan.rows.flatMap(({ values, ...row }) => values.map((ref) => ({ ...row, ...ref })));
  const reply = replyBody(/\bgzip\b/.test(request.headers.get("accept-encoding") ?? ""));
  reply.add(`{"version":${JSON.stringify(plan.version)},"values":[`);
  let count = 0;
  for (let at = 0; at < refs.length; ) {
    const part: RedactionPart = await ctx.runAction((internal as any).secrets.redactionPart, { user_id: plan.user_id, refs: refs.slice(at, at + PART_REFS) });
    if (part.count) reply.add((count ? "," : "") + part.text);
    count += part.count;
    at += part.read;
  }
  reply.add("]}");
  const { body: stream, sent, bytes, gzipped } = reply.end();
  const size = `[vault-feed] ${count} values, ${bytes} bytes, ${sent} sent`;
  if (bytes > WARN_BYTES) console.warn(`${size}: the list is long`);
  else console.log(size);
  if (sent > sentMax) throw new Error(`the vault feed is too long to send: ${sent} bytes`);
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json", ...(gzipped ? { "Content-Encoding": "gzip" } : {}), ...CLI_CORS_HEADERS } });
}
