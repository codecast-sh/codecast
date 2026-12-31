// The Vault redaction feed, cut to fit. A Convex function returns at most
// 16 MiB and arrays of at most 8,192 entries, and an HTTP action answers with
// at most 20 MiB (HTTP_ACTION_BODY_LIMIT in the revision production runs). A
// long file counts thousands of values (redactionValuesOf's pieces), so a
// person's feed passes all three. The /cli/vault/redaction-values route reads
// it a part at a time (secrets.redactionPlan, then redactionPart), joins the
// parts into the one list every daemon expects, and compresses a list too long
// to send plain.
//
// Every agent shell of a person holds the token this feed answers to, so the
// feed must not carry a value: /cli/vault/redaction-digests sends salted
// digests in each value's place (@codecast/shared/contracts/valueDigest).
// /cli/vault/redaction-values still sends the values, for daemons from before
// the digests, until VAULT_VALUES_FEED=off closes it (docs/architecture/vault.md).

import { gzipSync } from "fflate";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { SecretKind } from "@codecast/shared/contracts/secrets";
import { newDigestSalt } from "@codecast/shared/contracts/valueDigest";
import { CLI_CORS_HEADERS } from "./cliRoute";
import type { FeedRef, ValueRef } from "./secretFeed";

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

/** What a person's feed holds, as refs: opening one takes redactionPart, which asks again whether it is still theirs. */
export type RedactionPlan = { user_id: Id<"users">; version: string; rows: { id: Id<"secrets">; name: string; kind: SecretKind; workspace: string; seal_row?: string; values: ValueRef[] }[] };
/** The values of the first `read` refs: a JSON object a line (JSON holds no raw line break), one string since an array stops at 8,192. */
export type RedactionPart = { text: string; read: number };

const itemOf = (name: string, value: string) => JSON.stringify({ name, value });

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
        if (!value) continue;
        const item = itemOf(ref.name, value);
        if (sent.has(item)) continue;
        sent.add(item);
        out.push(item);
        chars += item.length + 1;
      }
      if (chars >= limit) return { text: out.join("\n"), read: at + i + 1 };
    }
  }
  return { text: out.join("\n"), read: refs.length };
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

/** Closes the feed of plaintext values once every daemon reads digests. Refused with a sentence, never with 404: a daemon reads 404 as "no Vault" and would sync unredacted. */
export const valuesFeedClosed = () => process.env.VAULT_VALUES_FEED === "off";
export const VALUES_FEED_CLOSED = "This codecast is too old to redact Vault values on this server. Update it with `cast update`.";

/**
 * The feed as the daemon reads it: `{version, salt, digests}`, or `{version, values}` for a daemon from before
 * the digests; a refusal passes through.
 * The version is the plan's, so a change made while the parts are read moves it
 * and the daemon asks again. A part that fails fails the reply: a short list
 * never goes out. Parts run one after another, since every machine asks at once.
 */
export async function redactionReply(ctx: any, body: any, request: Request, as: "digests" | "values", sentMax = SENT_BYTES): Promise<Response | { error: string }> {
  if (as === "values" && valuesFeedClosed()) return { error: VALUES_FEED_CLOSED };
  const salt = as === "digests" ? newDigestSalt() : undefined;
  const plan: RedactionPlan | { error: string } = await ctx.runAction((internal as any).secrets.redactionPlan, { api_token: body.api_token });
  if ("error" in plan) return plan;
  const refs: FeedRef[] = plan.rows.flatMap(({ values, ...row }) => values.map((ref) => ({ ...row, ...ref })));
  const reply = replyBody(/\bgzip\b/.test(request.headers.get("accept-encoding") ?? ""));
  reply.add(`{"version":${JSON.stringify(plan.version)},${salt ? `"salt":"${salt}","digests"` : `"values"`}:[`);
  let count = 0;
  // Values already sent of the entry the last part stopped inside: its kept versions repeat them in the next part.
  let carried = new Set<string>();
  for (let at = 0; at < refs.length; ) {
    const part: RedactionPart = await ctx.runAction((internal as any).secrets.redactionPart, { user_id: plan.user_id, refs: refs.slice(at, at + PART_REFS), salt });
    const items = (part.text ? part.text.split("\n") : []).filter((item) => !carried.has(item));
    if (items.length) reply.add((count ? "," : "") + items.join(","));
    count += items.length;
    const [first, last, next] = [refs[at], refs[at + part.read - 1], refs[at + part.read]];
    at += part.read;
    if (next?.id !== last.id) carried = new Set();
    else {
      if (first.id !== last.id) carried = new Set();
      const own = itemOf(last.name, "").slice(0, -2);
      for (const item of items) if (item.startsWith(own)) carried.add(item);
    }
  }
  reply.add("]}");
  const { body: stream, sent, bytes, gzipped } = reply.end();
  const size = `[vault-feed] ${count} values, ${bytes} bytes, ${sent} sent`;
  if (bytes > WARN_BYTES) console.warn(`${size}: the list is long`);
  else console.log(size);
  if (sent > sentMax) throw new Error(`the vault feed is too long to send: ${sent} bytes`);
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json", ...(gzipped ? { "Content-Encoding": "gzip" } : {}), ...CLI_CORS_HEADERS } });
}
