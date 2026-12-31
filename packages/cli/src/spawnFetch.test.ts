import { expect, test } from "bun:test";
import { spawnFetch } from "./spawnFetch";

/** A backend that knows only `known` of the fields it learned later, refusing a spawn as a closed validator does. */
async function spawnOn(known: string[], fields: Record<string, unknown>) {
  const sent: Array<Record<string, unknown>> = [];
  const resp = await spawnFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const unknown = Object.keys(body).find((k) => k !== "prompt" && !known.includes(k));
    return unknown ? new Response(JSON.stringify({ error: `Object contains extra field \`${unknown}\`` }), { status: 500 }) : new Response("{}");
  }, "https://backend.test/cli/spawn", { method: "POST", headers: {}, body: JSON.stringify({ prompt: "go", ...fields }) });
  return { ok: resp.ok, last: sent.at(-1), tries: sent.length };
}

test("a backend that knows every field gets them all in one request", async () => {
  expect(await spawnOn(["unattended", "card_reader"], { unattended: true, card_reader: true })).toEqual({ ok: true, last: { prompt: "go", unattended: true, card_reader: true }, tries: 1 });
});

test("an older backend gets the spawn without the fields it refuses", async () => {
  expect(await spawnOn(["unattended"], { unattended: true, card_reader: true })).toEqual({ ok: true, last: { prompt: "go", unattended: true }, tries: 2 });
  expect(await spawnOn([], { unattended: true, card_reader: true })).toEqual({ ok: true, last: { prompt: "go" }, tries: 3 });
});

test("a promise is never dropped: the refusal comes back", async () => {
  expect(await spawnOn(["card_reader"], { one_brief: true, card_reader: true })).toMatchObject({ ok: false, tries: 1 });
});
