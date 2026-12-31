// A fake LiveKit for the roster check: who is listed, and every call in order.
export function fakeLivekit(listed: () => string[]) {
  const env = { ...process.env };
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  process.env.LIVEKIT_URL = "wss://lk.test";
  process.env.LIVEKIT_API_KEY = "k";
  process.env.LIVEKIT_API_SECRET = "s".repeat(32);
  globalThis.fetch = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    const method = url.split("/").at(-1)!;
    if (method === "ListParticipants") {
      calls.push("list");
      return new Response(JSON.stringify({ participants: listed().map((identity) => ({ identity, name: identity })) }));
    }
    calls.push(`${method}:${body.identity}${body.permission ? `:${JSON.stringify(body.permission)}` : ""}`);
    return new Response("{}");
  }) as any;
  return { calls, restore: () => { globalThis.fetch = realFetch; process.env = env; } };
}
