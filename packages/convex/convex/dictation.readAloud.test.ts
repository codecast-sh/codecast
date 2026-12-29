// Read aloud: the audio is made from a STORED message the caller may read,
// behind the dictation switch's twin and the same vendor gate. A client never
// sends the text; a stranger, a private session, a tool result or an
// encrypted message never reaches the vendor.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { READ_ALOUD_CHUNKS_PER_DAY } from "./dictation";
import { rateLimitShardKey, rateLimitShards } from "./rateLimit";
import { vendorUncoveredMessage } from "@codecast/shared/contracts/vendorCoverage";
import { readAloudChunks } from "@codecast/shared/contracts/readAloud";

const realFetch = globalThis.fetch;
const realKey = process.env.OPENAI_API_KEY;
let posted: Array<{ url: string; auth: string | null; body: any }>;
let respond: () => Response;

const mp3 = () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
const FENCE = "`".repeat(3);
// What an agent really writes: a short tool call, a thinking block whose end is
// past the length cut, and a result that never closes.
const MACHINE_REPLY = [
  "Checking now.",
  `<tool_call>{"command":"cat prod.env"}</tool_call>`,
  `<thinking>${"inner ".repeat(9000)}</thinking>`,
  "All done.",
].join("\n");
// Four replies that once leaked tool output and reasoning when their code fences confused the block remover.
const FENCED_ROWS = [
  `${FENCE}x${FENCE} npm test passes.\n<tool_result>\nZEBRA customer row\n</tool_result>\nOutput:\n${FENCE}\ncode\n${FENCE}\nDone.`,
  `Run: ${FENCE}sh\nls\n${FENCE}\n<thinking>The ZEBRA plan</thinking>\n${FENCE}\nmore\n${FENCE}\nDone.`,
  `> ${FENCE}\n> code\n<thinking>The ZEBRA plan</thinking>\n${FENCE}\nmore\n${FENCE}\nDone.`,
  `Output:\n${FENCE}\n<tool_result>\nZEBRA value\n${FENCE}\nmore\n${FENCE}\n</tool_result>\n${FENCE}\nDone.`,
];
// Replies with a closing tag and no opening one, which once spoke the reasoning before it.
const LEFTOVER_ROWS = [
  "DB password is hunter2.\n</think>\n\nThe tests pass.",
  "<thinking>The parser ends at </thinking> too early, password hunter2</thinking>\nDone.",
  "<tool_result>\n  40\t body\n  41\t</tool_result>\n  42\tpassword is hunter2\n</tool_result>\nDone.",
];
// Replies that mention a closing tag in code, as a string (a bare one in a fence is read as the end of reasoning). The words around the mention are read, and the code after it is not.
const CODE_CLOSER_ROWS = [
  `${FENCE}\nconst s = "</think>";\n${FENCE}\n\nThen run it.\n\n${FENCE}sh\nexport DB_PASSWORD=ZEBRA\n${FENCE}`,
  "Close with `</think>` then run `curl -H 'X-Trace: ZEBRA1234' https://api.example.com/v1/things -d '{\"a\":1}'` now.",
  `${FENCE}\nconst s = "[/THINK]";\n${FENCE}\n\nThen run it.\n\n${FENCE}sh\nexport DB_PASSWORD=ZEBRA\n${FENCE}`,
];
// Where code starts is decided by one walk over the lines: a closer in a box, on a table row, glued to a closing fence, after an odd backtick, or inside a span with other words. What is said, and never ZEBRA.
const WALK_ROWS: Array<[text: string, says: string]> = [
  [`Done.\n\n\`★ Insight ─────────\`\n- The guard works like this:\n${FENCE}ts\nconst a = 1;\n\nconst b = ZEBRA1;\n${FENCE}\n\`─────────\`\n\nAll tests pass.`, "Done. All tests pass."],
  ["ZEBRA1 is the reasoning.\n\n★ Insight ─────\nWe should stop.</think>\n─────\n\nThe answer is four.", "The start of this reply was not read. The answer is four."],
  [`Plan ZEBRA1.\n${FENCE}sh\nls\n${FENCE}</think>\n\nRun this:\n\n${FENCE}sh\nrun ZEBRA2\n${FENCE}\n\nDone.`, "The start of this reply was not read. Run this: Done."],
  ["ZEBRA1 calls `foo\nbar` first.</think>Use `baz` here.", "The start of this reply was not read. Use baz here."],
  ["Use `cat </think>` then `run ZEBRA1` now.", "The start of this reply was not read."],
  // Ashot's table, one row each, at the real call:
  [`The customer ZEBRA1 churned.\n\n${FENCE}sh\ncurl -H "X-Trace: ZEBRA2" x\n${FENCE}</think>\n\nRun it:\n\n${FENCE}sh\nrun ZEBRA3\n${FENCE}\n\nDone.`, "The start of this reply was not read. Run it: Done."],
  [`The customer ZEBRA1 churned.\n\n${FENCE}sh\nls\n</think>\n\nAnswer here.\n\n${FENCE}sh\nrun ZEBRA2\n${FENCE}`, "The start of this reply was not read."],
  ["ZEBRA1 is the customer, use `bun test</think>The answer is `bar`.", "The start of this reply was not read."],
  ["The customer ZEBRA1 churned.\n\n| a | b |\n|---|---|\n| 1 | 2 </think> |\n\nAnswer here.", "The start of this reply was not read. Answer here."],
  ["The customer ZEBRA1 churned.\n\n★ Insight ─────\nWe stop here </think>\n─────\n\nAnswer here.", "The start of this reply was not read. Answer here."],
  ["The customer ZEBRA1 churned.\n\nRun `curl -H \"X-Trace: ZEBRA2\"\n  </think> --data x` link now.", "The start of this reply was not read."],  // Round 9, the privacy review's shapes:
  // the privacy review: a fence left open in the reasoning, the closer, then a fence after words
  [`ZEBRA plan.\n${FENCE}\nls\n</think>\nRun this: ${FENCE}bash\nnpm i\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // after a bullet
  [`- ZEBRA plan.\n- ${FENCE}\nls\n</think>\nRun this: ${FENCE}bash\nnpm i\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // after a checkbox
  [`- ZEBRA plan.\n- [ ] ${FENCE}\nls\n</think>\nRun this: ${FENCE}bash\nnpm i\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // after bold text
  [`ZEBRA plan.\n**Plan** ${FENCE}\nls\n</think>\nRun this: ${FENCE}bash\nnpm i\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // the closer and a fence on one line
  [`ZEBRA plan.\n${FENCE}\nls\n</think>${FENCE}ts\nrun x\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // no fence left open at all
  [`ZEBRA plan.\n${FENCE}\nls\n</think>\n${FENCE}\nDone.`, "The start of this reply was not read."],
  // a closer between two spans
  ["ZEBRA so I return `x`</think>`y` is right.", "The start of this reply was not read. y is right."],
  // a long span that holds the closer
  [`ZEBRA ${"w ".repeat(30)}\`${"c".repeat(700)}</think>${"c".repeat(100)}\` rest of it.\n\nAnswer.`, "The start of this reply was not read. Answer. The rest of this reply was not read."],
  // a quoted closer inside a [REASONING] block
  [`[REASONING]ZEBRA "[/REASONING]" more[/REASONING]\n\nAnswer.`, "The rest of this reply was not read."],
  // an opener inside an opener
  [`[REASONING]ZEBRA1 [REASONING] b[/REASONING]\n\nAnswer.`, "The rest of this reply was not read."],
  // assistantfinal named inside the analysis
  [`analysisZEBRA the word assistantfinal marks it. more ZEBRAassistantfinalAnswer here.`, "The start of this reply was not read. Answer here."],
  // words before a final channel
  ["ZEBRA hmm<|channel|>final<|message|>Answer<|return|>", "The start of this reply was not read. <|channel|>final<|message|>Answer<|return|>"],
  // a warning label that looks like a link definition
  ["[WARNING]: this migration deletes the users table, take a backup first.", "[WARNING]: this migration deletes the users table, take a backup first."],
  // an end of turn token at the end
  ["All good, tests pass.<|im_end|>", "All good, tests pass."],
  // Ashot's table of the review of 43dac6d37, one row each, at the real call:
  [`The customer ZEBRA1 churned.\n\n</think>\nRun this: ${FENCE}sh\nrun ZEBRA2\n\nmore ZEBRA3\n${FENCE}\n\nDone.`, "The start of this reply was not read. Run this: Done."],
  ["The customer is ZEBRA1, so I will say `bun test`</think>`bun test` is the command.", "The start of this reply was not read. bun test is the command."],
  [`ZEBRA1 plan.\n${FENCE}sh\nls ZEBRA2\n</think>\nRun this: ${FENCE}sh\nrun ZEBRA3\n${FENCE}\nDone.`, "The start of this reply was not read."],
  [`It is ZEBRA1 and don\`t say it, ${"more words of the plan go on here ".repeat(20)}</think> Answer words.`, "The start of this reply was not read."],
  ['[REASONING]The customer is ZEBRA1 and I end with "[/REASONING]" before ZEBRA2.[/REASONING]\n\nAnswer here.', "The rest of this reply was not read."],
  ["Hmm ZEBRA1 here [/REASONING] Answer words.", "The start of this reply was not read. Answer words."],
  ["Let me see.\n[Tool call] Read file\n  path: ZEBRA1\n\nDone.", "Let me see. Done."],
  // Round 10, the second review's shapes: a closer glued to a closing fence and to a span, a quote or a fence, a span of two holding one, code after words, prose lost.
  [`The customer ZEBRA1 churned.\n${FENCE}\nls\n${FENCE}</think>\`bun test\` passes now.`, "The start of this reply was not read."],
  [`The customer ZEBRA1 churned.\n${FENCE}\nls\n${FENCE}</think>${FENCE}ts\ncode()\n${FENCE}\n\nDone here.`, "The start of this reply was not read."],
  ['ZEBRA1\n```\n"Hi there!"</think>"Hi there!"', "The start of this reply was not read."],
  ["ZEBRA1 uses ``a ` b`` and `x`</think>`y` with ``c ` d`` ok.", "The start of this reply was not read."],
  // Ashot's two lines of the review of a1479d340, word for word, in a fence the reasoning left open.
  [`ZEBRA1\n${FENCE}\nThey said "no."</think>"Yes" is the answer.`, "The start of this reply was not read."],
  [`ZEBRA1\n${FENCE}\n\`bun test .\`</think>\`bun test\``, "The start of this reply was not read."],
  [`Run this: ${FENCE}bash\nnpm install ZEBRA1\nrm -rf ZEBRA2`, "Run this: The rest of this reply was not read."],
  ["10. > Why is it slow?\n\n    The cache was cold. I fixed it.\n\nDone.", "10. Why is it slow? The cache was cold. I fixed it. Done."],
  ["The model wraps its output in ```json.\n\nI strip it before parsing.", "The model wraps its output in json. I strip it before parsing."],
  [`1. Do this:\n\n    > ${FENCE}sh\n    > npm i ZEBRA1\n    > ${FENCE}\n\nAfter words here.`, "1. Do this: After words here."],
  [`One.\n\n${FENCE}sh\nls\n\nProse A is important.\n\n${FENCE}sh\npwd ZEBRA1\n${FENCE}\n\nProse B follows.`, "One. Prose B follows. The rest of this reply was not read."],
];
const MACHINE_OPEN = `Checking now.\n<tool_result>${"SECRET-OUTPUT ".repeat(50)}`;

beforeEach(() => {
  posted = [];
  respond = mp3;
  process.env.OPENAI_API_KEY = "test-key";
  globalThis.fetch = (async (url: any, init: any) => {
    posted.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body) });
    return respond();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = realKey;
});

async function setup(opts: { mode?: "on"; regulated?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ann = await ctx.db.insert("users", { name: "Ann", email: "ann@x.dev", ...(opts.mode ? { read_aloud: opts.mode } : {}) } as any);
    const bob = await ctx.db.insert("users", { name: "Bob", email: "bob@x.dev", read_aloud: "on" } as any);
    let team: string | undefined;
    if (opts.regulated) {
      team = await ctx.db.insert("teams", { name: "Clinic", invite_code: "CLINIC12", created_at: 1, policy: { regulated_data: true } } as any);
      await ctx.db.insert("team_memberships", { user_id: ann, team_id: team as any, role: "admin", joined_at: 1 } as any);
    }
    const conv = (user_id: any, is_private: boolean, extra: object = {}) =>
      ctx.db.insert("conversations", {
        user_id,
        is_private,
        agent_type: "claude_code",
        session_id: `s-${Math.random()}`,
        started_at: 1,
        updated_at: 1,
        message_count: 1,
        status: "active",
        ...extra,
      } as any);
    const mine = await conv(ann, true, team ? { team_id: team } : {});
    const bobs = await conv(bob, true);
    const msg = (conversation_id: any, content: string | undefined, extra: object = {}) =>
      ctx.db.insert("messages", { conversation_id, role: "assistant", content, timestamp: 1, ...extra } as any);
    return {
      ann,
      bob,
      reply: await msg(mine, "All done. Tests pass."),
      long: await msg(mine, Array.from({ length: 400 }, (_, i) => `Sentence ${i} of a long reply.`).join(" ")),
      codeOnly: await msg(mine, `${FENCE}\nrm -rf x\n${FENCE}`),
      encrypted: await msg(mine, undefined, { is_encrypted: true, encrypted_content: "xx" }),
      // Only its ciphertext marks it: the flag is absent, and the text is whatever a client left in `content`.
      encryptedOnly: await msg(mine, "SPOKEN-PRIVATE words", { encrypted_content: "xx" }),
      spokenWords: await msg(mine, "Unique spoken sentence ZEBRA-WORDS here."),
      userMsg: await msg(mine, "please do it", { role: "user" }),
      toolOnly: await msg(mine, "", { tool_results: [{ tool_use_id: "t", content: "SECRET-OUTPUT" }] }),
      withResults: await msg(mine, "Result is fine.", { tool_results: [{ tool_use_id: "t", content: "SECRET-OUTPUT" }] }),
      bobsReply: await msg(bobs, "Bob's private reply."),
      machine: await msg(mine, MACHINE_REPLY),
      machineOpen: await msg(mine, MACHINE_OPEN),
      fenced: await Promise.all(FENCED_ROWS.map((row) => msg(mine, row))),
      leftover: await Promise.all(LEFTOVER_ROWS.map((row) => msg(mine, row))),
      codeCloser: await Promise.all(CODE_CLOSER_ROWS.map((row) => msg(mine, row))),
      walk: await Promise.all(WALK_ROWS.map(([row]) => msg(mine, row))),
    };
  });
  return { t, ids, as: (id: string) => t.withIdentity({ subject: `${id}|session` }) };
}

