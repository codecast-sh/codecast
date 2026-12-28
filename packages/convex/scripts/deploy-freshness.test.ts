import { afterAll, describe, expect, test } from "bun:test";
import { deploy, removeDeployTrees } from "./deployRun.testkit";

afterAll(removeDeployTrees);

describe("deploy.sh under a Land whose CI passed the tree (ct-116801)", () => {
  test("a clean tree at the commit the landing CI passed is pushed without a second typecheck", () => {
    expect(deploy("exit 1", { passed: "head" })).toMatchObject({ code: 0, pushed: true, checked: false });
  });

  test("another commit's pass, or uncommitted backend files on top of it, still typechecks, and a red one refuses", () => {
    expect(deploy("exit 1", { passed: "other" })).toMatchObject({ code: 1, pushed: false, checked: true });
    expect(deploy("exit 1", { passed: "head", dirty: true })).toMatchObject({ code: 1, pushed: false, checked: true });
  });
});

describe("deploy.sh and a main that moves", () => {
  test("pushes when main stood still while it typechecked", () => {
    expect(deploy("true")).toMatchObject({ code: 0, pushed: true });
  });

  test("refuses when main moved while it typechecked, naming what it would have deleted", () => {
    const r = deploy("git commit -q --allow-empty -m 'landed meanwhile' && git push -q origin main");
    expect(r).toMatchObject({ code: 1, pushed: false });
    expect(r.stderr).toContain("BEHIND origin/main");
    expect(r.stderr).toContain("landed meanwhile");
  });
});

test("deploy.sh goes on when who is signed in to cast cannot be read: run.sh's refusal is not its own", () => {
  const started = Date.now();
  expect(deploy("true", { signInHangs: true })).toMatchObject({ code: 0, pushed: true });
  expect(Date.now() - started).toBeLessThan(15_000);
});
