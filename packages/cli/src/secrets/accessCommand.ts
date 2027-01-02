// `cast vault access`, `restrict` and `admins-only`: who can use a secret, and
// what a team admin closes from here (docs/architecture/vault.md, Who changes
// what). What they print is access.ts; command.ts registers them and hands over
// the helpers every vault verb shares.
import type { Command } from "commander";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fmt } from "../colors.js";
import { JSON_OPTION, emit, fail } from "../externalDataCli.js";
import { accessJson, formatAccess, formatAdminsOnly, restrictedAccess, teamPeople, type AdminsOnlyPreview } from "./access.js";
import type { WorkspacePick } from "./command.js";

type TeamOption = readonly [flag: string, description: string];
export type VerbHelpers = {
  helpText: (cmd: Command, summary: string, rest?: string) => Command;
  pinRef: (deps: PublishDeps, ref: string, o: WorkspacePick) => Promise<string>;
  scopeOf: (deps: PublishDeps, s: SecretMeta) => Promise<string>;
  writeWhere: (deps: PublishDeps, team: string | undefined) => Promise<{ body: { team_id: string } | { personal: true }; label: string }>;
  confirmed: (o: { yes?: boolean }, ask: string, refusal: string) => Promise<boolean>;
  READ_TEAM_OPTION: TeamOption;
  WRITE_TEAM_OPTION: TeamOption;
  PERSONAL_OPTION: TeamOption;
};

export function registerAccessVerbs(vault: Command, deps: PublishDeps, shared: VerbHelpers): void {
  const { helpText, pinRef, scopeOf, READ_TEAM_OPTION, WRITE_TEAM_OPTION, PERSONAL_OPTION } = shared;

  helpText(vault.command("access"), "Who can use a secret and who manages it; a locked one says how to ask",
    "\n\nRestrict a new secret with --only on add or request. A team admin restricts one still open to the team with cast vault restrict. After that, only a person changes who can use it, on the Vault page.\n\nExample: cast vault access prod-db")
    .argument("<name>", "Name or sec-N")
    .option(...READ_TEAM_OPTION)
    .option(...PERSONAL_OPTION)
    .option(...JSON_OPTION)
    .action(async (name: string, o: WorkspacePick & { json?: boolean }) => {
      const ref = await pinRef(deps, name, o);
      const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
      if (o.json) return emit(true, accessJson(meta), () => "");
      console.log(formatAccess(meta, await scopeOf(deps, meta)));
    });

  helpText(vault.command("restrict"), "Close a secret still open to the team to its admins and the people you name",
    ". Team admins only. Asks on a terminal; pass --yes otherwise. It never opens one: a secret already restricted is changed by a person, on the Vault page\n\nExample: cast vault restrict prod-db --manage @ana --use @raj --yes")
    .argument("<name>", "Name or sec-N")
    .option("--use <people>", "Who keeps using it: @handles or names, comma separated")
    .option("--manage <people>", "Who keeps managing it, besides the admins")
    .option("--yes", "Restrict without asking")
    .option(...READ_TEAM_OPTION)
    .option(...JSON_OPTION)
    .action(restrictAction(deps, shared));

  helpText(vault.command("admins-only"), "Close every secret still open to the team to its admins, and new ones too",
    ". Shows what would change; --yes turns it on. Team admins only. One that is already restricted keeps its people. A person turns it off, in Settings > Vault access\n\nExample: cast vault admins-only --team Acme --yes")
    .option("--yes", "Turn it on, or resume a closing that stopped")
    .option(...WRITE_TEAM_OPTION)
    .option(...JSON_OPTION)
    .action(adminsOnlyAction(deps, shared));
}

function restrictAction(deps: PublishDeps, { pinRef, scopeOf, confirmed }: VerbHelpers) {
  return async (name: string, o: WorkspacePick & { use?: string; manage?: string; yes?: boolean; json?: boolean }) => {
    const ref = await pinRef(deps, name, o);
    const meta: SecretMeta = await apiPost(deps, "/cli/vault/show", { ref }, { read: true });
    const scope = await scopeOf(deps, meta);
    if (!meta.workspace.startsWith("team:")) fail(`${meta.name} is personal: it is yours alone`);
    const res = restrictedAccess(o, await teamPeople(deps, meta.workspace.slice("team:".length)), scope);
    if ("error" in res) fail(res.error);
    const what = `${meta.short_id} ${meta.name} in ${scope} to ${res.who}`;
    if (!(await confirmed(o, `Restrict ${what}?`, `This restricts ${what}, and everyone else loses it. Re-run with --yes`))) return console.log("Kept");
    const done = await apiPost(deps, "/cli/vault/restrict", { ref: meta.short_id, access: res.access });
    emit(o.json, done, () => `${fmt.success("restricted")} ${fmt.id(done.short_id)} ${done.name} to ${res.who}`);
  };
}

function adminsOnlyAction(deps: PublishDeps, { writeWhere }: VerbHelpers) {
  return async (o: { team?: string; yes?: boolean; json?: boolean }) => {
    const where = await writeWhere(deps, o.team);
    if (!("team_id" in where.body)) fail("Admins only is a team's: name one with --team");
    const { team_id } = where.body;
    const look = async (): Promise<AdminsOnlyPreview> =>
      (await apiPost(deps, "/cli/vault/admins-only-preview", { team_id }, { read: true })) ?? fail(`Only ${where.label}'s admins see or change this`);
    const before = await look();
    if (!o.yes || (before.on && !before.closing?.stopped)) {
      return emit(o.json, before, () => formatAdminsOnly(before, where.label) + (before.on ? "" : "\nTurn it on by running this again with --yes"));
    }
    await apiPost(deps, "/cli/vault/admins-only", { team_id, on: true });
    const after = await look();
    emit(o.json, after, () => formatAdminsOnly(after, where.label));
  };
}
