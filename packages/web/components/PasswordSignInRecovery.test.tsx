import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { ConvexError } from "convex/values";
import { ACCOUNT_CREATED, EMAIL_VERIFIED, PASSWORD_CHANGED, SIGN_IN_UNAVAILABLE, needsPasswordSignIn, signInUnavailable } from "@codecast/shared/contracts/signIn";
import { PasswordSignInRecovery } from "./PasswordSignInRecovery";

test("a completed account change offers password sign-in without another code", () => {
  const email = "ana+one@example.test";
  const returnTo = "/inbox?x=1&y=2";
  for (const message of [PASSWORD_CHANGED, EMAIL_VERIFIED, ACCOUNT_CREATED]) {
    expect(needsPasswordSignIn(signInUnavailable(new ConvexError(message)))).toBe(true);
    const view = JSDOM.fragment(renderToStaticMarkup(
      <PasswordSignInRecovery message={message} email={email} returnTo={returnTo} />,
    ));
    expect(view.querySelector('[role="status"]')?.textContent).toBe(message);
    expect(view.querySelector("form")).toBeNull();
    const url = new URL(view.querySelector("a")!.getAttribute("href")!, "https://example.test");
    expect(url.pathname).toBe("/login");
    expect(url.searchParams.get("login_hint")).toBe(email);
    expect(url.searchParams.get("return_to")).toBe(returnTo);
  }
  expect(needsPasswordSignIn(signInUnavailable(new ConvexError(SIGN_IN_UNAVAILABLE)))).toBe(false);
  expect(signInUnavailable(new ConvexError("Invalid code"))).toBeNull();
});
