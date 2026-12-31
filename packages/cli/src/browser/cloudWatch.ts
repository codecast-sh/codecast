import { sessionEndpoint, sessionPins, sessionTarget } from "./engineReap.js";
import { routedTab } from "./engine.js";
import { CdpConnection, listTargets, type CdpEndpoint } from "./cdp.js";
import { openCdpScreencast, WatchOpenError, type WatchEngine } from "./watchSource.js";

async function endpointFor(key: string): Promise<CdpEndpoint> {
  const endpoint = await sessionEndpoint(key);
  if (!endpoint) throw new WatchOpenError("no-browser", "The selected browser is offline.");
  return endpoint;
}

/** A cloud session may switch between two Chrome instances with identical
 * tab ids. Keep the engine key in the watch identity and resolve the bridge
 * only when opening a stream, never on the synchronous owner poll. */
export function cloudWatchEngine(ordinary: WatchEngine, dir?: string, endpoint = endpointFor): WatchEngine {
  return {
    resolveTab(candidates) {
      const pin = sessionPins(candidates, dir)[0];
      if (!pin || !routedTab(pin.key)) return ordinary.resolveTab(candidates);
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
