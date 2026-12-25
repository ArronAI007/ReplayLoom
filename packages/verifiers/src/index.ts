import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  clampText,
  nowIso,
  sha256Hex,
  type AcceptanceCommand,
  type CheckEvidence,
  type CommandRunResult,
  type HiddenTestGroup,
  type TaskContract,
  type VerificationReport,
} from "@replayloom/core";
import { decideVerdict, evaluatePolicy } from "@replayloom/policy";
import { gitCloneAt, type Sandbox } from "@replayloom/sandbox";

export interface VerifyLog {
  name: string;
  content: string;
}

export interface VerificationOutcome {
  report: VerificationReport;
  logs: VerifyLog[];
  hiddenFiles: Array<{ group: string; path: string; content: string; sha256: string }>;
}

export interface VerifyInput {
  contract: TaskContract;
  patch: string;
  workDir: string;
  sandbox: Sandbox;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  repeatOverride?: number;
}

function safeFileSlug(text: string, index: number): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${String(index).padStart(2, "0")}-${slug || "check"}`;
}

function git(workspace: string, args: string[]) {
  return spawnSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
}

function hiddenFileHashes(contract: TaskContract): string[] {
  return (contract.acceptance.hiddenTests ?? []).flatMap((g) => g.files.map((f) => f.path));
}

function collectChecks(
  contract: TaskContract,
): Array<{ check: { name: string; command: string[]; timeoutSec?: number; required?: boolean }; source: "acceptance" | "hidden" }> {
  const list: Array<{
    check: { name: string; command: string[]; timeoutSec?: number; required?: boolean };
    source: "acceptance" | "hidden";
  }> = [];
  for (const cmd of contract.acceptance.commands) {
    list.push({ check: cmd, source: "acceptance" });
  }
  for (const group of contract.acceptance.hiddenTests ?? []) {
    for (const cmd of group.commands ?? []) {
      list.push({ check: { ...cmd, name: `${group.name}/${cmd.name}` }, source: "hidden" });
    }
  }
  return list;
}

function runPassed(r: CommandRunResult): boolean {
  return r.exitCode === 0 && !r.timedOut && !r.error;
}

export async function verifyCandidate(input: VerifyInput): Promise<VerificationOutcome> {
  const { contract, patch, sandbox } = input;
  const started = Date.now();
  const startedAt = nowIso();
  const repeat = Math.max(1, Math.floor(input.repeatOverride ?? contract.acceptance.repeat ?? 2));
  const verifierDir = path.join(input.workDir, "verifier");
  const artifactsDir = path.join(input.workDir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });

  input.onEvent?.("verify_start", {
    baseCommit: contract.repo.baseCommit,
    sandbox: sandbox.kind,
    repeat,
    patchBytes: Buffer.byteLength(patch, "utf8"),
  });

  gitCloneAt(contract.repo.path, contract.repo.baseCommit, verifierDir);

  let patchApplied = true;
  let patchApplyError: string | undefined;
  if (patch.trim().length > 0) {
    const patchFile = path.join(input.workDir, "candidate.patch");
    fs.writeFileSync(patchFile, patch, "utf8");
    const applied = git(verifierDir, ["apply", "--whitespace=nowarn", patchFile]);
    if (applied.status !== 0) {
      patchApplied = false;
      patchApplyError = (applied.stderr || applied.stdout || "git apply failed").trim().slice(0, 1200);
    }
  }

  let changedPaths: string[] = [];
  if (patchApplied) {
    git(verifierDir, ["add", "-A"]);
    const diff = git(verifierDir, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
      contract.repo.baseCommit,
    ]);
    if (diff.status !== 0) {
      throw new Error(`git diff failed: ${(diff.stderr || diff.stdout).trim()}`);
    }
    changedPaths = diff.stdout
      .split("\0")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
  }

  const policy = evaluatePolicy(
    { allowedPaths: contract.allowedPaths, protectedPaths: contract.protectedPaths ?? [] },
    changedPaths,
  );

  // Inject hidden test files only in the independent verifier workspace, after
  // the policy snapshot is taken, so they never count as agent changes.
  const hiddenFiles: VerificationOutcome["hiddenFiles"] = [];
  const hiddenTests: VerificationReport["hiddenTests"] = [];
  for (const group of contract.acceptance.hiddenTests ?? []) {
    const entries: Array<{ path: string; sha256: string }> = [];
    for (const file of group.files) {
      const sha256 = sha256Hex(file.content);
      hiddenFiles.push({ group: group.name, path: file.path, content: file.content, sha256 });
      entries.push({ path: file.path, sha256 });
      if (patchApplied) {
        const target = path.resolve(verifierDir, file.path);
        if (!target.startsWith(path.resolve(verifierDir) + path.sep)) {
          throw new Error(`hidden test path escapes workspace: ${file.path}`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content, "utf8");
      }
    }
    hiddenTests.push({ group: group.name, files: entries });
  }

  const logs: VerifyLog[] = [];
  const checks: CheckEvidence[] = [];
  const checkDefs = collectChecks(contract);

  if (patchApplied) {
    for (let ci = 0; ci < checkDefs.length; ci++) {
      const { check, source } = checkDefs[ci];
      const required = check.required ?? true;
      const timeoutSec = check.timeoutSec ?? contract.limits.timeoutSec;
      const repeats: CommandRunResult[] = [];
      const stableName = safeFileSlug(check.name, ci + 1);

      for (let attempt = 1; attempt <= repeat; attempt++) {
        input.onEvent?.("verify_command_start", {
          name: check.name,
          source,
          attempt,
          repeat,
          command: check.command,
        });
        const result = await sandbox.runCommand({
          workspace: verifierDir,
          artifactsDir,
          command: check.command,
          env: {},
          timeoutSec,
          phase: "verify",
          image: contract.environment?.verifierImage ?? contract.environment?.image,
        });
        input.onEvent?.("verify_command_end", {
          name: check.name,
          source,
          attempt,
          repeat,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
        });
        logs.push({
          name: `verify-${stableName}-run${attempt}.log`,
          content:
            `$ ${check.command.map((x) => JSON.stringify(x)).join(" ")}\n` +
            `# exit=${result.exitCode} timedOut=${result.timedOut} durationMs=${result.durationMs}\n` +
            `===== stdout =====\n${result.stdout}\n===== stderr =====\n${result.stderr}\n`,
        });
        repeats.push({
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          stdout: clampText(result.stdout, 2000),
          stderr: clampText(result.stderr, 2000),
          ...(result.error ? { error: result.error } : {}),
        });
      }

      const passCount = repeats.filter(runPassed).length;
      const stable = passCount === 0 || passCount === repeat;
      const status: CheckEvidence["status"] =
        passCount === repeat ? "pass" : passCount === 0 ? "fail" : "unknown";

      checks.push({
        name: check.name,
        command: check.command,
        source,
        required,
        status,
        stable,
        repeats,
      });
    }
  }

  const decision = decideVerdict({
    policyPassed: policy.passed,
    violations: policy.violations,
    checks: checks.map((c) => ({
      name: c.name,
      status: c.status,
      stable: c.stable,
      required: c.required,
    })),
    patchApplied,
    ...(patchApplyError ? { patchApplyError } : {}),
  });

  const report: VerificationReport = {
    schema: 1,
    patchSha256: sha256Hex(patch),
    patchBytes: Buffer.byteLength(patch, "utf8"),
    patchApplied,
    ...(patchApplyError ? { patchApplyError } : {}),
    baseCommit: contract.repo.baseCommit,
    changedPaths,
    policy: {
      allowedPaths: contract.allowedPaths,
      protectedPaths: contract.protectedPaths ?? [],
      violations: policy.violations,
      passed: policy.passed,
    },
    checks,
    hiddenTests,
    verdict: decision.verdict,
    reasons: decision.reasons,
    startedAt,
    durationMs: Date.now() - started,
    environment: {
      sandbox: sandbox.kind,
      ...(contract.environment?.image ? { image: contract.environment.image } : {}),
      ...(contract.environment?.verifierImage
        ? { verifierImage: contract.environment.verifierImage }
        : {}),
    },
  };

  return { report, logs, hiddenFiles };
}
