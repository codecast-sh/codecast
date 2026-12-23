// A task comment by a person who has shown no name is stored under the neutral word (never a part of their address). Their
// teammate reads who wrote it from the account, as every other surface names a person; somebody outside the team never reads an address.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { UNNAMED_AUTHOR, taskCommentsWithSessionInfo } from "./lib/commentSessionInfo";

const EMAIL = "mia.cole@acme.dev";
const world = (author: Record<string, unknown>, readerTeam = "t1") => makeFakeDb(structuredClone({
  users: [{ _id: "u_a", email: EMAIL, ...author }, { _id: "u_r", name: "Rae", email: "rae@acme.dev" }],
  team_memberships: [{ _id: "m1", team_id: "t1", user_id: "u_a" }, { _id: "m2", team_id: readerTeam, user_id: "u_r" }],
  task_comments: [
    { _id: "c1", task_id: "task1", author: UNNAMED_AUTHOR, author_user_id: "u_a", text: "x", created_at: 1 },
    { _id: "c2", task_id: "task1", author: "Mia Cole", author_user_id: "u_a", text: "y", created_at: 2 },
    { _id: "c3", task_id: "task1", author: UNNAMED_AUTHOR, text: "no id", created_at: 3 },
    { _id: "c4", task_id: "task1", author: UNNAMED_AUTHOR, author_user_id: "u_a", conversation_id: "conv1", text: "from a session", created_at: 4 },
  ],
  conversations: [{ _id: "conv1", user_id: "u_a", session_id: "s1", title: "A session" }],
}));
const authors = async (db: any) => (await taskCommentsWithSessionInfo({ db }, "task1" as any, "u_r" as any)).map((c: any) => c.author);

describe("a task comment's author, read by a teammate", () => {
  test("is named from the account when stored under the neutral word, also when it was posted from a session", async () => {
    expect(await authors(world({}))).toEqual([EMAIL, "Mia Cole", UNNAMED_AUTHOR, EMAIL]);
    expect(await authors(world({ github_username: "miacole" }))).toEqual(["miacole", "Mia Cole", UNNAMED_AUTHOR, "miacole"]);
  });
  test("is the neutral word for a person who hides their address, and for somebody outside the team", async () => {
    expect(await authors(world({ hide_email: true }))).toEqual(["Teammate", "Mia Cole", UNNAMED_AUTHOR, "Teammate"]);
    expect(await authors(world({ hide_email: true, name: "Mia Cole" }))).toEqual(["Mia Cole", "Mia Cole", UNNAMED_AUTHOR, "Mia Cole"]);
    expect(await authors(world({}, "t2"))).toEqual(["Teammate", "Mia Cole", UNNAMED_AUTHOR, "Teammate"]);
  });
});
