import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "KeyboardEvent", "CustomEvent", "DocumentFragment", "NodeFilter", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
Object.defineProperty(globalThis, "getComputedStyle", { value: (dom.window as any).getComputedStyle.bind(dom.window), configurable: true, writable: true });
(globalThis as any).requestAnimationFrame = (f: any) => setTimeout(f, 0);
(globalThis as any).cancelAnimationFrame = clearTimeout;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let minted: any[] = [];
const getUrl = async (args: any) => { minted.push(args); return { ok: false, error: "not_configured" }; };
const convex = await import("convex/react");
mock.module("convex/react", () => ({ ...convex, useAction: () => getUrl }));
mock.module("next/navigation", () => ({ useRouter: () => ({ replace() {}, push() {} }), useSearchParams: () => new URLSearchParams() }));
const { GithubConnectControl, GithubReviewAccessLink } = await import("./GithubAccess");
const { describeReturnReason, CONNECTOR_FAILED } = await import("@codecast/shared/contracts/connectorReasons");

let root: Root;
const render = (el: React.ReactElement) => act(async () => root.render(el));
const click = (el: Element) => act(async () => { el.dispatchEvent(new (dom.window as any).MouseEvent("click", { bubbles: true })); });
beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  minted = [];
});
afterEach(async () => { await act(async () => root.unmount()); });

const basic = { github_id: "1", github_username: "ada", github_scopes: ["read:user", "user:email"] };
const wide = { github_id: "1", github_username: "ada", github_scopes: ["read:user", "user:email", "repo", "read:org"] };

describe("GithubConnectControl", () => {
  test("a basic-only user is offered org access, and the press opens the review before anything is minted", async () => {
    await render(<GithubConnectControl user={basic} need="read:org" returnTo="/settings/team" label="Allow org access" />);
    const button = document.querySelector("[data-github-connect='read:org']")!;
    expect(button.textContent).toBe("Allow org access");
    await click(button);
    expect(minted).toEqual([]);
    expect(document.querySelector("[data-switch-review='Organization access']")).not.toBeNull();
  });

  test("confirming asks the server for the URL, returning to the page that offered it", async () => {
    await render(<GithubConnectControl user={basic} need="repo" returnTo="/settings/accounts" label="Allow repo access" />);
    await click(document.querySelector("[data-github-connect='repo']")!);
    const confirm = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue to GitHub"))!;
    await click(confirm);
    expect(minted).toEqual([{ return_to: "/settings/accounts" }]);
  });

  test("a user holding the wide token (stored before scopes) is offered nothing", async () => {
    await render(<GithubConnectControl user={wide} need="read:org" returnTo="/settings/team" label="Allow org access" />);
    expect(document.querySelector("[data-github-connect]")).toBeNull();
  });

  test("an account with no GitHub linked is pointed at Settings > Accounts, never at a dead button", async () => {
    await render(<GithubConnectControl user={{ github_id: null, github_scopes: [] }} need="read:org" returnTo="/settings/team" label="Allow org access" />);
    expect(document.querySelector("[data-github-connect]")).toBeNull();
    const link = document.querySelector("a[data-github-link]")!;
    expect(link.textContent).toBe("Connect GitHub");
    expect(link.getAttribute("href")).toBe("/settings/accounts");
  });

  test("a user holding the grant gets no link either", async () => {
    await render(<GithubConnectControl user={wide} need="repo" returnTo="/settings/accounts" label="Allow repo access" />);
    expect(document.querySelector("a[data-github-link]")).toBeNull();
  });
});

describe("GithubReviewAccessLink", () => {
  test("opens GitHub's authorized apps page in a new tab, detached from this one", async () => {
    await render(<GithubReviewAccessLink />);
    const link = document.querySelector("a[data-github-review-access]")!;
    expect(link.textContent).toBe("Review access on GitHub");
    expect(link.getAttribute("href")).toBe("https://github.com/settings/applications");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

describe("the callback's reason codes", () => {
  test("a URL never puts its own words on screen", () => {
    expect(describeReturnReason("wrong_account")).toContain("different account");
    expect(describeReturnReason("not_linked")).toBe("Link GitHub to this account first.");
    expect(describeReturnReason("denied")).toBe("You declined the authorization.");
    expect(describeReturnReason("github_exchange_failed")).toBe("GitHub didn't finish the connection. Try again.");
    for (const reason of ["<b>hi</b>", "toString", null]) expect(describeReturnReason(reason)).toBe(CONNECTOR_FAILED);
  });
});
