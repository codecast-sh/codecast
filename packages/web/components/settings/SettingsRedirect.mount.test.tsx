// An app install or connect started in the desktop app or the CLI comes back
// to the system browser. When nobody is signed in there, the landing page sends
// the person to sign in and the return is still finished afterwards.
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const confirmed: unknown[] = [];
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvex,
  useAction: () => async (args: unknown) => {
    confirmed.push(args);
    return { ok: true };
  },
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const { SettingsRedirect } = await import("./SettingsRedirect");
const { useConnectorReturn } = await import("../../hooks/useConnectorReturn");
const { AUTH_JWT_STORAGE_KEY } = await import("../../lib/localAuth");
const { CONNECTOR_SIGN_IN_URL } = await import("../../lib/connectorSignIn");

const roots: ReturnType<typeof createRoot>[] = [];
let at = "";
function Address() {
  const location = useLocation();
  at = location.pathname + location.search;
  return null;
}
async function render(node: React.ReactNode) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  await act(async () => root.render(<MemoryRouter><Address />{node}</MemoryRouter>));
}
/** A hard load of the page GitHub's return lands on. */
async function land(address: string) {
  dom.reconfigure({ url: `https://codecast.sh${address}` });
  await render(<SettingsRedirect hit={{ section: "integrations", search: window.location.search.slice(1) }} />);
}
/** The integrations panel, which finishes a return once it is open. */
function Panel() {
  useConnectorReturn({ quiet: true });
  return null;
}

const RETURN = "/settings/integrations/github-app?github=pending#installation=github-app%3Ai1&confirm=tok&provider=github";
const FINISHED = [{ installation_id: "github-app:i1", confirm_token: "tok" }];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  confirmed.length = 0;
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(() => root.unmount());
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

test("signed out, the return waits for the sign-in and is finished after it", async () => {
  await land(RETURN);
  expect(at).toBe(CONNECTOR_SIGN_IN_URL);
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, "jwt");
  await land("/settings/integrations");
  expect(at).toBe("/inbox");
  await render(<Panel />);
  expect(confirmed).toEqual(FINISHED);
  expect(sessionStorage.length).toBe(0);
});

test("signed in, it is finished at once", async () => {
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, "jwt");
  await land(RETURN);
  expect(at).toBe("/inbox");
  await render(<Panel />);
  expect(confirmed).toEqual(FINISHED);
});
