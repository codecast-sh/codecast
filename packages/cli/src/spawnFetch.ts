type Init = { method: string; headers: Record<string, string>; body: string };

// Enrichment the backend learned after the CLI: a backend deployed before it
// rejects the whole spawn (closed validator), so the spawn goes again without
// the field it names. `one_brief` is a promise, so a backend that does not
// know it refuses the spawn.
const ENRICHMENT = ["unattended", "card_reader"] as const;

export async function spawnFetch(send: (url: string, init: Init) => Promise<Response>, url: string, init: Init): Promise<Response> {
  const resp = await send(url, init);
  if (resp.ok) return resp;
  const { [await refusedField(resp, init) ?? ""]: refused, ...body } = JSON.parse(init.body);
  return refused === undefined ? resp : spawnFetch(send, url, { ...init, body: JSON.stringify(body) });
}

/** The enrichment field of the request that the refusal names. */
async function refusedField(resp: Response, init: Init): Promise<string | undefined> {
  const text = await resp.clone().text().catch(() => "");
  const sent = JSON.parse(init.body);
  return ENRICHMENT.find((f) => sent[f] !== undefined && text.includes(f));
}
