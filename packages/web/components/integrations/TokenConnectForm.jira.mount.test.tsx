// Mounts the connect form for Jira: Connect waits for the account email, the API token and the site
// address, the token page link is Atlassian's own, and what goes out is the email as config and the
// address as the endpoint, with no header rows unless the person adds one.
// Run: bun test packages/web/components/integrations/TokenConnectForm.jira.mount.test.tsx
import { test } from "bun:test";
import assert from "node:assert/strict";
import { APP_DESCRIPTORS } from "@codecast/shared/contracts";
import { closeDomWindow } from "../../test-helpers/domGlobals";

test("token connect form for jira", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "MutationObserver", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { TokenConnectForm } = await import("./TokenConnectForm");

  const submits: { token: string; config: Record<string, string>; endpoint: any }[] = [];
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      React.createElement(TokenConnectForm, {
        descriptor: APP_DESCRIPTORS.jira,
        busy: false,
        onSubmit: async (token: string, config: Record<string, string>, endpoint: any) => {
          submits.push({ token, config, endpoint });
          return true;
        },
        onCancel: () => {},
      }),
    ),
  );

  const email = () => document.querySelector<HTMLInputElement>("input[name='cc-jira-setting-email']")!;
  const base = () => document.querySelector<HTMLInputElement>("input[data-base-url-field]")!;
  const key = () => document.querySelector<HTMLInputElement>("input[data-token-field]")!;
  const connect = () => document.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const typeInto = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor((dom.window as any).HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new (dom.window as any).Event("input", { bubbles: true }));
    });

  assert.equal(base().placeholder, "https://your-site.atlassian.net");
  assert.equal(email().placeholder, "you@company.com");
  assert.equal(connect().disabled, true);
  // The API token is made at Atlassian, whatever address was typed.
  assert.equal(document.querySelector<HTMLAnchorElement>("[data-token-help] a")!.href, "https://id.atlassian.com/manage-profile/security/api-tokens");

  // Each of the three is required.
  await typeInto(key(), " api-token ");
  await typeInto(base(), "https://acme.atlassian.net");
  assert.equal(connect().disabled, true, "the email is missing");
  await typeInto(email(), "ana@acme.dev");
  assert.equal(connect().disabled, false);
  await typeInto(base(), "");
  assert.equal(connect().disabled, true, "the address is missing");
  await typeInto(base(), " https://acme.atlassian.net ");

  await act(async () => {
    document.querySelector("form")!.dispatchEvent(new (dom.window as any).Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(submits, [{ token: "api-token", config: { email: "ana@acme.dev" }, endpoint: { base_url: "https://acme.atlassian.net", headers: {} } }]);

  await act(async () => root.unmount());
  closeDomWindow(dom);
});
