// Mounts the connect form for an app that lives at the person's own address
// (Kaneo): Connect waits for the base URL and the key, the header values are
// masked and never prefilled from a stored connection (the form says "set" or
// "not set" and nothing more), blank header rows are dropped, the key page
// link appears once there is an address to point it at, and a stored
// connection clears the header values from the page.
// Run: bun test packages/web/components/integrations/TokenConnectForm.endpoint.mount.test.tsx
import { test } from "bun:test";
import assert from "node:assert/strict";
import { APP_DESCRIPTORS } from "@codecast/shared/contracts";
import { closeDomWindow } from "../../test-helpers/domGlobals";

test("token connect form with an endpoint", async () => {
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
  let answer = false;
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      React.createElement(TokenConnectForm, {
        descriptor: APP_DESCRIPTORS.kaneo,
        busy: false,
        current: { base_url: true, headers: false },
        onSubmit: async (token: string, config: Record<string, string>, endpoint: any) => {
          submits.push({ token, config, endpoint });
          return answer;
        },
        onCancel: () => {},
      }),
    ),
  );

  const byLabel = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const base = () => document.querySelector<HTMLInputElement>("input[data-base-url-field]")!;
  const key = () => document.querySelector<HTMLInputElement>("input[data-token-field]")!;
  const connect = () => document.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const typeInto = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor((dom.window as any).HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new (dom.window as any).Event("input", { bubbles: true }));
    });
  const submit = () =>
    act(async () => {
      document.querySelector("form")!.dispatchEvent(new (dom.window as any).Event("submit", { bubbles: true, cancelable: true }));
    });

  // What is stored is said as set / not set, and the fields start empty.
  assert.equal(document.querySelector("[data-endpoint-state=base_url]")!.textContent, "set");
  assert.equal(document.querySelector("[data-endpoint-state=headers]")!.textContent, "not set");
  assert.equal(base().value, "");
  assert.equal(base().placeholder, "https://kaneo.example.com");
  // The mask is the input's own style, not a marker attribute the test could read back from the markup it wrote.
  assert.equal((byLabel("Header value").style as any).WebkitTextSecurity, "disc");
  assert.equal(byLabel("Header value").type, "text");
  assert.equal(document.querySelector("input[type=password]"), null);
  assert.equal(document.querySelector("[data-token-help]"), null, "no key page link before there is an address");

  // The key alone is not enough: the address is required.
  await typeInto(key(), " kaneo-key ");
  assert.equal(connect().disabled, true);
  await typeInto(base(), " https://kaneo.example.com/ ");
  assert.equal(connect().disabled, false);
  assert.equal(document.querySelector<HTMLAnchorElement>("[data-token-help] a")!.href, "https://kaneo.example.com/dashboard/settings/account/developer");
  assert.equal(document.querySelectorAll("[data-token-scope]").length, 0);

  // A header row, a second blank row that is dropped, and a row with a value but no name that is dropped too.
  await typeInto(byLabel("Header name"), " CF-Access-Client-Id ");
  await typeInto(byLabel("Header value"), "id-value");
  await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("Add header"))!.click());
  assert.equal(document.querySelectorAll("[data-header-row]").length, 2);
  await typeInto(document.querySelectorAll<HTMLInputElement>("input[aria-label='Header value']")[1], "orphan");

  await submit();
  assert.deepEqual(submits, [{
    token: "kaneo-key",
    config: {},
    endpoint: { base_url: "https://kaneo.example.com/", headers: { "CF-Access-Client-Id": "id-value" } },
  }]);
  // Refused: everything stays for a retry.
  assert.equal(base().value, " https://kaneo.example.com/ ");
  assert.equal(byLabel("Header value").value, "id-value");

  // Stored: the key and the header values leave the page.
  answer = true;
  await submit();
  assert.equal(key().value, "");
  assert.equal(document.querySelectorAll("[data-header-row]").length, 1);
  assert.equal(byLabel("Header value").value, "");

  await act(async () => root.unmount());
  closeDomWindow(dom);
});
