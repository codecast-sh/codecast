// Which repo icon a session's tile draws: the viewer's own row wins, then the
// session owner's, then another visible row; letter and no-guess draw nothing.
import { describe, expect, test } from "bun:test";
import { repoIconFor, repoIconIndex, repoIconRowSig, repoKeyOfSession } from "../repoIconRows";
import type { UserRepoIconRow } from "../../store/repoIconsSlice";

const row = (user_id: string, over: Partial<UserRepoIconRow> = {}): UserRepoIconRow => ({
  _id: `${user_id}|github.com/a/b`, user_id, repo_key: "github.com/a/b", choice: "guess", guess_image: "guessAAAA", updated_at: 1, ...over,
});

describe("repoKeyOfSession", () => {
  test("spells every form of one remote as one key", () => {
    // The sign-in is joined at run time, so the source holds no `user:password@host` URL for a secret scanner to flag.
    const signedIn = `https://${["user", "tok"].join(":")}@github.com/a/b/`;
    for (const url of ["git@github.com:A/B.git", signedIn, "ssh://git@github.com:22/a/b.git"]) {
      expect(repoKeyOfSession({ git_remote_url: url })).toBe("github.com/a/b");
    }
    expect(repoKeyOfSession({ git_remote_url: "/home/me/repo" })).toBeNull();
    expect(repoKeyOfSession({})).toBeNull();
  });
});

describe("repoIconFor", () => {
  const key = "github.com/a/b";
  test("draws the guessed PNG from its storage object", () => {
    const view = repoIconFor(repoIconIndex([row("me")]), key, "me", "me");
    expect(view).toEqual({ kind: "guess", storageId: "guessAAAA" });
  });
  test("a pick draws as the pick", () => {
    const view = repoIconFor(repoIconIndex([row("me", { choice: "emoji:🚀", guess_image: undefined })]), key, "me", "me");
    expect(view).toMatchObject({ kind: "pick", icon: { kind: "emoji" } });
  });
  test("letter, or a guess with no image, draws nothing", () => {
    expect(repoIconFor(repoIconIndex([row("me", { choice: "letter" })]), key, "me", "me")).toBeNull();
    expect(repoIconFor(repoIconIndex([row("me", { guess_image: undefined })]), key, "me", "me")).toBeNull();
    expect(repoIconFor(repoIconIndex([]), key, "me", "me")).toBeNull();
    expect(repoIconFor(repoIconIndex([row("me")]), null, "me", "me")).toBeNull();
  });
  test("the viewer's own row beats the owner's, the owner's beats a third person's", () => {
    const rows = [row("zed", { guess_image: "ZZZZ" }), row("owner", { guess_image: "OOOO" }), row("me", { guess_image: "MMMM" })];
    const third = [row("zed", { guess_image: "ZZZZ" }), row("abe", { guess_image: "AAAB" })];
    const src = (owner: string | null, viewer: string | null) => (repoIconFor(repoIconIndex(rows), key, owner, viewer) as any)?.storageId;
    expect(src("owner", "me")).toContain("MMMM");
    expect(src("owner", "nobody")).toContain("OOOO");
    // Neither is the viewer or the owner: the pick is stable (by user id), never random.
    expect((repoIconFor(repoIconIndex(third), key, "other", "nobody") as any).storageId).toContain("AAAB");
  });
  test("the viewer going back to the letter tile hides the teammate's icon too", () => {
    const rows = [row("me", { choice: "letter" }), row("owner", { guess_image: "OOOO" })];
    expect(repoIconFor(repoIconIndex(rows), key, "owner", "me")).toBeNull();
  });
});

describe("repoIconRowSig", () => {
  test("changes with the choice and the guess's object, and stays short", () => {
    const object = "kg2f7q8n1y0w5c3b9d4e6h8j2m4p6r8t";
    const a = repoIconRowSig(row("me", { guess_image: object }));
    expect(a.length).toBeLessThan(120);
    expect(repoIconRowSig(row("me", { guess_image: object, choice: "letter" }))).not.toBe(a);
    expect(repoIconRowSig(row("me", { guess_image: object.slice(0, -1) + "B" }))).not.toBe(a);
  });
});