describe("setReadAloud", () => {
  test("writes the caller's own row, and off clears it", async () => {
    const { t, ids, as } = await setup();
    await as(ids.ann).mutation(api.dictation.setReadAloud, { enabled: true });
    let rows = await t.run(async (ctx) => [await ctx.db.get(ids.ann), await ctx.db.get(ids.bob)]);
    expect(rows[0]!.read_aloud).toBe("on");
    expect(rows[1]!.read_aloud).toBe("on");
    await as(ids.ann).mutation(api.dictation.setReadAloud, { enabled: false });
    rows = await t.run(async (ctx) => [await ctx.db.get(ids.ann)]);
    expect(rows[0]!.read_aloud).toBeUndefined();
  });

  test("refuses a signed-out caller", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.dictation.setReadAloud, { enabled: true })).rejects.toThrow("Not authenticated");
  });
});

describe("speakMessage", () => {
  test("a signed-out caller gets a line and nothing is sent", async () => {
    const { t, ids } = await setup({ mode: "on" });
    expect(await t.action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "signed_out" });
    expect(posted).toHaveLength(0);
  });

  test("while the switch is off nothing is sent", async () => {
    const { ids, as } = await setup();
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "off" });
    expect(posted).toHaveLength(0);
  });

  test("speaks a reply from the stored text, on the server's key", async () => {
    const { ids, as } = await setup({ mode: "on" });
    const res = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 });
    expect(res).toMatchObject({ ok: true, chunk: 0, chunks: 1, truncated: false, mime: "audio/mpeg" });
    if (res.ok) expect(new Uint8Array(res.audio)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(posted).toHaveLength(1);
    expect(posted[0]!.url).toContain("/v1/audio/speech");
    expect(posted[0]!.auth).toBe("Bearer test-key");
    expect(posted[0]!.body).toMatchObject({ input: "All done. Tests pass.", response_format: "mp3" });
  });

  test("a stranger's private reply is refused and nothing is sent", async () => {
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.bobsReply, chunk: 0 })).toMatchObject({ ok: false, reason: "denied" });
    expect(posted).toHaveLength(0);
  });

  test("the person's own message and a tool-only row are not spoken", async () => {
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.userMsg, chunk: 0 })).toMatchObject({ ok: false, reason: "denied" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.toolOnly, chunk: 0 })).toMatchObject({ ok: false, reason: "empty" });
    expect(posted).toHaveLength(0);
  });

  test("tool results never reach the vendor", async () => {
    const { ids, as } = await setup({ mode: "on" });
    await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.withResults, chunk: 0 });
    expect(JSON.stringify(posted)).not.toContain("SECRET-OUTPUT");
    expect(posted[0]!.body.input).toBe("Result is fine.");
  });

  test("tool calls, thinking and unclosed results in the stored text never reach the vendor, and the chunks agree with the client's", async () => {
    const { ids, as } = await setup({ mode: "on" });
    const res = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.machine, chunk: 0 });
    const expected = readAloudChunks(MACHINE_REPLY);
    expect(res).toMatchObject({ ok: true, chunks: expected.chunks.length, truncated: expected.truncated });
    // Where the read ends, for the player to know whether a message that grew was read whole.
    expect(res).toMatchObject({ chars: expected.chunks.join("").length, noted: false });
    expect(posted[0]!.body.input).toBe(expected.chunks[0]);
    expect(posted[0]!.body.input).toBe("Checking now. All done.");
    expect(JSON.stringify(posted)).not.toContain("prod.env");
    expect(JSON.stringify(posted)).not.toContain("inner");
    posted = [];
    const open = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.machineOpen, chunk: 0 });
    expect(open).toMatchObject({ ok: true, chunks: 1 });
    expect(JSON.stringify(posted)).not.toContain("SECRET-OUTPUT");
    // A block with no end takes the rest, and the listener is told the rest was left out.
    expect(posted[0]!.body.input).toBe("Checking now. The rest of this reply was not read.");
  });

  test("tool output and reasoning around code fences never reach the vendor", async () => {
    const { ids, as } = await setup({ mode: "on" });
    for (const [i, id] of ids.fenced.entries()) {
      const expected = readAloudChunks(FENCED_ROWS[i]!);
      for (let chunk = 0; chunk < Math.max(1, expected.chunks.length); chunk++) {
        const res = await as(ids.ann).action(api.dictation.speakMessage, { message_id: id, chunk });
        if (res.ok) expect(res.chunks).toBe(expected.chunks.length);
      }
      expect(expected.chunks.join(" ")).not.toContain("ZEBRA");
    }
    expect(JSON.stringify(posted)).not.toContain("ZEBRA");
    expect(posted.length).toBeGreaterThan(0);
  });

  test("a closing tag with no opening one drops what came before it, and the vendor is told it was left out", async () => {
    const { ids, as } = await setup({ mode: "on" });
    for (const id of ids.leftover) {
      posted = [];
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: id, chunk: 0 })).toMatchObject({ ok: true });
      expect(JSON.stringify(posted)).not.toContain("hunter2");
      expect(posted[0]!.body.input).toStartWith("The start of this reply was not read.");
    }
  });

  test("a closing tag mentioned in code leaves the words around it, and the code after it, as they were", async () => {
    const { ids, as } = await setup({ mode: "on" });
    for (const [i, id] of ids.codeCloser.entries()) {
      posted = [];
      const expected = readAloudChunks(CODE_CLOSER_ROWS[i]!);
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: id, chunk: 0 })).toMatchObject({ ok: true });
      expect(JSON.stringify(posted)).not.toContain("ZEBRA");
      expect(JSON.stringify(posted)).not.toContain("\u0004");
      expect(posted[0]!.body.input).toBe(expected.chunks[0]!);
      expect(posted[0]!.body.input).not.toContain("start of this reply");
    }
    expect(posted[0]!.body.input).toBe("Then run it.");
  });

  test("where code starts is decided by one walk: a closer in a box, a table row, a closing fence or a span sends no ZEBRA", async () => {
    const { ids, as } = await setup({ mode: "on" });
    for (const [i, id] of ids.walk.entries()) {
      posted = [];
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: id, chunk: 0 })).toMatchObject({ ok: true });
      expect(JSON.stringify(posted)).not.toContain("ZEBRA");
      expect(JSON.stringify(posted)).not.toContain("\u0004");
      expect(posted[0]!.body.input).toBe(WALK_ROWS[i]![1]);
    }
  });

  test("code is never sent", async () => {
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.codeOnly, chunk: 0 })).toMatchObject({ ok: false, reason: "empty" });
    expect(posted).toHaveLength(0);
  });

  test("an encrypted message is left to the device", async () => {
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.encrypted, chunk: 0 })).toMatchObject({ ok: false, reason: "encrypted" });
    expect(posted).toHaveLength(0);
  });

  test("a message with only its ciphertext set is encrypted too, and nothing is sent", async () => {
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.encryptedOnly, chunk: 0 })).toMatchObject({ ok: false, reason: "encrypted" });
    expect(posted).toHaveLength(0);
  });

  test("the spoken text is never written to the server log, on success or on a vendor failure", async () => {
    const logged: string[] = [];
    const real = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    for (const k of Object.keys(real) as Array<keyof typeof real>) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      const { ids, as } = await setup({ mode: "on" });
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.spokenWords, chunk: 0 })).toMatchObject({ ok: true });
      respond = () => new Response(JSON.stringify({ error: { message: "Unique spoken sentence ZEBRA-WORDS here." } }), { status: 500 });
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.spokenWords, chunk: 0 })).toMatchObject({ ok: false, reason: "failed" });
    } finally {
      Object.assign(console, real);
    }
    expect(posted[0]!.body.input).toContain("ZEBRA-WORDS");
    expect(logged.some((l) => l.includes("read-aloud"))).toBe(true);
    expect(logged.filter((l) => l.includes("ZEBRA-WORDS"))).toEqual([]);
  });

  test("a long reply is chunked, capped, and each chunk is bounded", async () => {
    const { ids, as } = await setup({ mode: "on" });
    const first = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: 0 });
    expect(first).toMatchObject({ ok: true, chunks: 6, truncated: true });
    expect(posted[0]!.body.input.length).toBeLessThanOrEqual(1200);
    // Past the cap there is nothing to send.
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: 6 })).toMatchObject({ ok: false, reason: "empty" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: -1 })).toMatchObject({ ok: false, reason: "empty" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: 1.5 })).toMatchObject({ ok: false, reason: "empty" });
    expect(posted).toHaveLength(1);
  });

  test("a regulated team without a BAA is refused with the guard's own words", async () => {
    const { ids, as } = await setup({ mode: "on", regulated: true });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toEqual({
      ok: false,
      reason: "refused",
      error: vendorUncoveredMessage("openai", "Clinic"),
    });
    expect(posted).toHaveLength(0);
  });

  test("with no key the answer says so and nothing is sent", async () => {
    delete process.env.OPENAI_API_KEY;
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "unconfigured" });
    expect(posted).toHaveLength(0);
  });

  test("a vendor failure is one plain line, not the vendor's words", async () => {
    respond = () => new Response(JSON.stringify({ error: { message: "quota exceeded for org-secret" } }), { status: 429 });
    const { ids, as } = await setup({ mode: "on" });
    const res = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 });
    expect(res).toEqual({ ok: false, reason: "failed", error: "Read aloud failed" });
  });

  test("an empty clip is a failure, not silence", async () => {
    respond = () => new Response(new Uint8Array([]), { status: 200 });
    const { ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "failed" });
  });
});

