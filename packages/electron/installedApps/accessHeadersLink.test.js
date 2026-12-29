// Run: node --test packages/electron/installedApps/accessHeadersLink.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { openAccessHeadersFor, SERVER_GONE } = require("./accessHeadersLink");

const SERVER = "https://codecast.example.com";
const OTHER = "https://second.example.com";
const record = { slug: "k3j2h4ab", page: { base: "https://pages.example.com", server: SERVER, own: false, proxy: true } };

function rig({ customServer, known, answer = 0 }) {
  const calls = [];
  return {
    calls,
    run: (rec = record) => openAccessHeadersFor({
      record: rec,
      customServer,
      known,
      headersEditor: { edit: async () => calls.push(["edit"]) },
      serverSwitch: { use: async (origin) => calls.push(["use", origin]) },
      dialog: { showMessageBox: async (o) => (calls.push(["dialog", o.message, o.detail, o.buttons]), { response: answer }) },
    }),
  };
}

test("an app from the chosen server opens the Access Headers editor", async () => {
  const r = rig({ customServer: SERVER, known: [SERVER] });
  await r.run();
  assert.deepEqual(r.calls, [["edit"]]);
});

test("an app from another server offers to switch to it first, and switches only on yes", async () => {
  const yes = rig({ customServer: OTHER, known: [SERVER, OTHER], answer: 1 });
  await yes.run();
  assert.equal(yes.calls[0][0], "dialog");
  assert.deepEqual(yes.calls[1], ["use", SERVER]);
  const no = rig({ customServer: OTHER, known: [SERVER, OTHER], answer: 0 });
  await no.run();
  assert.deepEqual(no.calls.map((c) => c[0]), ["dialog"]);
});

test("an app from a server that was removed says so, and a record without a server does nothing", async () => {
  const gone = rig({ customServer: OTHER, known: [OTHER] });
  await gone.run();
  assert.deepEqual(gone.calls[0].slice(0, 3), ["dialog", SERVER, SERVER_GONE]);
  assert.equal(gone.calls.length, 1);
  const none = rig({ customServer: SERVER, known: [SERVER] });
  await none.run({ slug: "k3j2h4ab" });
  await none.run(null);
  assert.deepEqual(none.calls, []);
});
