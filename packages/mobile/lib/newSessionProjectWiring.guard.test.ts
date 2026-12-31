import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The new-session sheet is too heavy to mount in a unit test, so the order its
// folder is chosen in is held at the source: a folder picked in the sheet, the
// priority's, the one project the inbox is filtered to, the saved default, the
// list. What each step resolves to is tested where it lives
// (web store/__tests__/resolveComposeProjectPath.test, lib/sessionMachines.test).
const flat = readFileSync(`${import.meta.dir}/../components/session/NewSessionSheet.tsx`, "utf8").replace(/\s+/g, " ");

test("the sheet opens on the filtered project, under an explicit folder and over the saved default", () => {
  expect(flat).toContain("const filterPath = useInboxStore(filteredProjectPath);");
  expect(flat).toContain("pathPick === null && !startPath ? routeFilteredProject(rawDevices, recentProjects, filterPath,");
  expect(flat).toContain("const projectPath = pathPick ?? startPath ?? filterRoute?.path ?? (findingFolder ? \"\" : savedProject ?? fittingProject?.path ?? \"\")");
});

test("the create files the session in the filtered project, unless it starts on a priority or task", () => {
  expect(flat).toContain("inheritFilter: start || task ? undefined : {}, create,");
  expect(flat).toContain("const projectId = inheritedProjectOf(now, now.sessions[stubId]);");
  expect(flat).toContain("...(projectId ? { project_id: projectId } : {}),");
});

test("the projects the inbox names are fed whichever workspace is open, so a filter to one has its folder", () => {
  const feeders = readFileSync(`${import.meta.dir}/../hooks/useSyncWorkspaceData.ts`, "utf8");
  expect(feeders).toContain("\n  useSyncNamedProjects();\n");
});

test("Start waits while the filtered project is looked up, and a picked folder ends the wait", () => {
  const sheet = readFileSync(`${import.meta.dir}/../components/session/NewSessionSheet.tsx`, "utf8");
  expect(sheet).toContain("(pathPick === null && !hosted && !start && !task ? filteredProjectId(s) : null)");
  expect(sheet).toContain("const findingFolder = !useProjectLookup(filterProjectId) && !!filterProjectId;");
  expect(sheet).toContain("canSend={!images.attaching && !missingAgent && !findingFolder && (!orchestrates || !!field.value.trim() || images.attached)}");
  expect(sheet).toContain("onSend={images.attaching || missingAgent || findingFolder ? () => {} : handleSubmit}");
});

test("the machine row moves with the filtered project", () => {
  expect(flat).toContain("filterRoute?.moved ? filterRoute.deviceId : intendedMachineId(");
});

test("a priority's orchestrator hides the agent row, never the reason Send waits", () => {
  expect(flat).toContain("{onlyHosted || orchestrates ? null : agentChipsEl} {missingAgent ? <RNText style={modalStyles.errorText}>{missingAgent}</RNText> : null} {orchestrates ? null : (<>");
});
