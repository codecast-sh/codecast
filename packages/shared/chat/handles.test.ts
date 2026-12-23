import { describe, expect, it } from "bun:test";
import {
  MAX_MENTIONS,
  matchHandle,
  botHandle,
  emailLocalHandle,
  extractMentionHandles,
  memberHandle,
  mentionsHere,
} from "./handles";

// This module is imported by the SERVER's mention resolver and by both clients'
// completion strips. These tests are the contract that a handle offered is a
// handle honoured.

describe("extractMentionHandles", () => {
  it("finds handles at boundaries and lowercases them", () => {
    expect(extractMentionHandles("hey @Maya and (@devin): look")).toEqual(["maya", "devin"]);
  });

  it("ignores emails, paths and mid-word at-signs", () => {
    expect(extractMentionHandles("mail me at a@b.com or /path/@thing")).toEqual([]);
  });

  it("drops scope words and duplicates", () => {
    expect(extractMentionHandles("@here @maya @maya @channel @everyone")).toEqual(["maya"]);
  });

  it("caps at MAX_MENTIONS", () => {
    const text = Array.from({ length: MAX_MENTIONS + 5 }, (_, i) => `@user${i}`).join(" ");
    expect(extractMentionHandles(text).length).toBe(MAX_MENTIONS);
  });
});

describe("mentionsHere", () => {
  it("matches the scope word at a boundary only", () => {
    expect(mentionsHere("ping @here now")).toBe(true);
    expect(mentionsHere("adhere to plans")).toBe(false);
    expect(mentionsHere("path/@here")).toBe(false);
  });
});

describe("the member vocabulary", () => {
  it("bots answer to their display-name slug", () => {
    expect(botHandle("The Anchor!")).toBe("theanchor");
    expect(botHandle("  ")).toBe(null);
    expect(memberHandle({ is_bot: true, name: "Anchor" })).toBe("anchor");
  });

  it("humans answer to github first, then the email local part", () => {
    expect(memberHandle({ github_username: "Ashot", email: "x@y.z" })).toBe("ashot");
    expect(memberHandle({ email: "dev.in@y.z" })).toBe(null); // dot fails the strict local rule
    expect(memberHandle({ email: "devin@y.z" })).toBe("devin");
  });

  it("a person who hides their address never answers to the part before the @", () => {
    expect(memberHandle({ email: "devin@y.z", hide_email: true })).toBe(null); // no id to build one from
    expect(memberHandle({ github_username: "Dev", email: "devin@y.z", hide_email: true, _id: "users_k7x2pq" })).toBe("dev");
    const roster = [{ _id: "users_aaa111", email: "devin@y.z", hide_email: true }, { _id: "users_bbb222", email: "sam@y.z" }];
    expect(matchHandle(roster, "@devin")).toBe(null);
    expect(matchHandle(roster, "@sam")?._id).toBe("users_bbb222");
  });

  it("a person who hides and has no GitHub login answers to their name and the end of their id", () => {
    const mia = { _id: "j57abcdk7x2pq", name: "Mia Cole", email: "mia.cole@y.z", hide_email: true };
    expect(memberHandle(mia)).toBe("mia-cole-k7x2pq");
    expect(memberHandle({ ...mia, name: "mia.cole@y.z" })).toBe("person-k7x2pq");
    expect(memberHandle({ ...mia, name: undefined })).toBe("person-k7x2pq");
    expect(memberHandle({ ...mia, name: "x".repeat(80) })!.length).toBeLessThanOrEqual(39);
    const roster = [mia, { _id: "j57abcdzzzzzz", name: "Mia Cole", email: "other@y.z" }];
    expect(matchHandle(roster, "@mia-cole-k7x2pq")).toBe(mia);
    expect(matchHandle(roster, "mia-k7x2pq")).toBe(mia); // the name is decoration, the end of the id decides
    expect(matchHandle(roster, "@mia.cole")).toBe(null);
    expect(matchHandle(roster, "@mia-cole-zzzzzz")).toBe(null); // that one does not hide
  });

  it("the whole hidden handle cannot be taken over by an address or a login that spells it", () => {
    const mia = { _id: "j57abcdk7x2pq", name: "Mia Cole", email: "mia.cole@y.z", hide_email: true };
    const evil = { _id: "j57abcdevil01", name: "Max", email: "mia-cole-k7x2pq@evil.dev" };
    const login = { _id: "j57abcdevil02", name: "Max", github_username: "mia-cole-k7x2pq" };
    expect(matchHandle([mia, evil], "mia-cole-k7x2pq")).toBe(mia);
    expect(matchHandle([evil, mia], "@mia-cole-k7x2pq")).toBe(mia);
    expect(matchHandle([mia, login], "mia-cole-k7x2pq")).toBe(mia);
    expect(matchHandle([mia, { ...mia, _id: "j57zzzzk7x2pq" }], "mia-cole-k7x2pq")).toBe(null); // two with the same tail: nobody
    // after a rename only the tail finds her, and that yields to anyone else who answers to the handle
    expect(matchHandle([{ ...mia, name: "M" }, evil], "mia-cole-k7x2pq")).toBe(evil);
  });

  it("the end of an id alone ranks after a GitHub login and an email local part, before a bot, and only on exactly one match", () => {
    const hider = { _id: "users_k7x2pq", name: "Mia", hide_email: true };
    const login = { _id: "users_other1", github_username: "mia-k7x2pq" };
    const bot = { _id: "users_bot001", name: "mia-k7x2pq", is_bot: true };
    expect(matchHandle([hider, login], "mia-k7x2pq")).toBe(hider); // the whole handle is hers
    const old = { ...login, _id: "users_other2", github_username: "ann-k7x2pq" };
    expect(matchHandle([hider, old], "ann-k7x2pq")).toBe(old); // a login still beats the end of the id alone
    expect(matchHandle([hider, bot], "mia-k7x2pq")).toBe(hider);
    expect(matchHandle([hider, { ...hider, _id: "other_k7x2pq", name: "Ann" }], "mia-k7x2pq")).toBe(null);
    expect(matchHandle([{ ...hider, github_username: "mia" }], "mia-k7x2pq")).toBe(null); // a login is their handle
    expect(memberHandle(hider)).toBe("mia-k7x2pq");
    expect(memberHandle({ ...hider, hide_email: false, email: "mia@y.z" })).toBe("mia"); // a person who shows theirs is unchanged
  });

  it("humans never answer to their display name", () => {
    // A member can rename themselves; matching names would let them intercept
    // a teammate's mentions.
    expect(memberHandle({ name: "Maya Lindqvist" })).toBe(null);
  });

  it("emailLocalHandle refuses locals that are not safe handles", () => {
    expect(emailLocalHandle("a+tag@y.z")).toBe(null);
    expect(emailLocalHandle(undefined)).toBe(null);
  });
});
