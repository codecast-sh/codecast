import { expect, it } from "bun:test";
import { installSignInRenewal } from "../signInRenewal";
import { uploadBlobToStorage } from "../uploadBlob";

// A picture whose upload is refused because the sign-in was ended waits for the
// renewal, and never reports a failure to a window that is being signed out.
function client(answer: string | null) {
  let known = false;
  let calls = 0;
  const target = {
    setAuth(fetchToken: any, onChange: any) {
      void (async () => {
        await fetchToken({ forceRefreshToken: false });
        if (!calls) return onChange(true);
        const token = await fetchToken({ forceRefreshToken: true });
        known = token !== null;
        onChange(known);
      })();
    },
    clearAuth() {},
    action: async () => null,
    mutation: async () => {
      calls++;
      if (!known) throw Object.assign(new Error("Server Error"), { data: { code: "UNAUTHENTICATED" } });
      return "https://upload.test";
    },
  };
  const convex = installSignInRenewal(target);
  convex.setAuth(async ({ forceRefreshToken }: any) => (forceRefreshToken ? answer : "old"), () => {});
  return { convex, calls: () => calls };
}
const picture = new Blob([new Uint8Array([1])], { type: "image/png" });
const beat = () => new Promise((resolve) => setTimeout(resolve, 50));

async function upload(answer: string | null) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ storageId: "stored" }))) as any;
  try {
    const { convex, calls } = client(answer);
    await beat();
    let result: unknown = "waiting";
    void uploadBlobToStorage(convex, picture).then((id) => { result = id; });
    await beat();
    return { result, calls: calls() };
  } finally { globalThis.fetch = realFetch; }
}

it("goes on once the sign-in is renewed", async () => {
  expect(await upload("new")).toEqual({ result: "stored", calls: 2 });
});

it("says nothing when the sign-in is over", async () => {
  expect(await upload(null)).toEqual({ result: "waiting", calls: 1 });
});
