// What pressing the "GitHub App missing" chip does with the answer of
// githubApp.getInstallUrl: open the URL, or say why none was minted. The same
// words web's install gesture uses (useConnectGesture.openMinted). No React
// Native in here, so bun tests it directly.
import { describeConnectorError } from '@codecast/shared/contracts/connectorReasons';

export const INSTALL_FAILED_TITLE = "Couldn't start the GitHub App install";
export const INSTALL_UNREACHABLE = "Couldn't reach GitHub";

export type InstallMint = { ok?: boolean; url?: string; error?: string } | null | undefined;
export type InstallOutcome = { kind: 'open'; url: string } | { kind: 'refused'; message: string };

/** The outcome of one press: the minted URL, or the refusal in plain words. */
export async function installOutcome(mint: () => Promise<InstallMint>): Promise<InstallOutcome> {
  try {
    const res = await mint();
    if (res?.ok && res.url) return { kind: 'open', url: res.url };
    return { kind: 'refused', message: describeConnectorError(res?.error ?? INSTALL_FAILED_TITLE) };
  } catch (e) {
    return { kind: 'refused', message: (e as Error)?.message || INSTALL_UNREACHABLE };
  }
}
