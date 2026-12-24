import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildBootGraph } from '../../cli/src/bench/bootGraph';

// The Tracker filter on the phone is wired through the Tasks screen, the row
// and the app-wide feeders. Each line below is one place where a slip leaves
// the list quietly wrong: rows that do not repaint, a filter that never reaches
// the list, a sheet row shown to a workspace with no tracker.
const mobileRoot = path.resolve(import.meta.dir, '..');
const repoRoot = path.resolve(mobileRoot, '../..');
const read = (rel: string) => fs.readFileSync(path.join(mobileRoot, rel), 'utf8');
const screen = read('app/(tabs)/tasks.tsx');

describe('the Tasks screen', () => {
  test('keeps only the rows the tracker pick keeps, after every other filter', () => {
    expect(screen).toMatch(/const filteredTasks = useMemo\(\(\) => tasksForTracker\(beforeTracker, trackerPick\.filter, trackerPick\.scope\)/);
  });

  test("counts a tracker over the rows on screen the other filters leave, and lets a row's mark follow the rows shown", () => {
    expect(screen).toMatch(/useTrackerMenu\(\{\s*rows: tasksList, counted: countedTasks, shown: shownTasks,/);
    expect(screen).toContain('const heldBack = groupBy === "status" && !showDone ? TERMINAL_STATUSES : NONE_HELD_BACK;');
    expect(screen).toContain('rowsOnScreen(beforeTracker, heldBack)');
    expect(screen).toContain('rowsOnScreen(filteredTasks, heldBack)');
  });

  test('hands the rows the mark decision, and repaints them when it changes', () => {
    expect(screen).toContain('trackerMark={tracker.marks}');
    expect(screen).toMatch(/\[router, updateTask, viewNesting, familyIndex, tasks, showDone, tracker\.marks\]/);
  });

  test('offers the Tracker row only while the workspace uses a tracker', () => {
    expect(screen).toMatch(/\.\.\.\(tracker\.offered \? \[\{ label: `Tracker: /);
    expect(screen).toMatch(/o\.key !== "tracker" \|\| tracker\.offered \|\| groupBy === "tracker"/);
  });

  test('puts the pick in the chip row, where one press clears it', () => {
    expect(screen).toMatch(/if \(tracker\.chip\) list\.push\(\{ key: "tracker", label: tracker\.chip, clear: \(\) => setTrackerPick\(\{ filter: "", scope: "" \}\) \}\)/);
  });

  test('groups by tracker in the shared order, with the tracker named in the header', () => {
    expect(screen).toContain('else if (groupBy === "tracker") key = trackerGroupKey(t);');
    expect(screen).toContain('trackerGroupOrder(Object.keys(groupedTasks))');
    expect(screen).toMatch(/<TrackerMark id=\{groupKey\} size=\{ROW_MARK\} silent \/>/);
  });

  test('tells an empty list from an unfiltered one by every active filter', () => {
    expect(screen).toContain('searchQuery || activeFilters.length > 0 ? "Try a different filter"');
  });
});

describe('the row', () => {
  const row = read('components/TaskItem.tsx');

  test('draws the mark only when the list asked for it', () => {
    expect(row).toMatch(/\{trackerMark && <RNView style=\{styles\.trackerMark\}><TrackerMark id=\{trackerOf\(task\)\}/);
  });
});

describe('the feeders', () => {
  test('mount the connected sources app-wide, so the tab opens on them', () => {
    expect(read('hooks/useSyncWorkspaceData.ts')).toMatch(/^\s*useSyncIssueSyncSources\(\);/m);
  });
});

// The rules are web's own files. They stay readable on the phone only while
// they import nothing with a hook, a store or a browser API.
for (const platform of ['ios', 'android'] as const) {
  test(`the tracker rules reach the ${platform} bundle without web's integrations page code`, () => {
    const alias = (spec: string) => {
      if (spec.startsWith('@/')) return mobileRoot + '/' + spec.slice(2);
      if (spec.startsWith('@codecast/web/')) return path.join(repoRoot, 'packages/web') + '/' + spec.slice('@codecast/web/'.length);
      if (spec.startsWith('@codecast/convex/')) return path.join(repoRoot, 'packages/convex') + '/' + spec.slice('@codecast/convex/'.length);
      return null;
    };
    const graph = buildBootGraph(
      [path.join(mobileRoot, 'lib/taskTrackerView.ts')], repoRoot, { calls: true, platforms: [platform, 'native'], alias },
    );
    const files = [...graph.nodes.keys()].map((f) => path.relative(repoRoot, f));
    expect(files).toContain('packages/web/lib/trackerLook.ts');
    expect(files.filter((f) => /web\/lib\/integrations\.ts|web\/components\/tasks\/TrackerIcon|web\/components\/Logo/.test(f))).toEqual([]);
    expect([...graph.externals].filter((e) => /^(convex|lucide-react|next)(\/|$)/.test(e))).toEqual([]);
  });
}
