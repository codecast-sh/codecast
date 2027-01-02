// Existing runs keeping their flow version when the repo's change.cast changes (ct-118161):
// Tests both:
// 1. A run started from repoFlowAtDefault's SHA-scoped flow copy (normal `cast flow run change`):
//    keeps its old graph (drive -> merged) while running AND when a failed run is resumed after
//    the checkout's `.codecast/flows/change.cast` moves to `drive -> deploy -> live`.
// 2. A run whose origin points directly to the checkout file (e.g. local flow edits / checkout origin):
//    when the file changes on disk on the same device, BOTH resume=true AND sourceGraph (when wf.source
//    is present) re-read the checkout file on disk!
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { daemonRunGraph } from "./daemonGraph";
import { graphEdgesPayload, graphNodesPayload } from "./graphPayload";
import { parseWorkflowFile } from "./parser";

const OLD_CHANGE = `digraph change {
  graph [label="Change"]
  start [shape=Mdiamond]
  drive [label="Drive", prompt="Drive old."]
  merged [shape=Msquare, label="Merged"]
  stopped [shape=Msquare, label="Not merged", stop="$stop_reason"]
  start -> drive
  drive -> merged [condition="outcome = success"]
  drive -> stopped
}`;

const NEW_CHANGE = `digraph change {
  graph [label="Change"]
  start [shape=Mdiamond]
  drive [label="Drive", prompt="Drive new."]
  deploy_wait [label="Go live", shape=parallelogram, script="echo live"]
  live [shape=Msquare, label="Live", keep_subject=true]
  notlive [shape=Msquare, label="Not live", stop="$stop_reason"]
  stopped [shape=Msquare, label="Not merged", stop="$stop_reason"]
  start -> drive
  drive -> deploy_wait [condition="outcome = success"]
  drive -> stopped
  deploy_wait -> live [condition="outcome = success"]
  deploy_wait -> notlive
}`;

describe("existing runs when change.cast moves from drive->merged to drive->deploy->live", () => {
  test("run started from an immutable SHA-scoped flow copy keeps the old version while running and on resume", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flow-pin-copy-"));
    try {
      const checkout = path.join(tmp, "repo");
      const oldCopy = path.join(tmp, "cache-oldsha");
      fs.mkdirSync(path.join(checkout, ".codecast/flows"), { recursive: true });
      fs.mkdirSync(path.join(oldCopy, ".codecast/flows"), { recursive: true });
      fs.writeFileSync(path.join(oldCopy, ".codecast/flows/change.cast"), OLD_CHANGE);
      // Checkout moves on to NEW_CHANGE after the run already started.
      fs.writeFileSync(path.join(checkout, ".codecast/flows/change.cast"), NEW_CHANGE);

      const oldGraph = parseWorkflowFile(path.join(oldCopy, ".codecast/flows/change.cast"));
      const wf = {
        name: "change",
        source: OLD_CHANGE,
        nodes: graphNodesPayload(oldGraph),
        edges: graphEdgesPayload(oldGraph),
        origin: { device_id: "dev-a", root: oldCopy, file: ".codecast/flows/change.cast" },
      };

      // Running run keeps old version.
      const running = daemonRunGraph({ workflow_name: "change", project_path: checkout, current_node_id: "drive" }, wf, checkout, "dev-a", false);
      expect(running.graph?.nodes.has("merged")).toBe(true);
      expect(running.graph?.nodes.has("deploy_wait")).toBe(false);

      // Failed run resumed (resume=true, fresh_branch=true from resumeRunAt) STILL keeps old version because origin.root is the SHA copy.
      const resumed = daemonRunGraph({ workflow_name: "change", project_path: checkout, fresh_branch: true, current_node_id: "drive" }, wf, checkout, "dev-a", true);
      expect(resumed.graph?.nodes.has("merged")).toBe(true);
      expect(resumed.graph?.nodes.has("deploy_wait")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("run whose origin is the live checkout (not a SHA copy) picks up the new file on resume when fresh_branch=true or on disk", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flow-pin-live-"));
    try {
      const checkout = path.join(tmp, "repo");
      fs.mkdirSync(path.join(checkout, ".codecast/flows"), { recursive: true });
      fs.writeFileSync(path.join(checkout, ".codecast/flows/change.cast"), OLD_CHANGE);
      const oldGraph = parseWorkflowFile(path.join(checkout, ".codecast/flows/change.cast"));
      const wf = {
        name: "change",
        source: OLD_CHANGE,
        nodes: graphNodesPayload(oldGraph),
        edges: graphEdgesPayload(oldGraph),
        origin: { device_id: "dev-a", root: checkout, file: ".codecast/flows/change.cast" },
      };

      // Flow file in the checkout changes while the run is in flight / failed.
      fs.writeFileSync(path.join(checkout, ".codecast/flows/change.cast"), NEW_CHANGE);

      // On the SAME machine: resume=true (and even resume=false via sourceGraph!) reads the new file on disk.
      const resumedSame = daemonRunGraph({ workflow_name: "change", project_path: checkout, fresh_branch: true, current_node_id: "drive" }, wf, checkout, "dev-a", true);
      expect(resumedSame.graph?.nodes.has("deploy_wait")).toBe(true);
      expect(resumedSame.graph?.nodes.has("merged")).toBe(false);

      // On ANOTHER machine (dev-b): cannot read dev-a's disk path, so it keeps the pushed OLD_CHANGE source.
      const resumedOther = daemonRunGraph({ workflow_name: "change", project_path: checkout, fresh_branch: true, current_node_id: "drive" }, wf, checkout, "dev-b", true);
      expect(resumedOther.graph?.nodes.has("merged")).toBe(true);
      expect(resumedOther.graph?.nodes.has("deploy_wait")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
