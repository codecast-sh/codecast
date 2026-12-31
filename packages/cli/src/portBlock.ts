/**
 * A person's own loopback ports on a machine several people share
 * (docs/architecture/shared-hosts.md).
 *
 * Every Linux user on a box reaches every listener on 127.0.0.1, and Chrome's
 * debugging port asks for no password. So a shared host gives each user a
 * block of ports, recorded in PORT_BLOCKS_FILE, and the firewall refuses a
 * connection into a block from any other user but root. What the CLI listens
 * on without a secret of its own goes on a port from here (freePort,
 * listenOwn). Only an unshared machine uses any free port.
 *
 * The blocks lie below Linux's ephemeral range (32768 up), so no program is
 * handed one of these ports by chance.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import { SHARED_HOST_MARKER } from "./remote/sharedHostGuard.js";

export const PORT_BLOCKS_FILE = "/etc/codecast/port-blocks";
export const PORT_BLOCKS_SCRIPT = "/etc/codecast/port-blocks.sh";
export const PORT_BLOCKS_UNIT = "codecast-port-blocks.service";
/** Bump when portBlocksScript changes: a box's admin daemon writes it again. */
export const PORT_BLOCKS_VERSION = "2";
const ACTIVE = "/run/codecast-port-blocks";
const FIRST = 28100;
const LAST = 32699;
const SIZE = 100;

export type PortBlock = { first: number; last: number };

/** The block of `user` in the blocks file's text, or null. */
export function parsePortBlock(text: string, user: string): PortBlock | null {
  for (const line of text.split("\n")) {
    const m = /^(\S+) (\d+) (\d+)$/.exec(line.trim());
    if (!m || m[1] !== user) continue;
    const first = Number(m[2]), last = Number(m[3]);
    return first >= 1024 && last <= 65535 && first <= last ? { first, last } : null;
  }
  return null;
}

// Only the root script publishes this boot's protected socket UIDs, after nft succeeds.
// The persistent allocation alone says nothing about whether the rules loaded.
const refusal = "Cannot open a local port on this shared host. Ask the host admin to check your port assignment and restart codecast-port-blocks.service.";

function confirmedBlock(text: string, uid: string): PortBlock {
  const block = parsePortBlock(text, uid);
  if (!block) throw new Error(refusal);
  return block;
}

export function ownPortBlock(file = PORT_BLOCKS_FILE, marker = SHARED_HOST_MARKER, active = ACTIVE): PortBlock | null {
  if (process.platform !== "linux" || (!fs.existsSync(marker) && !fs.existsSync(file))) return null;
  let text: string;
  try { text = fs.readFileSync(active, "utf-8"); } catch { throw new Error(refusal); }
  return confirmedBlock(text, String(process.getuid!()));
}

/** Ask the SSH login itself for its UID. Only an explicit single-user result permits the default. */
export function remotePortProbe(file = PORT_BLOCKS_FILE, marker = SHARED_HOST_MARKER, active = ACTIVE): string {
  return `if [ -e ${marker} ] || [ -e ${file} ]; then uid=$(id -u) && blocks=$(cat ${active} 2>/dev/null) && printf '%s\\n%s\\n' "$uid" "$blocks" || echo unavailable; else echo single; fi`;
}

export function remoteChromePort(probe: string, requested?: number): number {
  if (probe === "single") return requested ?? 9222;
  const [uid, ...lines] = probe.split("\n");
  if (!uid || !/^\d+$/.test(uid)) throw new Error(refusal);
  const block = confirmedBlock(lines.join("\n"), uid);
  const port = requested ?? block.last;
  if (!Number.isInteger(port) || port < block.first || port > block.last) throw new Error(refusal);
  return port;
}

