// What the store may keep of an answer: never across an account change, never a key that opens something.
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearProtectedInboxMemory, useInboxStore } from "../../store/inboxStore";
import { flushAnswers, heldAnswer, keepAnswer } from "../queryAnswers";

const stored = () => (useInboxStore.getState() as any).queryAnswers ?? {};
beforeEach(() => clearProtectedInboxMemory());

test("an answer waiting for its store write goes with the account it was read by", () => {
  keepAnswer("personal|a:b:{}", { title: "Account A" });
  // What the phone and the web both run at a sign-out or an account switch.
  clearProtectedInboxMemory();
  expect(heldAnswer("personal|a:b:{}")).toBeUndefined();
  flushAnswers();
  expect(stored()).toEqual({});
  keepAnswer("personal|a:b:{}", { title: "Account B" });
  flushAnswers();
  expect(stored()["personal|a:b:{}"].value).toEqual({ title: "Account B" });
});

describe("a key that opens something is never written", () => {
  test.each([
    ["an installed page's gate", "personal|a:info:{}", { title: "App", gate: { k: "secret-key" } }],
    ["a team's invite code", "personal|a:team:{}", { name: "Team", invite_code: "abc" }],
    ["a share link in the question", 'personal|a:shared:{"share_token":"abc"}', { title: "Shared" }],
  ])("%s", (_name, key, value) => {
    keepAnswer(key, value);
    flushAnswers();
    expect(stored()).toEqual({});
  });

  test("an answer that gained one drops the copy held before", () => {
    keepAnswer("k1", { name: "Team" });
    flushAnswers();
    keepAnswer("k1", { name: "Team", invite_code: "abc" });
    flushAnswers();
    expect(stored()).toEqual({});
  });

  test("words about a token are kept", () => {
    const value = { text: 'set "token":"x" in the file', token: null };
    keepAnswer("k2", value);
    flushAnswers();
    expect(stored().k2.value).toEqual(value);
  });

  test("the queries that answer with one, or with a permission, are read live", () => {
    const web = join(import.meta.dir, "../..");
    for (const [file, query] of [
      ["app/settings/installed-apps/page.tsx", "appInfo"],
      ["components/installedApps/InstallAsApp.tsx", "appInfo"],
      ["components/team/InvitePanel.tsx", "getTeam"],
      ["components/CollabComposer.tsx", "mySendAccess"],
    ]) {
      const src = readFileSync(join(web, file), "utf8");
      expect(src).toMatch(new RegExp(`useQueryNoThrow\\(\\s*api\\.[\\w.]*${query}\\b`));
      expect(src).not.toMatch(new RegExp(`useStoredQuery\\(\\s*api\\.[\\w.]*${query}\\b`));
    }
  });
});
