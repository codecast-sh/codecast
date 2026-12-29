// A cloud host names itself remote two ways: the launcher sets
// CODECAST_REMOTE_DEVICE=1 for the daemon (and every session and command it
// starts inherits it), and provisioning leaves ~/.codecast/remote-device,
// which device.ts reads once per process from the real config dir computed
// when the module loads. Either made every test that never set its own
// verdict take the remote-device path, so resume and transfer tests failed on
// every cloud host while passing on a laptop. `bun test src/` runs every file
// in one process, so a per-file override cannot cover the files that never
// set one; the preload makes the whole run start as a laptop. A test that
// wants a remote device sets the variable or setRemoteMarkerForTests(true)
// itself, and setRemoteMarkerForTests(null) returns to this pin, never to the
// disk.

delete process.env.CODECAST_REMOTE_DEVICE;
delete process.env.CODECAST_CLOUD;
// The same registered symbols device.ts / hostScreen.ts read; set here
// without importing them, so they are in place before any test loads them.
(globalThis as Record<symbol, unknown>)[Symbol.for("codecast.remoteMarkerTestPin")] = false;
(globalThis as Record<symbol, unknown>)[Symbol.for("codecast.sharedHostMarkerTestPin")] = false;