/** Listen on 127.0.0.1, on a port no other user of a shared machine may connect to. Resolves to the port. */
export async function listenOwn(server: net.Server, block: PortBlock | null = ownPortBlock()): Promise<number> {
  const attempt = (port: number) => new Promise<number>((resolve, reject) => {
    const failed = (err: Error) => { server.off("listening", up); reject(err); };
    const up = () => { server.off("error", failed); resolve((server.address() as net.AddressInfo).port); };
    server.once("error", failed);
    server.once("listening", up);
    server.listen(port, "127.0.0.1");
  });
  if (!block) return attempt(0);
  // From a random place in the block, so two processes that ask at once rarely try the same port.
  const size = block.last - block.first + 1;
  const from = Math.floor(Math.random() * size);
  for (let i = 0; i < size; i++) {
    try {
      return await attempt(block.first + ((from + i) % size));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error(`all of your ports on this shared machine (${block.first} to ${block.last}) are in use`);
}

/** Pick a free loopback port by binding it and letting go. */
export async function freePort(block: PortBlock | null = ownPortBlock()): Promise<number> {
  const srv = net.createServer();
  const port = await listenOwn(srv, block);
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/**
 * The root script a shared host keeps at PORT_BLOCKS_SCRIPT: gives each user
 * named a block unless they have one, then loads the rules for every block in
 * one nft transaction. A unit runs it with no names at boot, since rules do not
 * outlive one. `skuid` is the user whose socket sends the packet, so the first
 * rule judges who opens a connection and the second who answers it: another
 * user who listens on a port its owner let go of is never heard. A user whose
 * account is gone keeps their line and gets no rule.
 */
export function portBlocksScript(file = PORT_BLOCKS_FILE, active = ACTIVE): string {
  return `#!/bin/bash
# codecast port blocks ${PORT_BLOCKS_VERSION}: each user's own loopback ports on this shared machine
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin:$PATH
exec 9>>${file}.lock
flock 9
rm -f ${active}
confirmed=$(mktemp ${active}.XXXXXX)
trap 'rm -f "$confirmed"' EXIT
touch ${file}
chmod 644 ${file}
exhausted=0
for u in "$@"; do
  id -u "$u" >/dev/null 2>&1 || continue
  awk -v u="$u" '$1 == u { found = 1 } END { exit !found }' ${file} && continue
  first=$(awk 'BEGIN { m = ${FIRST - 1} } $3 > m { m = $3 } END { print m + 1 }' ${file})
  last=$((first + ${SIZE - 1}))
  if [ "$last" -gt ${LAST} ]; then echo "port-blocks: no ports left for $u" >&2; exhausted=1; continue; fi
  echo "$u $first $last" >> ${file}
done
if ! command -v nft >/dev/null; then
  echo "port-blocks: nftables is not installed, so another user of this machine can reach these ports" >&2
  exit 3
fi
{
  echo 'table inet codecast_ports'
  echo 'delete table inet codecast_ports'
  echo 'table inet codecast_ports {'
  echo '  chain output {'
  echo '    type filter hook output priority 0; policy accept;'
  while read -r u first last; do
    uid=$(id -u "$u" 2>/dev/null) || continue
    echo "$uid $first $last" >> "$confirmed"
    echo "    oifname \\"lo\\" tcp dport $first-$last tcp flags & (syn|ack) == syn meta skuid != { 0, $uid } reject with tcp reset"
    echo "    oifname \\"lo\\" tcp sport $first-$last tcp flags & (syn|ack) == (syn|ack) meta skuid != { 0, $uid } drop"
  done < ${file}
  echo '  }'
  echo '}'
} | nft -f -
chmod 644 "$confirmed"
mv -f "$confirmed" ${active}
[ "$exhausted" = 0 ] || exit 4
echo "port-blocks: $(wc -l < ${file}) users"`;
}

const OFF = "PORT-BLOCKS-OFF:";
/** The line a shared host's script printed when it could not close the blocks, or null. */
export const portBlocksOff = (out: string): string | null => out.split("\n").find((l) => l.startsWith(OFF))?.slice(OFF.length).trim() ?? null;

const unit = `[Unit]
Description=codecast: each user's own loopback ports on this shared machine
After=local-fs.target nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash ${PORT_BLOCKS_SCRIPT}
[Install]
WantedBy=multi-user.target
`;

/**
 * The step of a shared host's scripts that gives `users` (shell words) their
 * ports, run as the provisioning user through sudo. Never stops the script it
 * is part of: a machine that cannot load the rules says so in one line.
 */
export function portBlocksStep(users: string): string {
  return `set +e
( set -e
sudo install -d -m 755 /etc/codecast
sudo tee ${PORT_BLOCKS_SCRIPT} >/dev/null <<'PORT_BLOCKS'
${portBlocksScript()}
PORT_BLOCKS
sudo chmod 755 ${PORT_BLOCKS_SCRIPT}
sudo tee /etc/systemd/system/${PORT_BLOCKS_UNIT} >/dev/null <<'UNIT'
${unit}UNIT
if ! sudo sh -c 'PATH=/usr/sbin:/sbin:$PATH command -v nft' >/dev/null && command -v apt-get >/dev/null; then
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nftables >/dev/null 2>&1 || true
fi
sudo systemctl daemon-reload
sudo systemctl enable ${PORT_BLOCKS_UNIT} >/dev/null 2>&1 || true
sudo bash ${PORT_BLOCKS_SCRIPT} ${users} 2>&1 ) </dev/null
[ $? = 0 ] || echo "${OFF} could not isolate local ports for every user on this shared machine"
set -e`;
}

/** The admin, and everyone with codecast in their home: whoever a shared host runs sessions for. */
export const PORT_BLOCK_EVERYONE = `$(id -un) $(for h in /home/*; do sudo test -d "$h/.codecast" && basename "$h"; done; true)`;
