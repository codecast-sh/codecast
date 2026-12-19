// The browser half of `cast server login`: the flow `cast auth` runs for the
// default server (a localhost listener, the server's /auth/cli page, a relay
// poll as the fallback), pointed at another server's web app. Loaded only when
// a person signs in this way.

import type { LoginIo } from "./login.js";

export const browserSignIn: LoginIo["browser"] = async ({ webUrl, siteUrl }) => {
  const [{ AuthServer }, relay, { default: open }, { deviceLabel }, { mintDeviceId }] = await Promise.all([
    import("../authServer.js"),
    import("../authRelay.js"),
    import("open"),
    import("../remote/device.js"),
    import("../bearerToken.js"),
  ]);
  const server = new AuthServer({ port: 42424, timeout: 300000 });
  const nonce = server.getNonce();
  const port = await server.listen();
  const device = mintDeviceId();
  const url = `${webUrl}/auth/cli?nonce=${nonce}&port=${port}&device=${encodeURIComponent(deviceLabel())}${device ? `&device_id=${device}` : ""}`;
  const { verifier, verifierHash } = relay.makeVerifier();
  await relay.registerAuthRequest(siteUrl, { nonce, verifierHash, deviceName: deviceLabel(), ...(device ? { deviceId: device } : {}) });
  console.log(`Opening the browser to sign in at ${webUrl}.\nIf it does not open, visit:\n  ${url}\n`);
  try { await open(url); } catch { console.log("Could not open the browser automatically."); }
  const poller = relay.startRelayPoller(siteUrl, nonce, { verifier });
  const result = await Promise.race([server.waitForCallback(), poller.promise]);
  poller.stop();
  server.stop();
  return result?.apiToken ? { apiToken: result.apiToken, userId: result.userId } : null;
};
