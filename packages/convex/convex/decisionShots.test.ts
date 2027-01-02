// A design card's pictures (lib/decisionShots): stored on ask, kept and replaced on edit, and open to the
// people who may read the card.
import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CLOSED_PICTURE_ROUTE, CLOSED_PICTURE_UPLOAD_PATH, closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import type { Id } from "./_generated/dataModel";
import { type World, world } from "./cardPages.testkit";
import { pagelessCardRefusal } from "./lib/cardReaders";

setDefaultTimeout(120_000);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let w: World;
let conv: Id<"conversations">;
beforeEach(async () => { w = await world(); conv = await w.session("private"); });

/** A closed picture of the card's owner, filed under the asking session. */
const picture = async (alt = "The page"): Promise<{ src: string; alt: string }> => {
  const res = await w.t.fetch(CLOSED_PICTURE_UPLOAD_PATH, { method: "POST", headers: { Authorization: `Bearer ${w.api_token}`, "Content-Type": "image/png", "X-Codecast-Session": String(conv) }, body: PNG });
  return { src: (await res.json()).url, alt };
};
const opens = async (who: Id<"users">, src: string) =>
  (await w.t.withIdentity({ subject: `${who}|session` }).fetch(CLOSED_PICTURE_ROUTE + closedPictureToken(src))).status === 200;
const row = (id: string) => w.t.run((ctx: any) => ctx.db.get(id));
/** Puts the card in front of one more person. */
const asks = (id: string, who: Id<"users">) => w.t.run((ctx: any) => ctx.db.patch(id, { asked_user_ids: [w.owner, who] }));
const post = (body: Record<string, unknown>) => w.post("/cli/decide", { session_id: String(conv), question: "Which page?", ...body });

describe("asking", () => {
  test("stores the pictures, and from a private session opens them for whoever the card asks, never for the rest of the team", async () => {
    const [a, b, now] = [await picture(), await picture(), await picture("Today")];
    expect(await opens(w.mate, a.src)).toBe(false);
    const { body } = await post({ options: [{ label: "A", shots: [{ ...a, width: 390, height: 844 }] }, { label: "B", shots: [b] }, { label: "None" }], today_shots: [now] });
    expect(body.error).toBeUndefined();
    let card = await row(body.id);
    expect(card.options.map((o: any) => o.shots?.length)).toEqual([1, 1, undefined]);
    expect(card.today_shots).toEqual([now]);
    const who = async (src: string) => [await opens(w.owner, src), await opens(w.mate, src), await opens(w.outsider, src)];
    for (const { src } of [a, b, now]) expect(await who(src)).toEqual([true, false, false]);
    await asks(body.id, w.mate);
    for (const { src } of [a, b, now]) expect(await who(src)).toEqual([true, true, false]);
  });

  test("goes straight to its person: no readers, and no page asked for", async () => {
    const shots = [await picture()];
    const { body } = await post({ options: [{ label: "Build", shots }, { label: "Drop" }], check: true });
    expect((await row(body.id)).status).toBe("pending");
    expect(pagelessCardRefusal({ options: [{ shots }] }, true)).toBeNull();
    expect(pagelessCardRefusal({ options: [{}] }, true)).toContain("--design");
  });

  test("refuses an open link, a picture that is not there and another account's", async () => {
    const mine = await picture();
    await w.t.run(async (ctx: any) => {
      const p = await ctx.db.query("closed_pictures").first();
      await ctx.db.patch(p._id, { user_id: w.outsider });
    });
    for (const src of ["https://img.example/a.png", `https://codecast.sh/i/${"0".repeat(32)}`, mine.src]) {
      const { body } = await post({ options: [{ label: "A", shots: [{ src, alt: "A" }] }] });
      expect(body.error).toBeTruthy();
    }
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("session_decisions").collect()).length)).toBe(0);
  });
});

describe("editing", () => {
  const edit = async (id: string, changes: Record<string, unknown>) => {
    const { body } = await w.post("/cli/decide", { action: "edit", decision_id: id, ...changes });
    expect(body.error).toBeUndefined();
    return row(id);
  };
  test("an option given again in the same words keeps its design; new pictures replace the old, which close again", async () => {
    const [a, b, now] = [await picture(), await picture(), await picture("Today")];
    const { body } = await post({ options: [{ label: "A", shots: [a] }, { label: "B" }], today_shots: [now] });
    await asks(body.id, w.mate);
    let card = await edit(body.id, { options: [{ label: "A", description: "the calm one" }, { label: "B" }] });
    expect(card.options[0]).toMatchObject({ description: "the calm one", shots: [a] });
    expect(card.today_shots).toEqual([now]);
    card = await edit(body.id, { options: [{ label: "A", shots: [b] }, { label: "B" }], today_shots: [] });
    expect(card.options[0].shots).toEqual([b]);
    expect(card.today_shots).toBeUndefined();
    expect([await opens(w.mate, a.src), await opens(w.mate, b.src), await opens(w.mate, now.src)]).toEqual([false, true, false]);
  });
});
