// What pressing the "GitHub App missing" chip does with the answer of
// githubApp.getInstallUrl: open the URL, or say why none was minted. The same
// words web's install gesture uses (useConnectGesture.openMinted). No React
// Native in here, so bun tests it directly.
import { GITHUB_INSTALL_APP_RETURN } from '@codecast/shared/contracts';
import { CONNECTOR_FAILED, describeConnectorError, describeReturnReason } from '@codecast/shared/contracts/connectorReasons';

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

/** The app's route for the link the install callback comes back on, or null for any other link. */
export function installReturnRoute(url: string): string | null {
  return url.startsWith(`${GITHUB_INSTALL_APP_RETURN}?`) ? url.replace(/^codecast:\/\//, '/') : null;
}

export type InstallReturnParams = { installation?: string; confirm?: string; error?: string; success?: string };
export type InstallResult = { ok: true } | { ok: false; message: string };

/** Finish the install the app came back with. The words of a link are never shown, only the table's. */
export async function finishReturnedInstall(
  params: InstallReturnParams,
  confirm: (args: { installation_id: string; confirm_token: string }) => Promise<{ ok?: boolean; error?: string } | null | undefined>,
): Promise<InstallResult> {
  if (!params.installation || !params.confirm) {
    return params.success === 'true' ? { ok: true } : { ok: false, message: describeReturnReason(params.error) };
  }
  try {
    const res = await confirm({ installation_id: params.installation, confirm_token: params.confirm });
    return res?.ok ? { ok: true } : { ok: false, message: describeConnectorError(res?.error ?? CONNECTOR_FAILED) };
  } catch {
    return { ok: false, message: CONNECTOR_FAILED };
  }
}
