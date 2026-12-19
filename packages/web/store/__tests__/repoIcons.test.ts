// Changing a repo's icon is local-first: the viewer's row takes the choice in
// the same tick (or a stub keyed by client_key when there is no row yet), the
// write rides the named setRepoIcon dispatch, and the server row carrying the
// same client_key supersedes the stub.
import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

const KEY = "github.com/a/b";

describe("setRepoIcon", () => {
  let dispatches: Array<{ action: string; args: any }>;
  beforeEach(() => {
    dispatches = [];
    useInboxStore.setState({ currentUser: { _id: "me" }, userRepoIcons: {}, pending: {} } as any);
    useInboxStore.getState()._setDispatch(async (action, args) => { dispatches.push({ action, args }); return null; });
  });

  it("paints a stub for the viewer at once and dispatches setRepoIcon", () => {
    useInboxStore.getState().setRepoIcon(KEY, "emoji:🚀");
    const rows = Object.values(useInboxStore.getState().userRepoIcons);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: "me", repo_key: KEY, choice: "emoji:🚀", client_key: `me|${KEY}` });
    expect(dispatches.find((d) => d.action === "setRepoIcon")?.args).toEqual([KEY, "emoji:🚀"]);
  });

  it("patches the viewer's own row, never a teammate's", () => {
    useInboxStore.setState({
      userRepoIcons: {
        mine: { _id: "mine", user_id: "me", repo_key: KEY, choice: "guess", has_guess: true, guess_image: "guessobjectA", updated_at: 1 },
        theirs: { _id: "theirs", user_id: "you", repo_key: KEY, choice: "guess", guess_image: "guessobjectB", updated_at: 1 },
      },
    } as any);
    useInboxStore.getState().setRepoIcon(KEY, "letter");
    const s = useInboxStore.getState().userRepoIcons;
    expect(s.mine.choice).toBe("letter");
    expect(s.theirs.choice).toBe("guess");
    expect(Object.keys(s)).toHaveLength(2);
  });

  it("ignores a repo key or a choice the server would refuse", () => {
    useInboxStore.getState().setRepoIcon("/home/me/repo", "letter");
    useInboxStore.getState().setRepoIcon(KEY, "not an icon");
    // Nothing is painted; the server refuses the same input, so a dispatch that still rides changes nothing.
    expect(Object.keys(useInboxStore.getState().userRepoIcons)).toHaveLength(0);
  });

  it("the server's row with the same client_key supersedes the stub", () => {
    useInboxStore.getState().setRepoIcon(KEY, "letter");
    useInboxStore.getState().syncTable("userRepoIcons" as any, [
      { _id: "srv1", client_key: `me|${KEY}`, user_id: "me", repo_key: KEY, choice: "letter", has_guess: true, updated_at: 5 },
    ] as any);
    const rows = Object.values(useInboxStore.getState().userRepoIcons);
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe("srv1");
    expect(rows[0].choice).toBe("letter");
  });
});
