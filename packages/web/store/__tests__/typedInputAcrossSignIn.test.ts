import { expect, it } from "bun:test";

// What a person typed when the server ended their sign-in comes back when they
// sign in again, and to nobody else (store/keptInput.ts). Each scenario is a
// process of its own; fixtures/typedInputAcrossSignIn.ts says what it asserts.
for (const scenario of ["same-person", "another-account", "asked-to-sign-out"]) {
  it(`typed input across a sign-in: ${scenario}`, () => {
    const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/fixtures/typedInputAcrossSignIn.ts`], {
      stdout: "pipe", stderr: "pipe", timeout: 20000, env: { ...process.env, SCENARIO: scenario },
    });
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toContain(`${scenario} verified`);
  }, 25000);
}

it("typed input across a sign-in: two windows", () => {
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/fixtures/typedInputTwoWindows.ts`], { stdout: "pipe", stderr: "pipe", timeout: 20000 });
  expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toContain("two windows verified");
}, 25000);
