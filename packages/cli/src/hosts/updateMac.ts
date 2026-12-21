import { execFileSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildHostCast, cliSourceVersion, hasHostBuildSource } from "../browser/provisionLinux.js";
import { installHostRelease, type CastRelease, type HostCastSource } from "./installRelease.js";
import { remoteExec, scpTo } from "../browser/remote.js";
import { remoteHome, shq, type RemoteHost } from "../remote/session-move.js";
import { MAC_HOST_PATH } from "./provisionMac.js";
import { bunWrapperScript } from "../bunIsolation.js";
import { REMOTE_DEVICE_MARKER_REL } from "../remote/device.js";

export function installMacCast(host: RemoteHost, log: (message: string) => void, source: HostCastSource = "release", release?: CastRelease): string {
  if (source === "release" || !hasHostBuildSource()) return installHostRelease(host, "darwin", log, release);
  const build = buildHostCast(log, "darwin");
  try {
    const archive = path.join(build.distDir, "../", `${path.basename(build.distDir)}.tar.gz`);
    try {
      execFileSync("tar", ["-czf", archive, "-C", build.distDir, "."], { timeout: 60_000 });
      const root = `${remoteHome(host)}/.local/share/codecast/builds`;
      const destination = `${root}/${path.basename(build.distDir)}`;
      remoteExec(host, `mkdir -p ${shq(destination)}`, 30_000);
      log("uploading the Mac build…");
      scpTo(host, archive, `${destination}/dist.tar.gz`);
      const script = `${MAC_HOST_PATH}; set -e; tar -xzf ${shq(`${destination}/dist.tar.gz`)} -C ${shq(destination)}; rm ${shq(`${destination}/dist.tar.gz`)}; bun ${shq(`${destination}/main.js`)} --version`;
      const version = remoteExec(host, script, 60_000).trim();
      if (!version.split(/\s+/).includes(cliSourceVersion())) throw new Error(`The new Mac build did not report the expected version; the installed CLI is unchanged`);
      const wrapper = bunWrapperScript("bun", `${destination}/main.js`, [MAC_HOST_PATH]);
      const target = `${remoteHome(host)}/.local/bin/cast`;
      // Every Mac this installs to is a host: keep its remote-device marker (remote/device.ts).
      remoteExec(host, `mkdir -p ${shq(path.posix.dirname(target))} ${shq(path.posix.dirname(`${remoteHome(host)}/${REMOTE_DEVICE_MARKER_REL}`))}; : > ${shq(`${remoteHome(host)}/${REMOTE_DEVICE_MARKER_REL}`)}; if [ -e ${shq(target)} ] && [ ! -e ${shq(`${target}.before-source-update`)} ]; then cp -p ${shq(target)} ${shq(`${target}.before-source-update`)}; fi; printf %s ${shq(wrapper)} > ${shq(`${target}.next`)} && chmod 755 ${shq(`${target}.next`)} && mv ${shq(`${target}.next`)} ${shq(target)}`, 30_000);
      return version;
    } finally {
      fs.rmSync(archive, { force: true });
    }
  } finally {
    fs.rmSync(build.distDir, { recursive: true, force: true });
  }
}
