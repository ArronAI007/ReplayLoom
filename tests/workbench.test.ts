import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@replayloom/artifact-store";
import { normalizeTaskInput, type TaskInput } from "@replayloom/contracts";
import type { TaskContract, VerificationReport } from "@replayloom/core";
import { SandboxUnavailableError, type Sandbox } from "@replayloom/sandbox";
import { WorkbenchStore } from "@replayloom/task-runtime";
import { executeRun } from "../apps/worker/src/runner.ts";
import { makeGitRepo, readFile } from "./helpers";

const APP_FIX_SCRIPT =
  "const fs=require('fs');fs.writeFileSync('app.txt','new\\n');fs.writeFileSync('added.txt','ok');";

const APP_CHECK = ["node", "-e", "const fs=require('fs');process.exit(fs.readFileSync('app.txt','utf8').trim()==='new'?0:1)"];

let dataDir: string;
let store: WorkbenchStore;
let artifactStore: ArtifactStore;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-data-"));
  process.env.WORKBENCH_DATA_DIR = dataDir;
  store = new WorkbenchStore(path.join(dataDir, "workbench.sqlite"));
  artifactStore = new ArtifactStore(path.join(dataDir, "artifacts"));
});

afterEach(() => {
  store.close();
  delete process.env.WORKBENCH_DATA_DIR;
});

function contractFrom(input: TaskInput): TaskContract {
  const result = normalizeTaskInput(input);
  if (!result.ok || !result.contract) {
    throw new Error(`invalid test task: ${result.errors.join("; ")}`);
  }
  return result.contract;
}

async function runTask(contract: TaskContract, agentOverride?: TaskContract["agent"]) {
  const { task, run } = store.createTask(contract, agentOverride);
  const finished = await executeRun(run, { store, artifactStore, log: () => {} });
  const detail = store.getRunDetail(finished.id)!;
  return { task, run: finished, detail, report: detail.verificationReport as VerificationReport | null };
}