describe("the day's allowance", () => {
  /** Every counter row of the person's allowance, as the limiter keeps them. */
  const counts = (t: ReturnType<typeof convexTest>, user: string) =>
    t.run(async (ctx) => {
      const rows = await ctx.db.query("rate_limits").collect();
      return rows.filter((r) => String(r.user_id) === user && r.endpoint.startsWith("readAloud.chunk")).reduce((n, r) => n + r.request_count, 0);
    });

  /** The person's counter at `used` chunks: the allowance is one counter, so it is the only row. */
  const useAllowance = (t: ReturnType<typeof convexTest>, user: string, used: number) =>
    t.run(async (ctx) => {
      await ctx.db.insert("rate_limits", { user_id: user as any, endpoint: rateLimitShardKey("readAloud.chunk", 0), window_start: Date.now(), request_count: used });
    });
  const useUpAllowance = (t: ReturnType<typeof convexTest>, user: string) => useAllowance(t, user, READ_ALOUD_CHUNKS_PER_DAY);

  test("each chunk spoken counts, and only a chunk that reaches the vendor", async () => {
    const { t, ids, as } = await setup({ mode: "on" });
    await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: 0 });
    await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.long, chunk: 1 });
    expect(await counts(t, ids.ann)).toBe(2);
    // Refused for other reasons: the stranger's reply, a message with no prose, a chunk that is not there.
    await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.bobsReply, chunk: 0 });
    await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.codeOnly, chunk: 0 });
    expect(await counts(t, ids.ann)).toBe(2);
  });

  test("the allowance is one counter, so the cut falls at the same count every time", async () => {
    expect(rateLimitShards(READ_ALOUD_CHUNKS_PER_DAY, "readAloud.chunk")).toBe(1);
    const { t, ids, as } = await setup({ mode: "on" });
    await useAllowance(t, ids.ann, READ_ALOUD_CHUNKS_PER_DAY - 1);
    // The 500th chunk is the last one: it plays, the 501st is refused. Run it a few times over to rule out a random pick.
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: true });
    for (let i = 0; i < 6; i++) {
      expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "limited" });
    }
    expect(await counts(t, ids.ann)).toBe(READ_ALOUD_CHUNKS_PER_DAY);
    expect(await t.run(async (ctx) => (await ctx.db.query("rate_limits").collect()).length)).toBe(1);
  });

  test("a chunk that is not there and a deployment with no key cost nothing", async () => {
    const { t, ids, as } = await setup({ mode: "on" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 40 })).toMatchObject({ ok: false, reason: "empty" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: -1 })).toMatchObject({ ok: false, reason: "empty" });
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0.5 })).toMatchObject({ ok: false, reason: "empty" });
    delete process.env.OPENAI_API_KEY;
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: false, reason: "unconfigured" });
    expect(await counts(t, ids.ann)).toBe(0);
    expect(posted).toHaveLength(0);
  });

  test("past the allowance the vendor is not called and the line says why", async () => {
    const { t, ids, as } = await setup({ mode: "on" });
    await useUpAllowance(t, ids.ann);
    const res = await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 });
    expect(res).toMatchObject({ ok: false, reason: "limited", error: "Read aloud limit reached for today" });
    expect(posted).toHaveLength(0);
  });

  test("one person's allowance is not another's", async () => {
    const { t, ids, as } = await setup({ mode: "on" });
    await useUpAllowance(t, ids.bob);
    expect(await as(ids.ann).action(api.dictation.speakMessage, { message_id: ids.reply, chunk: 0 })).toMatchObject({ ok: true });
  });
});
