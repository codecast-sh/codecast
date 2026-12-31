// Add to Vault takes a name spelled the way env vars are (MERCURY_API_KEY):
// it saves under its slug, which agents type, and fills that env var. A value
// the workspace already holds under another name says so before it is saved.
// Run: cd packages/web && bun test components/secrets/AddSecretDialog.mount.test.tsx
import { dom } from "../__tests__/fixtures/composeDom";
import { expect, test } from "bun:test";

// The real useCreate, against a Convex client that records each action's args.
const created: { name: string; env?: string[]; access?: unknown }[] = [];
const asked: { kind: string; personal?: boolean }[] = [];
const { getFunctionName } = await import("convex/server");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const client = offlineConvexClient("https://example.convex.cloud");
(client as any).action = async (ref: any, args: any) => {
  if (getFunctionName(ref) === "secretDigests:sameValue") return (asked.push(args), args.payload.value === VALUE ? { name: "mercury-old", short_id: "sec-7" } : null);
  return (created.push(args), { short_id: "sec-1" });
};
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter } = await import("react-router");

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AddSecretDialog } = await import("./AddSecretDialog");

const VALUE = `mk_live_${"q7R2x9Lp".repeat(4)}`;

function type(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
  (el as any)[Object.keys(el).find((k) => k.startsWith("__reactProps"))!].onChange({ target: el, currentTarget: el });
}

test("a name typed as MERCURY_API_KEY saves as mercury-api-key with that env var", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(<ConvexProvider client={client}><AddSecretDialog mode={{ kind: "key" }} onClose={() => {}} onSignin={() => {}} scope={{ team: null, personal: "user:u1" }} rows={[]} /></ConvexProvider>);
  });
  const q = <T extends Element>(s: string) => document.querySelector<T>(s)!;
  await act(async () => type(q<HTMLInputElement>("[name=vault-value]"), VALUE));
  await act(async () => type(q<HTMLInputElement>("[data-vault-name]"), "MERCURY_API_KEY"));

  expect(q<HTMLInputElement>("[data-vault-name]").value).toBe("MERCURY_API_KEY");
  expect(document.querySelector("[data-vault-name-state]")).toBeNull();
  expect(q("[data-vault-name-saved-as]").textContent).toBe("Saved as mercury-api-key");
  expect(q<HTMLInputElement>("input[placeholder='MERCURY_API_KEY']")).toBeTruthy();

  await act(async () => {
    q<HTMLButtonElement>("[data-vault-add-submit]").click();
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(created).toHaveLength(1);
  expect(created[0]!.name).toBe("mercury-api-key");
  expect(created[0]!.env).toEqual(["MERCURY_API_KEY"]);
  await act(async () => root.unmount());
});

test("a dash mid-typing is no error", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(<ConvexProvider client={client}><AddSecretDialog mode={{ kind: "key" }} onClose={() => {}} onSignin={() => {}} scope={{ team: null, personal: "user:u1" }} rows={[]} /></ConvexProvider>);
  });
  await act(async () => type(document.querySelector<HTMLInputElement>("[data-vault-name]")!, "mercury-"));
  expect(document.querySelector("[data-vault-name-state]")).toBeNull();
  await act(async () => root.unmount());
});

test("a value already saved under another name names it, with a link, once typing rests", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(<MemoryRouter><ConvexProvider client={client}><AddSecretDialog mode={{ kind: "key" }} onClose={() => {}} onSignin={() => {}} scope={{ team: null, personal: "user:u1" }} rows={[]} /></ConvexProvider></MemoryRouter>);
  });
  await act(async () => type(document.querySelector<HTMLInputElement>("[name=vault-value]")!, VALUE));
  expect(document.querySelector("[data-vault-same-value]")).toBeNull();
  await act(async () => new Promise((r) => setTimeout(r, 500)));
  const line = document.querySelector("[data-vault-same-value]")!;
  expect(line.textContent).toBe("Already saved as mercury-old");
  expect(line.querySelector("a")!.getAttribute("href")).toBe("/vault?s=sec-7");
  expect(asked.at(-1)).toMatchObject({ kind: "key", personal: true });
  await act(async () => root.unmount());
});

test("in an admins only Vault a key that names nobody is saved, and first painted, for the admins the picker shows", async () => {
  const { useInboxStore } = await import("../../store/inboxStore");
  const before = useInboxStore.getState();
  useInboxStore.setState({ teams: [{ _id: "tA", name: "Alpha", vault_admins_only: true }], secrets: {} } as any);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const real = (client as any).action;
  let painted: any;
  (client as any).action = async (ref: any, args: any) => {
    if (getFunctionName(ref) === "secrets:create") painted = Object.values((useInboxStore.getState() as any).secrets).find((r: any) => r.name === "vendor-key");
    return real(ref, args);
  };
  created.length = 0;
  try {
    await act(async () => {
      root.render(<MemoryRouter><ConvexProvider client={client}><AddSecretDialog mode={{ kind: "key" }} onClose={() => {}} onSignin={() => {}} scope={{ team: { key: "team:tA", id: "tA", name: "Alpha" }, personal: "user:u1" }} rows={[]} /></ConvexProvider></MemoryRouter>);
    });
    expect(document.querySelector("[data-vault-only-admins]")).not.toBeNull();
    await act(async () => type(document.querySelector<HTMLInputElement>("[name=vault-value]")!, "zz-another-value-1234567890"));
    await act(async () => type(document.querySelector<HTMLInputElement>("[data-vault-name]")!, "vendor-key"));
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-vault-add-submit]")!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const admins = { to: { admins: true }, role: "manage" };
    expect(created[0]!.access).toEqual({ team: "none", grants: [admins] });
    expect(painted.access.team).toBe("none");
    expect(painted.access.grants[0]).toMatchObject(admins);
  } finally {
    (client as any).action = real;
    await act(async () => root.unmount());
    useInboxStore.setState({ teams: before.teams, secrets: (before as any).secrets } as any);
  }
});
