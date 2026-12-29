import type { WakePhase } from "@codecast/shared/contracts";
import type { CloudHost, HostState } from "../../browser/cloudHost.js";

export interface HostFacts {
  state: HostState;
  address?: string;
  startedAt?: number;
}

export interface HostInspection extends HostFacts {
  instanceType?: string;
  name?: string;
  platform?: "linux" | "darwin";
  volumeGiB?: number;
}

export interface HostBootHooks {
  onProgress: (msg: string) => void;
  onPhase: (phase: WakePhase) => void;
}

export interface HostBoot {
  address: string;
  wasRunning: boolean;
}

export interface HostProvider {
  readonly images: boolean;
  readonly clones: boolean;
  readonly resizes: boolean;
  readonly macOnly: boolean;
  readonly display: boolean;
  readonly systemd: boolean;
  describe(host: CloudHost): any;
  describeAsync?(host: CloudHost): Promise<any>;
  forget?(host: CloudHost): string | undefined;
  hourlyUsd?(host: CloudHost, instanceType: string): number | undefined;
  state(host: CloudHost): HostFacts;
  inspect(host: CloudHost): HostInspection;
  stop(host: CloudHost): void;
  start?(host: CloudHost, hooks: HostBootHooks): Promise<HostBoot>;
  /** The machine runs but its OS is hung (EC2's instance status check failing): since when, null when the provider does not say. Undefined while it is not. */
  impaired?(host: CloudHost): { since: number | null } | undefined;
  /** Restart the OS of a running machine, keeping its disk. */
  reboot?(host: CloudHost): void;
  /** Who asked for an automatic reboot, one record per asker, kept where every machine that can reboot the host reads them (hosts/autoReboot.ts). */
  readonly rebootClaims?: {
    read(host: CloudHost): Record<string, string>;
    write(host: CloudHost, id: string, record: string): void;
    remove(host: CloudHost, ids: string[]): void;
  };
  /** What the host's firewall may have to do with an SSH timeout, for the person reading it. Undefined when nothing does. */
  sshBlock?(host: CloudHost): Promise<string | undefined>;
  /** Let `publicKey` log in as the host's user for the next minute, without
   *  holding the key the host was launched with (EC2 Instance Connect). */
  grantKey?(host: CloudHost, publicKey: string): void;
}
