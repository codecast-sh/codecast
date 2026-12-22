import { bridgeEndpoint, proveBridgeHost, readBridgeState } from "./bridge/host.js";
import { ownUserId, probeLaptopLink, readLaptopLinks } from "./bridge/laptopLink.js";
import { CdpConnection, listTargets, type CdpEndpoint } from "./cdp.js";
import { isRealSession, tabNameOf } from "./engine.js";
import { sessionPins, sessionTarget } from "./engineReap.js";
import { readState } from "./instance.js";
import { openCdpScreencast, WatchOpenError, type WatchEngine } from "./watchSource.js";

async function endpointFor(key: string): Promise<CdpEndpoint> {
  const label = tabNameOf(key);
  if (label?.startsWith("d_host-")) {
    if (!isRealSession(key)) {
      const state = readState();
      if (state && !state.remote) return state.port;
    } else {
      const state = readBridgeState();
      if (state?.hostChrome) return bridgeEndpoint(await proveBridgeHost(state), key);
    }
    throw new WatchOpenError("no-browser", "The cloud browser is offline.");
  }
  const port = parseInt(label?.split("-")[0]?.slice(2) ?? "", 36);
  const link = readLaptopLinks(undefined, ownUserId()).find(l => l.port === port);
  if (!link || !isRealSession(key)) throw new WatchOpenError("no-browser", "The selected laptop is offline.");
  const result = await probeLaptopLink(link);
  if (result.mode !== "laptop") throw new WatchOpenError("no-browser", result.reason);
  return bridgeEndpoint(result.bridge, key);
}

/** A cloud session may switch between two Chrome instances with identical
 * tab ids. Keep the engine key in the watch identity and resolve the bridge
 * only when opening a stream, never on the synchronous owner poll. */
export function cloudWatchEngine(ordinary: WatchEngine, dir?: string, endpoint = endpointFor): WatchEngine {
  return {
    resolveTab(candidates) {
      const pin = sessionPins(candidates, dir)[0];
      if (!pin || !tabNameOf(pin.key)?.startsWith("d_")) return ordinary.resolveTab(candidates);
      return { tabId: `cloud:${pin.key}:${pin.targetId}` };
    },
    async open(id, opts, handlers) {
      if (!id.startsWith("cloud:")) return ordinary.open(id, opts, handlers);
      const [, key, target] = id.split(":");
      if (!key || !target || !/^[a-zA-Z0-9_-]+$/.test(key) || sessionTarget(key, dir)?.targetId !== target) {
        throw new WatchOpenError("no-tab", "The selected tab has closed.");
      }
      const address = await endpoint(key);
      const source = await openCdpScreencast(address, target, opts, {
        ...handlers, onTab: tab => handlers.onTab({ ...tab, id }),
      }, {
        connect: addr => CdpConnection.fromPort(addr, 30_000),
        listTargets,
      });
      return { ...source, tab: { ...source.tab, id } };
    },
  };
}