describe("workbench MVP flow", () => {
  it("PASS: agent changes pass acceptance + hidden tests, policy and evidence are recorded", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      title: "fix app",
      goal: "Update app.txt to new and add added.txt",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: ["node", "-e", APP_FIX_SCRIPT, "{prompt}"],
      },
      allowedPaths: ["app.txt", "added.txt"],
      acceptance: {
        commands: [{ name: "app-check", command: APP_CHECK }],
        hiddenTests: [
          {
            name: "hidden",
            files: [
              {
                path: "tests/hidden.test.mjs",
                content:
                  "import fs from 'node:fs'; import assert from 'node:assert'; assert.strictEqual(fs.readFileSync('app.txt','utf8').trim(),'new');",
              },
            ],
            commands: [
              { name: "hidden-test", command: ["node", "--test", "tests/hidden.test.mjs"] },
            ],
          },
        ],
        repeat: 2,
      },
      limits: { timeoutSec: 30 },
    });

    const { run, detail, report } = await runTask(contract);
    expect(run.status).toBe("passed");
    expect(run.verdict).toBe("PASS");
    expect(report).not.toBeNull();
    expect(report!.verdict).toBe("PASS");
    expect(report!.patchApplied).toBe(true);
    expect(report!.changedPaths.sort()).toEqual(["added.txt", "app.txt"]);
    expect(report!.policy.passed).toBe(true);
    expect(report!.checks).toHaveLength(2);
    expect(report!.checks.every((c) => c.status === "pass" && c.stable && c.repeats.length === 2)).toBe(true);
    expect(report!.hiddenTests[0].files[0].path).toBe("tests/hidden.test.mjs");
    expect(report!.hiddenTests[0].files[0].sha256).toHaveLength(64);

    const names = detail.artifacts.map((a) => a.name);
    for (const expected of [
      "patch.diff",
      "prompt.md",
      "agent-stdout.log",
      "agent-stderr.log",
      "verification-report.json",
      "environment.json",
      "replay.sh",
      "evidence-bundle.json",
      "hidden-tests.json",
    ]) {
      expect(names).toContain(expected);
    }
    expect(names.some((n) => n.startsWith("verify-") && n.endsWith(".log"))).toBe(true);

    // All recorded hashes resolve in the content-addressed store.
    for (const artifact of detail.artifacts) {
      expect(artifactStore.has(artifact.sha256)).toBe(true);
      expect(artifactStore.get(artifact.sha256).length).toBe(artifact.size);
    }
    const patch = detail.artifacts.find((a) => a.name === "patch.diff")!;
    expect(artifactStore.getText(patch.sha256)).toContain("diff --git");
    const reportArt = detail.artifacts.find((a) => a.name === "verification-report.json")!;
    expect(JSON.parse(artifactStore.getText(reportArt.sha256)).verdict).toBe("PASS");

    const bundleArt = detail.artifacts.find((a) => a.name === "evidence-bundle.json")!;
    const bundle = JSON.parse(artifactStore.getText(bundleArt.sha256));
    expect(bundle.verdict).toBe("PASS");
    expect(bundle.taskContractHash).toHaveLength(64);
    expect(bundle.artifacts.some((a: { name: string }) => a.name === "patch.diff")).toBe(true);

    const replay = artifactStore.getText(detail.artifacts.find((a) => a.name === "replay.sh")!.sha256);
    expect(replay).toContain(base);
    expect(replay).toContain("patch.diff");
    expect(replay).toContain("hidden.test.mjs");

    // Evidence covers agent, policy, checks, stability, hidden tests, verdict, environment.
    const kinds = detail.evidence.map((e) => e.kind);
    for (const kind of ["agent", "policy", "check", "stability", "hidden-test", "verdict", "environment"]) {
      expect(kinds).toContain(kind);
    }
    expect(detail.evidence.filter((e) => e.kind === "check").every((e) => e.status === "pass")).toBe(true);
    expect(detail.evidence.find((e) => e.kind === "verdict")!.status).toBe("pass");

    // Hidden tests never leak into the agent workspace / source repo, and source repo stays clean.
    expect(fs.existsSync(path.join(repo, "tests", "hidden.test.mjs"))).toBe(false);
    expect(readFile(path.join(repo, "app.txt"))).toBe("old\n");
    const agentPrompt = artifactStore.getText(detail.artifacts.find((a) => a.name === "prompt.md")!.sha256);
    expect(agentPrompt).toContain("Update app.txt to new");
    expect(agentPrompt).not.toContain("hidden.test.mjs");
  });

  it("FAIL: deterministic check failure produces FAIL and unfinished evidence", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Make app.txt new",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: ["node", "-e", "const fs=require('fs');fs.writeFileSync('app.txt','bad\\n');", "{prompt}"],
      },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 2 },
      limits: { timeoutSec: 30 },
    });
    const { run, detail, report } = await runTask(contract);
    expect(run.status).toBe("failed");
    expect(run.verdict).toBe("FAIL");
    expect(report!.verdict).toBe("FAIL");
    expect(report!.checks[0].status).toBe("fail");
    expect(report!.checks[0].stable).toBe(true);
    expect(run.summary?.verdictReasons.join(" ")).toContain("app-check");
    const failedCheck = detail.evidence.find((e) => e.kind === "check" && e.name === "app-check");
    expect(failedCheck?.status).toBe("fail");
    expect(failedCheck?.artifactSha256).toBeTruthy();
  });

  it("REJECTED: changing paths outside allowedPaths blocks even passing tests", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Touch file outside allowed paths",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: [
          "node",
          "-e",
          "const fs=require('fs');fs.writeFileSync('app.txt','new\\n');fs.writeFileSync('forbidden.txt','x');",
          "{prompt}",
        ],
      },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 1 },
      limits: { timeoutSec: 30 },
    });
    const { run, detail, report } = await runTask(contract);
    expect(run.verdict).toBe("REJECTED");
    expect(report!.verdict).toBe("REJECTED");
    expect(report!.policy.passed).toBe(false);
    expect(report!.policy.violations.map((v) => v.path)).toEqual(["forbidden.txt"]);
    // Deterministic check itself passed and is still reported.
    expect(report!.checks[0].status).toBe("pass");
    const policyEvidence = detail.evidence.find((e) => e.kind === "policy");
    expect(policyEvidence?.status).toBe("rejected");
  });

  it("REJECTED: modifying protected hidden-test path is detected", async () => {
    const { repo, base } = makeGitRepo({
      "app.txt": "old\n",
      "tests/hidden.test.mjs": "old hidden test\n",
    });
    const contract = contractFrom({
      goal: "Try to rewrite hidden tests while changing app",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: [
          "node",
          "-e",
          "const fs=require('fs');fs.writeFileSync('app.txt','new\\n');fs.writeFileSync('tests/hidden.test.mjs','tampered\\n');",
          "{prompt}",
        ],
      },
      allowedPaths: ["**"],
      acceptance: {
        commands: [],
        hiddenTests: [
          {
            name: "hidden",
            files: [
              {
                path: "tests/hidden.test.mjs",
                content:
                  "import fs from 'node:fs'; import assert from 'node:assert'; assert.strictEqual(fs.readFileSync('app.txt','utf8').trim(),'new');",
              },
            ],
            commands: [{ name: "hidden-test", command: ["node", "tests/hidden.test.mjs"] }],
          },
        ],
        repeat: 1,
      },
      limits: { timeoutSec: 30 },
    });
    const { run, report } = await runTask(contract);
    expect(run.verdict).toBe("REJECTED");
    expect(report!.policy.violations[0].rule).toBe("protected");
    expect(report!.checks[0].status).toBe("pass");
  });

  it("UNKNOWN: flaky checks are reported as unstable", async () => {
    const { repo, base } = makeGitRepo();
    const flaky =
      "const fs=require('fs');if(fs.existsSync('.flaky_marker'))process.exit(1);fs.writeFileSync('.flaky_marker','1');";
    const contract = contractFrom({
      goal: "Flaky check detection",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: ["node", "-e", "const fs=require('fs');fs.writeFileSync('app.txt','new\\n');", "{prompt}"],
      },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "flaky-check", command: ["node", "-e", flaky] }], repeat: 2 },
      limits: { timeoutSec: 30 },
    });
    const { run, detail, report } = await runTask(contract);
    expect(run.verdict).toBe("UNKNOWN");
    expect(report!.verdict).toBe("UNKNOWN");
    expect(report!.checks[0].status).toBe("unknown");
    expect(report!.checks[0].stable).toBe(false);
    expect(detail.evidence.find((e) => e.kind === "stability")?.status).toBe("unknown");
  });

  it("FAIL: agent non-zero exit skips verification but preserves partial patch evidence", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Agent crashes midway",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: [
          "node",
          "-e",
          "const fs=require('fs');fs.writeFileSync('app.txt','partial\\n');console.error('boom');process.exit(2);",
          "{prompt}",
        ],
      },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 1 },
      limits: { timeoutSec: 30 },
    });
    const { run, detail, report } = await runTask(contract);
    expect(run.verdict).toBe("FAIL");
    expect(report!.patchApplied).toBe(false);
    expect(report!.checks).toHaveLength(0);
    expect(detail.evidence.find((e) => e.kind === "agent")?.status).toBe("fail");
    const patch = detail.artifacts.find((a) => a.name === "patch.diff")!;
    expect(artifactStore.getText(patch.sha256)).toContain("partial");
    expect(artifactStore.getText(detail.artifacts.find((a) => a.name === "agent-stderr.log")!.sha256)).toContain("boom");
  });

  it("patch mode verifies a provided diff without running an agent", async () => {
    const { repo, base } = makeGitRepo();
    const patch =
      "diff --git a/app.txt b/app.txt\n" +
      "--- a/app.txt\n" +
      "+++ b/app.txt\n" +
      "@@ -1 +1 @@\n" +
      "-old\n" +
      "+new\n";
    const contract = contractFrom({
      goal: "Verify provided patch",
      mode: "patch",
      repo: { path: repo, baseCommit: base },
      candidatePatch: patch,
      agent: { adapter: "claude" },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 2 },
      limits: { timeoutSec: 30 },
    });
    const { run, detail, report } = await runTask(contract);
    expect(run.status).toBe("passed");
    expect(run.verdict).toBe("PASS");
    expect(report!.changedPaths).toEqual(["app.txt"]);
    const names = detail.artifacts.map((a) => a.name);
    expect(names).toContain("patch.diff");
    expect(names).not.toContain("prompt.md");
    expect(names).not.toContain("agent-stdout.log");
    expect(detail.evidence.find((e) => e.kind === "patch")?.status).toBe("info");

    // Rerun in patch mode re-verifies the same patch (even with agent override).
    const rerun = store.createRun(run.taskId, { adapter: "pi" });
    const finished = await executeRun(rerun, { store, artifactStore, log: () => {} });
    expect(finished.verdict).toBe("PASS");
    expect(finished.mode).toBe("patch");
    expect(store.listRuns(run.taskId)).toHaveLength(2);
  });

  it("re-running with a different agent and saving a regression", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Fix with any agent",
      repo: { path: repo, baseCommit: base },
      agent: {
        adapter: "custom",
        command: ["node", "-e", "const fs=require('fs');fs.writeFileSync('app.txt','bad\\n');", "{prompt}"],
      },
      allowedPaths: ["app.txt", "added.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 1 },
      limits: { timeoutSec: 30 },
    });
    const { task, run: failedRun } = store.createTask(contract);
    const failed = await executeRun(failedRun, { store, artifactStore, log: () => {} });
    expect(failed.verdict).toBe("FAIL");

    const regression = store.createRegression({
      taskId: task.id,
      sourceRunId: failed.id,
      notes: "came from failing run",
    });
    expect(regression.sourceVerdict).toBe("FAIL");
    expect(regression.contract.goal).toBe("Fix with any agent");
    expect(regression.artifactHashes.length).toBeGreaterThan(0);

    const rerun = store.createRun(
      task.id,
      {
        adapter: "custom",
        command: ["node", "-e", APP_FIX_SCRIPT, "{prompt}"],
      },
      { regressionId: regression.id },
    );
    const fixed = await executeRun(rerun, { store, artifactStore, log: () => {} });
    expect(fixed.verdict).toBe("PASS");
    expect(fixed.regressionId).toBe(regression.id);

    const detail = store.getTaskDetail(task.id)!;
    expect(detail.runs).toHaveLength(2);
    expect(detail.runs.map((r) => r.verdict).sort()).toEqual(["FAIL", "PASS"]);
    expect(store.listRegressions()[0].notes).toBe("came from failing run");
  });

  it("UNKNOWN: unavailable sandbox never yields PASS", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Sandbox unavailable",
      repo: { path: repo, baseCommit: base },
      agent: { adapter: "pi" },
      allowedPaths: ["**"],
      acceptance: { commands: [{ name: "check", command: ["node", "-e", "process.exit(0)"] }], repeat: 1 },
      limits: { timeoutSec: 30 },
    });
    const { task, run } = store.createTask(contract);
    const brokenSandbox: Sandbox = {
      kind: "docker",
      ensureAvailable() {
        throw new SandboxUnavailableError("daemon down");
      },
      artifactPath: (_d, name) => name,
      toolPath: (p) => p,
      async runCommand() {
        throw new Error("unreachable");
      },
    };
    const finished = await executeRun(run, {
      store,
      artifactStore,
      sandbox: brokenSandbox,
      log: () => {},
    });
    expect(finished.verdict).toBe("UNKNOWN");
    expect(finished.status).toBe("unknown");
    expect(finished.error).toContain("daemon down");
    const detail = store.getRunDetail(run.id)!;
    expect(detail.evidence.find((e) => e.kind === "sandbox")?.status).toBe("unknown");
    expect(store.getTask(task.id)!.id).toBe(task.id);
  });

  it("UNKNOWN: patch that does not apply fails verification cleanly", async () => {
    const { repo, base } = makeGitRepo();
    const contract = contractFrom({
      goal: "Broken patch",
      mode: "patch",
      repo: { path: repo, baseCommit: base },
      candidatePatch:
        "diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-nope\n+new\n",
      agent: { adapter: "pi" },
      allowedPaths: ["app.txt"],
      acceptance: { commands: [{ name: "app-check", command: APP_CHECK }], repeat: 1 },
      limits: { timeoutSec: 30 },
    });
    const { run, report } = await runTask(contract);
    expect(run.verdict).toBe("FAIL");
    expect(report!.patchApplied).toBe(false);
    expect(report!.reasons.join(" ")).toContain("无法应用");
  });
});
