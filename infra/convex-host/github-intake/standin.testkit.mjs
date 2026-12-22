// A stand-in for the backend, and GitHub's side of a delivery, for the tests here.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";

export const SECRET = "test-secret";
export const sign = (body, secret = SECRET) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

/**
 * Answers /api/mutation as the deployed function does: it checks signatures
 * and drops a delivery id it has. `handle` can answer first (return a
 * [status, json] pair) and `delayMs` is how long each call holds its slot.
 */
export class StandInBackend {
  stored = new Map(); // id -> arrival
  order = [];
  routed = []; // Requests to its own routes, the webhook route among them.
  calls = 0;
  largest = 0;
  inFlight = 0;
  maxInFlight = 0;
  delayMs = 0;
  handle = null;
  secret = SECRET;
  #server = null;
  port = 0;

  async up() {
    this.#server = http.createServer(async (req, res) => {
      this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
      res.on("close", () => this.inFlight--);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      // Anything but a batch: one of the backend's own routes.
      if (req.url !== "/api/mutation") {
        this.routed.push({ url: req.url, id: req.headers["x-github-delivery"], signature: req.headers["x-hub-signature-256"], body });
        return res.end("route");
      }
      const { path, args } = JSON.parse(body);
      this.calls++;
      if (this.delayMs) await new Promise((done) => setTimeout(done, this.delayMs));
      const [status, answer] = (await this.handle?.(args.deliveries, path)) ?? [200, { status: "success", value: this.store(args.deliveries) }];
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer));
    });
    await new Promise((done) => this.#server.listen(this.port, "127.0.0.1", done));
    this.port = this.#server.address().port;
  }

  store(deliveries) {
    this.largest = Math.max(this.largest, deliveries.length);
    return deliveries.map((d) => {
      if (sign(d.body, this.secret) !== d.signature) return "bad_signature";
      if (this.stored.has(d.delivery_id)) return "duplicate";
      this.stored.set(d.delivery_id, Date.now());
      this.order.push(d.delivery_id);
      return "stored";
    });
  }

  async down() {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }

  get url() { return `http://127.0.0.1:${this.port}`; }
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

/** Sends one delivery. Resolves to { status, ms }; status 0 when the connection was dropped. */
export function deliver(port, id, { event = "check_run", body = JSON.stringify({ action: "completed", id }), signature = sign(body), headers = {}, path = "/http/api/webhooks/github-app" } = {}) {
  const started = performance.now();
  return new Promise((done) => {
    const finish = (status, text = "") => done({ status, text, ms: performance.now() - started });
    const req = http.request({
      agent, port, host: "127.0.0.1", method: "POST", path,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-GitHub-Delivery": id, "X-GitHub-Event": event, "X-Hub-Signature-256": signature, ...headers },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => finish(res.statusCode, text));
      res.on("error", () => finish(0));
    });
    req.on("error", () => finish(0));
    req.end(body);
  });
}

export async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

const here = (file) => new URL(file, import.meta.url);
/** The live Caddyfile with the intake's route, as switch.sh makes it. */
export const withRoute = (live = here("../Caddyfile").pathname) => execFileSync(here("./add-route.sh").pathname, [live], { encoding: "utf8" });
/** The Caddyfile the host runs until the switch. */
export const withoutRoute = (config) => ["./route.caddy", "./hop.caddy"].reduce((left, part) => left.replace(readFileSync(here(part), "utf8"), ""), config);
