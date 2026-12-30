type Init = { method: string; headers: Record<string, string>; body: string };

// `unattended` is enrichment the backend learned after the CLI: a backend
// deployed before it rejects the whole spawn (closed validator), so the
// spawn goes again without it. `one_brief` is a promise, so a backend that
// does not know it refuses the spawn.
export async function spawnFetch(send: (url: string, init: Init) => Promise<Response>, url: string, init: Init): Promise<Response> {
  const resp = await send(url, init);
  const body = JSON.parse(init.body);
  if (resp.ok || body.unattended === undefined) return resp;
  const text = await resp.clone().text().catch(() => "");
  if (!/unattended/.test(text)) return resp;
  delete body.unattended;
  return send(url, { ...init, body: JSON.stringify(body) });
}
