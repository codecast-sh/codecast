import { expect, it } from "bun:test";
import { installSignInRenewal, saysSignedOut } from "../signInRenewal";
import { uploadBlobToStorage } from "../uploadBlob";

// An error as the client hands it on: the server's own words, after a line naming the call.
const refusal = (words: string) => new Error(`[CONVEX M(images:generateUploadUrl)] [Request ID: x] Server Error\nUncaught ${words}\n    at handler`);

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
      if (!known) throw refusal("Error: Authentication required"); // convex/images.ts generateUploadUrl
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

it("knows the words handlers use for a caller who is nobody, and no others", () => {
  for (const words of ["Error: Not authenticated", "Error: Authentication required", "Error: Not signed in", "ConvexError: Not signed in"]) {
    expect([words, saysSignedOut(refusal(words))]).toEqual([words, true]);
  }
  for (const words of ["Error: Unauthorized", "Error: Unauthorized: not your decision", "Error: Authentication failed: invalid token or session", "Error: Not found"]) {
    expect([words, saysSignedOut(refusal(words))]).toEqual([words, false]);
  }
});
