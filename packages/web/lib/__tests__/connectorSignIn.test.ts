import { describe, expect, test } from "bun:test";
import { CONNECTOR_SIGN_IN_URL, keepForSignIn, takeAfterSignIn } from "../connectorSignIn";
import { shouldAttemptHandoff, shouldAttemptPreBootHandoff } from "../desktopHandoff";

function memoryStore() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
}
const RETURN = { search: "?github=pending", hash: "#installation=github-app%3Ai1&confirm=tok&provider=github" };

describe("a connector return in a browser nobody is signed in to", () => {
  test("is kept across the sign-in and read once", () => {
    const store = memoryStore();
    expect(keepForSignIn(RETURN, store)).toBe(true);
    expect(takeAfterSignIn(store)).toEqual(RETURN);
    expect(takeAfterSignIn(store)).toBeNull();
    expect(store.kept.size).toBe(0);
  });

  test("a page opened without one sends nobody to sign in", () => {
    const store = memoryStore();
    expect(keepForSignIn({ search: "?github=error&reason=denied", hash: "" }, store)).toBe(false);
    expect(keepForSignIn({ search: "", hash: "" }, store)).toBe(false);
    expect(store.kept.size).toBe(0);
  });

  test("sign-in comes back to the integrations page", () => {
    expect(new URL(CONNECTOR_SIGN_IN_URL, "https://codecast.sh").searchParams.get("return_to")).toBe("/settings/integrations");
  });
});

test("a connector return stays in the browser that holds its token", () => {
  const page = {
    isDesktop: false, initialized: true, hasUsedDesktop: true, preferBrowser: false, isTopWindow: true, foreground: true,
    host: "codecast.sh", freshNavigation: true, path: "/settings/integrations/github-app", search: RETURN.search, skippedUrl: null, agentDriven: false,
  };
  expect(shouldAttemptHandoff(page)).toBe(false);
  expect(shouldAttemptPreBootHandoff({ ...page, mirror: "1", isDesktopShell: false })).toBe(false);
  expect(shouldAttemptHandoff({ ...page, search: "" })).toBe(true);
});
