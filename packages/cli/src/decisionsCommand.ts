/** `cast decisions`: record, list, search, show and delete the workspace's decisions. */

import * as path from "path";
import type { Command } from "commander";
import type { Config } from "./config/types.js";
import { cliFetch, cliFetchRead } from "./cliHttp.js";
import { countOption, unknownActionError } from "./argChecks.js";
import { stdinText } from "./sendBody.js";
import { cliErrorMessage } from "@codecast/shared/contracts";

export type DecisionsCommandDeps = {
  readConfig: () => Config | null;
  cwd: () => string;
  ownSessionId: (root: string) => string | null;
};

export function registerDecisionsCommand(program: Command, deps: DecisionsCommandDeps): void {
  program
    .command("decisions")
    .description(
      "Track and retrieve architectural decisions\n\n" +
      "Examples:\n" +
      "  cast decisions                            # list recent decisions\n" +
      "  cast decisions --project .                # current project only\n" +
      "  cast decisions --search \"database\"        # search decisions\n" +
      "  cast decisions --tags db,arch             # filter by tags\n" +
      "  cast decisions add \"Use Convex\" --reason \"Better TypeScript\"  # add decision\n" +
      "  cast decisions add \"Cursor pagination\" --reason \"Better for realtime\" --tags api,perf\n" +
      "  cast decisions add \"Breadth gets 20% of buy budget\" --reason \"...\" --files outreach/engine/,outreach/CLAUDE.md\n" +
      "  cast decisions add \"Breadth gets 30%\" --reason \"...\" --supersedes qd776aw   # reverse an earlier one\n" +
      "  cast decisions --touching main...HEAD    # decisions a change could break: the paths it changes and the sessions that wrote the lines it changes\n" +
      "  cast decisions --touching                # the same for uncommitted work\n" +
      "  cast decisions show qd7c4py               # one decision by the id the list prints as [decision qd7c4py]\n" +
      "  cast decisions delete qd7c4py             # delete one by that id\n\n" +
      "These are recorded architecture decisions. They are not cast decide's sd-N cards, which are questions put to a person."
    )
    .argument("[action]", "Action: add, show, search, delete, or list (the default)")
    .argument("[title-or-id]", "Title for add; words for search; for show and delete, the id the list prints as [decision <id>]")
    .option("--touching [range]", "List the standing decisions a change bears on: a git range (main...HEAD), a ref, or nothing for uncommitted work")
    .option("--files <paths>", "With add: comma-separated files or directories (dir/) the decision governs")
    .option("--supersedes <id>", "With add: the decision this one reverses; it stops binding")
    .option("--project <path>", "Filter by project path (use . for current)")
    .option("--search <query>", "Search decisions by title")
    .option("--tags <tags>", "Comma-separated tags: filters the list, or tags a decision with add")
    .option("--reason <text>", stdinText("Rationale for the decision (required for add)"))
    .option("-n, --limit <n>", "Number of results", countOption, 20)
    .option("-p, --page <n>", "Page number", countOption, 1)
    .option("--json", "Listing: machine-readable output (the raw result)")
    .action(async (action, titleOrId, options) => {
      const config = deps.readConfig();
      if (!config?.auth_token || !config?.convex_url) {
        console.error("Not authenticated. Run: cast auth");
        process.exit(1);
      }

      const siteUrl = config.convex_url.replace(".cloud", ".site");
      if (action === "list") action = undefined;
      const unknown = unknownActionError("decisions", action, ["add", "show", "search", "delete", "list"]);
      if (unknown) {
        console.error(unknown);
        process.exit(1);
      }
      const decisionById = async (id: string) => {
        const found = await (await cliFetchRead(`${siteUrl}/cli/decisions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ api_token: config.auth_token, id }),
        })).json();
        if (found.error) {
          console.error(`Error: ${cliErrorMessage(found.error)}`);
          process.exit(1);
        }
        // A server that does not know the id argument answers with its latest rows: never take one of those for this id.
        const hit = (found.decisions ?? []).find((d: { id: string }) => String(d.id).startsWith(id));
        if (!hit) {
          console.error(`Error: No decision ${id} you can read`);
          process.exit(1);
        }
        return hit;
      };

      if (action === "show") {
        if (!titleOrId) {
          console.error("Usage: cast decisions show <decision-id>");
          process.exit(1);
        }
        try {
          const result = { decisions: [await decisionById(titleOrId)], count: 1 };
          if (options.json) { console.log(JSON.stringify(result)); return; }
          const { formatDecisionsResults } = await import("./formatKnowledge.js");
          console.log(formatDecisionsResults(result));
        } catch (error) {
          console.error("Show failed:", error instanceof Error ? error.message : error);
          process.exit(1);
        }
        return;
      }

      if (action === "search") {
        if (!titleOrId) {
          console.error("Usage: cast decisions search \"<words>\"");
          process.exit(1);
        }
        options.search = titleOrId;
      }

      if (action === "add") {
        if (!titleOrId) {
          console.error("Usage: cast decisions add \"Title\" --reason \"Why\"");
          process.exit(1);
        }
        if (!options.reason) {
          console.error("Error: --reason is required: cast decisions add \"Title\" --reason \"Why\" [--tags a,b]");
          process.exit(1);
        }

        const tags = options.tags ? options.tags.split(",").map((t: string) => t.trim()) : undefined;
        // Where it was decided and what it governs, stamped at write time: the
        // calling session, the repo, and the given paths made repo-relative.
        const { gitRepoContext } = await import("./decisionsTouching.js");
        const repo = gitRepoContext(deps.cwd());
        const files = options.files
          ? String(options.files).split(",").map((f: string) => f.trim()).filter(Boolean)
              .map((f: string) => repo ? path.relative(repo.root, path.resolve(deps.cwd(), f)) + (f.endsWith("/") ? "/" : "") : f)
          : undefined;

        try {
          const response = await cliFetch(`${siteUrl}/cli/decisions/add`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              api_token: config.auth_token,
              title: titleOrId,
              rationale: options.reason,
              tags,
              files,
              supersedes: options.supersedes,
              git_remote: repo?.gitRemote ?? undefined,
              session_id: deps.ownSessionId(repo?.root ?? deps.cwd()) ?? undefined,
              project_path: options.project === "." ? process.cwd() : options.project,
            }),
          });

          const result = await response.json();

          if (result.error) {
            console.error(`Error: ${cliErrorMessage(result.error)}`);
            process.exit(1);
          }

          console.log(`Decision recorded: ${titleOrId}${result.id ? ` [decision ${String(result.id).slice(0, 7)}]` : ""}`);
          if (tags) {
            console.log(`Tags: ${tags.join(", ")}`);
          }
        } catch (error) {
          console.error("Add failed:", error instanceof Error ? error.message : error);
          process.exit(1);
        }
        return;
      }

      if (action === "delete") {
        if (!titleOrId) {
          console.error("Usage: cast decisions delete <decision-id>");
          process.exit(1);
        }

        try {
          // The list prints a 7-character id; the server deletes by the full one.
          const decisionId: string = titleOrId.length < 32 ? (await decisionById(titleOrId)).id : titleOrId;
          const response = await cliFetch(`${siteUrl}/cli/decisions/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              api_token: config.auth_token,
              decision_id: decisionId,
            }),
          });

          const result = await response.json();

          if (result.error) {
            console.error(`Error: ${cliErrorMessage(result.error)}`);
            process.exit(1);
          }

          console.log(`Decision deleted: ${titleOrId}`);
        } catch (error) {
          console.error("Delete failed:", error instanceof Error ? error.message : error);
          process.exit(1);
        }
        return;
      }

      const limit: number = options.limit;
      const page: number = options.page;
      const offset = (page - 1) * limit;
      const tags = options.tags ? options.tags.split(",").map((t: string) => t.trim()) : undefined;
      const projectPath = options.project === "." ? process.cwd() : options.project;
      let touching: { git_remote?: string; files: string[]; conversation_ids: string[] } | undefined;
      let touchingCommits: Array<{ sha: string; session?: string }> = [];
      if (options.touching !== undefined) {
        const { changeEvidence } = await import("./decisionsTouching.js");
        try {
          const ev = changeEvidence(deps.cwd(), options.touching === true ? undefined : String(options.touching));
          touching = { git_remote: ev.gitRemote ?? undefined, files: ev.files, conversation_ids: ev.conversationIds };
          touchingCommits = ev.commits;
        } catch (error) {
          console.error(`Error: --touching needs a git repository and a valid range: ${error instanceof Error ? error.message : error}`);
          process.exit(1);
        }
      }

      try {
        const response = await cliFetchRead(`${siteUrl}/cli/decisions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_token: config.auth_token,
            touching,
            project_path: projectPath,
            tags,
            search: options.search,
            limit,
            offset,
          }),
        });

        const result = await response.json();

        if (result.error) {
          console.error(`Error: ${cliErrorMessage(result.error)}`);
          process.exit(1);
        }

        if (options.json) { console.log(JSON.stringify(result)); return; }
        const { formatDecisionsResults, formatTouchingResults } = await import("./formatKnowledge.js");
        if (!touching) { console.log(formatDecisionsResults(result)); return; }
        const { touchingPriorityLines } = await import("./historyPriorities.js");
        console.log(formatTouchingResults(result, await touchingPriorityLines(touchingCommits, config)));
      } catch (error) {
        console.error("Decisions failed:", error instanceof Error ? error.message : error);
        process.exit(1);
      }
    });
}
