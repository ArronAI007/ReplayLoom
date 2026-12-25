import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import {
  clampText,
  findWorkspaceRoot,
  getWorkDir,
  mimeForName,
  nowIso,
  sha256Hex,
  type CheckEvidence,
  type PolicyViolation,
  type RunRecord,
  type RunSummary,
  type TaskContract,
  type UsageSummary,
  type Verdict,
  type VerificationReport,
} from "@replayloom/core";
import { ArtifactStore } from "@replayloom/artifact-store";
import { buildEvidenceBundle, buildReplayScript, hashEvidence } from "@replayloom/evidence";
import { getAgentAdapter, summarizeTrajectory } from "@replayloom/agent-adapters";
import {
  createSandbox,
  gitCloneAt,
  type Sandbox,
  type SandboxConfig,
  type SandboxMode,
} from "@replayloom/sandbox";
import { getStore, type WorkbenchStore } from "@replayloom/task-runtime";
import { verifyCandidate, type VerificationOutcome } from "@replayloom/verifiers";

export interface ExecuteRunDeps {
  store?: WorkbenchStore;
  artifactStore?: ArtifactStore;
  sandbox?: Sandbox;
  log?: (message: string) => void;
}

interface CollectedArtifact {
  kind: string;
  name: string;
  mime: string;
  sha256: string;
  size: number;
  meta?: Record<string, unknown>;
}

function git(workspace: string, args: string[]) {
  return spawnSync("git", ["-C", workspace, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function collectPatch(workspace: string, baseCommit: string): string {
  const add = git(workspace, ["add", "-A"]);
  if (add.status !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
  const diff = git(workspace, ["diff", "--cached", "--binary", baseCommit]);
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr.trim()}`);
  return diff.stdout;
}

function chooseSandboxConfig(contract: TaskContract): SandboxConfig {
  const envKind = process.env.WORKBENCH_SANDBOX?.toLowerCase();
  const kind: SandboxMode =
    contract.environment?.sandbox ??
    (envKind === "docker" || envKind === "local" ? envKind : "local");
  return {
    kind,
    image: contract.environment?.image,
    verifierImage: contract.environment?.verifierImage,
    agentNetwork: contract.environment?.agentNetwork,
    repoRoot: findWorkspaceRoot(),
  };
}

function syntheticReport(input: {
  contract: TaskContract;
  patch: string;
  verdict: Verdict;
  reasons: string[];
  patchApplied?: boolean;
  patchApplyError?: string;
  changedPaths?: string[];
  policyViolations?: PolicyViolation[];
  checks?: CheckEvidence[];
  startedAt: string;
  durationMs: number;
  sandboxKind: SandboxMode;
}): VerificationReport {
  const { contract } = input;
  const violations = input.policyViolations ?? [];
  return {
    schema: 1,
    patchSha256: sha256Hex(input.patch),
    patchBytes: Buffer.byteLength(input.patch, "utf8"),
    patchApplied: input.patchApplied ?? false,
    ...(input.patchApplyError ? { patchApplyError: input.patchApplyError } : {}),
    baseCommit: contract.repo.baseCommit,
    changedPaths: input.changedPaths ?? [],
    policy: {
      allowedPaths: contract.allowedPaths,
      protectedPaths: contract.protectedPaths ?? [],
      violations,
      passed: violations.length === 0,
    },
    checks: input.checks ?? [],
    hiddenTests: [],
    verdict: input.verdict,
    reasons: input.reasons,
    startedAt: input.startedAt,
    durationMs: input.durationMs,
    environment: {
      sandbox: input.sandboxKind,
      ...(contract.environment?.image ? { image: contract.environment.image } : {}),
      ...(contract.environment?.verifierImage
        ? { verifierImage: contract.environment.verifierImage }
        : {}),
    },
  };
}

class ArtifactRecorder {
  readonly collected: CollectedArtifact[] = [];

  constructor(
    private readonly store: WorkbenchStore,
    private readonly artifactStore: ArtifactStore,
    private readonly run: RunRecord,
  ) {}

  put(
    kind: string,
    name: string,
    content: Buffer | string,
    opts: { mime?: string; meta?: Record<string, unknown> } = {},
  ): CollectedArtifact {
    const stored = this.artifactStore.put(content);
    const mime = opts.mime ?? mimeForName(name);
    const record = this.store.addArtifact({
      runId: this.run.id,
      taskId: this.run.taskId,
      kind,
      name,
      mime,
      sha256: stored.sha256,
      size: stored.size,
      meta: opts.meta,
    });
    const collected: CollectedArtifact = {
      kind,
      name,
      mime,
      sha256: stored.sha256,
      size: stored.size,
      ...(opts.meta ? { meta: opts.meta } : {}),
    };
    this.collected.push(collected);
    return { ...collected, id: record.id } as CollectedArtifact & { id: string };
  }

  putFile(kind: string, name: string, filePath: string, opts: { mime?: string; meta?: Record<string, unknown> } = {}) {
    return this.put(kind, name, fs.readFileSync(filePath), opts);
  }
}

interface BaseArtifacts {
  agentRun?: {
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    stdoutArtifact?: string;
    stderrArtifact?: string;
    trajectoryArtifact?: string;
    promptArtifact?: string;
  };
  patchArtifact?: string;
  patch: string;
  usage?: UsageSummary;
}

async function storeEvidenceAndBundle(input: {
  recorder: ArtifactRecorder;
  store: WorkbenchStore;
  contract: TaskContract;
  contractHash: string;
  run: RunRecord;
  report: VerificationReport;
  extraEvidence: Array<{
    kind: string;
    name: string;
    status: "pass" | "fail" | "unknown" | "info" | "rejected";
    details: string;
    artifactSha256?: string | null;
    required?: boolean;
  }>;
  checkLogHashes: Map<number, string>;
  environment: Record<string, unknown>;
}): Promise<string> {
  const { recorder, report, run, contract } = input;

  // Per-check log artifacts referenced by evidence items.
  const logArtifacts = recorder.collected.filter((a) => a.kind === "verifier-log");

  for (const item of input.extraEvidence) {
    input.store.addEvidence({
      runId: run.id,
      kind: item.kind,
      name: item.name,
      status: item.status,
      details: item.details,
      artifactSha256: item.artifactSha256 ?? null,
      required: item.required ?? true,
    });
  }

  report.checks.forEach((check, index) => {
    const logNamePrefix = "verify-";
    const related = logArtifacts.filter((a) => a.name.startsWith(logNamePrefix));
    // Map by stable check order when possible; fall back to report artifact.
    const logSha = input.checkLogHashes.get(index) ?? related[0]?.sha256 ?? null;
    const exitSummary = check.repeats
      .map((r) => (r.timedOut ? "timeout" : `exit=${r.exitCode}`))
      .join(", ");
    const status = check.status === "pass" ? "pass" : check.status === "fail" ? "fail" : "unknown";
    input.store.addEvidence({
      runId: run.id,
      kind: "check",
      name: check.name,
      status,
      details:
        `来源=${check.source}；必需=${check.required ? "是" : "否"}；` +
        `重复 ${check.repeats.length} 次 [${exitSummary}]；${check.stable ? "结果稳定" : "结果不稳定"}` +
        `${check.required ? "" : "（可选检查）"}`,
      artifactSha256: logSha,
      required: check.required,
    });
  });

  if (report.checks.length > 0) {
    const unstableChecks = report.checks.filter((c) => !c.stable).map((c) => c.name);
    input.store.addEvidence({
      runId: run.id,
      kind: "stability",
      name: "重复运行稳定性",
      status: unstableChecks.length === 0 ? "pass" : "unknown",
      details:
        unstableChecks.length === 0
          ? `所有检查重复运行结果一致（repeat=${contract.acceptance.repeat}）`
          : `结果不稳定：${unstableChecks.join(", ")}`,
      artifactSha256: recorder.collected.find((a) => a.name === "verification-report.json")?.sha256 ?? null,
      required: true,
    });
  }

  const bundle = buildEvidenceBundle(
    contract,
    input.contractHash,
    report,
    recorder.collected,
    input.environment,
    nowIso(),
  );
  const bundleStored = recorder.put(
    "evidence",
    "evidence-bundle.json",
    JSON.stringify(bundle, null, 2),
    { mime: "application/json; charset=utf-8", meta: { bundleHash: hashEvidence(bundle) } },
  );

  input.store.addEvidence({
    runId: run.id,
    kind: "verdict",
    name: "最终结论",
    status:
      report.verdict === "PASS"
        ? "pass"
        : report.verdict === "FAIL"
          ? "fail"
          : report.verdict === "REJECTED"
            ? "rejected"
            : "unknown",
    details: `${report.verdict}: ${report.reasons.join("；")}`,
    artifactSha256: bundleStored.sha256,
    required: true,
  });

  return bundleStored.sha256;
}

export async function executeRun(
  runInput: RunRecord,
  deps: ExecuteRunDeps = {},
): Promise<RunRecord> {
  const store = deps.store ?? getStore();
  const artifactStore = deps.artifactStore ?? new ArtifactStore();
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const run = store.getRun(runInput.id) ?? runInput;
  const task = store.getTask(run.taskId);
  if (!task) throw new Error(`task not found for run ${run.id}`);
  const contract = task.contract;
  const effectiveContract: TaskContract = { ...contract, agent: run.agent };
  const sandboxConfig = chooseSandboxConfig(contract);
  const sandbox: Sandbox = deps.sandbox ?? createSandbox(sandboxConfig);

  const workDir = path.join(getWorkDir(), run.id);
  fs.rmSync(workDir, { recursive: true, force: true });
  const artifactsDir = path.join(workDir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const recorder = new ArtifactRecorder(store, artifactStore, run);
  const startedAt = nowIso();
  const startedMs = Date.now();
  const emit = (type: string, payload: Record<string, unknown>) => {
    store.appendEvent(run.id, type, payload);
  };

  const environmentBase = {
    runId: run.id,
    taskId: task.id,
    mode: contract.mode,
    baseCommit: contract.repo.baseCommit,
    repoPath: contract.repo.path,
    agent: run.agent,
    sandbox: sandboxConfig,
    host: { platform: process.platform, arch: process.arch, node: process.version, hostname: os.hostname() },
    startedAt,
  };

  const finishSynthetic = (
    verdict: Verdict,
    reasons: string[],
    extra: {
      patch?: string;
      patchApplied?: boolean;
      patchApplyError?: string;
      changedPaths?: string[];
      policyViolations?: PolicyViolation[];
      checks?: CheckEvidence[];
      usage?: UsageSummary;
      agentExitCode?: number | null;
      agentTimedOut?: boolean;
      agentDurationMs?: number;
      error?: string | null;
    } = {},
  ): RunRecord => {
    const report = syntheticReport({
      contract,
      patch: extra.patch ?? "",
      verdict,
      reasons,
      patchApplied: extra.patchApplied,
      patchApplyError: extra.patchApplyError,
      changedPaths: extra.changedPaths,
      policyViolations: extra.policyViolations,
      checks: extra.checks,
      startedAt,
      durationMs: Date.now() - startedMs,
      sandboxKind: sandboxConfig.kind,
    });
    recorder.put("report", "verification-report.json", JSON.stringify(report, null, 2), {
      mime: "application/json; charset=utf-8",
    });
    const environment = { ...environmentBase, finishedAt: nowIso(), verdict };
    const envArtifact = recorder.put("environment", "environment.json", JSON.stringify(environment, null, 2), {
      mime: "application/json; charset=utf-8",
    });
    store.addEvidence({
      runId: run.id,
      kind: "environment",
      name: "执行环境",
      status: "info",
      details: `sandbox=${sandboxConfig.kind}; base=${contract.repo.baseCommit}; node=${process.version}`,
      artifactSha256: envArtifact.sha256,
      required: false,
    });
    const bundle = buildEvidenceBundle(
      contract,
      task.contractHash,
      report,
      recorder.collected,
      environment,
      nowIso(),
    );
    recorder.put("evidence", "evidence-bundle.json", JSON.stringify(bundle, null, 2), {
      mime: "application/json; charset=utf-8",
      meta: { bundleHash: hashEvidence(bundle) },
    });
    store.addEvidence({
      runId: run.id,
      kind: "verdict",
      name: "最终结论",
      status:
        verdict === "PASS"
          ? "pass"
          : verdict === "FAIL"
            ? "fail"
            : verdict === "REJECTED"
              ? "rejected"
              : "unknown",
      details: `${verdict}: ${reasons.join("；")}`,
      artifactSha256: recorder.collected.find((a) => a.name === "evidence-bundle.json")?.sha256 ?? null,
      required: true,
    });
    const summary: RunSummary = {
      verdictReasons: reasons,
      ...(extra.changedPaths ? { changedPaths: extra.changedPaths } : {}),
      ...(extra.usage ? { usage: extra.usage } : {}),
      ...(extra.agentExitCode !== undefined ? { agentExitCode: extra.agentExitCode } : {}),
      ...(extra.agentTimedOut !== undefined ? { agentTimedOut: extra.agentTimedOut } : {}),
      ...(extra.agentDurationMs !== undefined ? { agentDurationMs: extra.agentDurationMs } : {}),
    };
    emit("verification_complete", { verdict, reasons });
    return store.finishRun(run.id, verdict, summary, extra.error ?? null);
  };

  try {
    log(`[run ${run.id}] task=${task.id} mode=${contract.mode} sandbox=${sandboxConfig.kind}`);
    try {
      sandbox.ensureAvailable();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      store.addEvidence({
        runId: run.id,
        kind: "sandbox",
        name: "隔离环境",
        status: "unknown",
        details: message,
        required: true,
      });
      return finishSynthetic("UNKNOWN", [`隔离沙箱不可用: ${message}`], { error: message });
    }

    let patch = "";
    let usage: UsageSummary | undefined;
    let agentExitCode: number | null | undefined;
    let agentTimedOut: boolean | undefined;
    let agentDurationMs: number | undefined;

    if (contract.mode === "patch") {
      patch = contract.candidatePatch ?? "";
      emit("patch_provided", {
        bytes: Buffer.byteLength(patch, "utf8"),
        sha256: sha256Hex(patch),
      });
      recorder.put("patch", "patch.diff", patch, {
        meta: { source: "provided" },
      });
      const patchArtifact = recorder.collected.find((a) => a.name === "patch.diff")!;
      store.addEvidence({
        runId: run.id,
        kind: "patch",
        name: "候选补丁来源",
        status: "info",
        details: `外部提供的候选补丁（${patchArtifact.size} bytes, sha256=${patchArtifact.sha256.slice(0, 12)}…）；Agent 标签=${run.agent.adapter}`,
        artifactSha256: patchArtifact.sha256,
        required: false,
      });
    } else {
      store.setRunStatus(run.id, "running_agent");
      emit("step", { title: "准备 Agent 工作区", detail: `base=${contract.repo.baseCommit}` });
      const agentWorkspace = path.join(workDir, "agent-workspace");
      try {
        gitCloneAt(contract.repo.path, contract.repo.baseCommit, agentWorkspace);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return finishSynthetic("UNKNOWN", [`无法准备 Agent 工作区: ${message}`], { error: message });
      }

      const adapter = getAgentAdapter(effectiveContract);
      emit("step", {
        title: "Agent 开始执行",
        detail: `${run.agent.adapter}${run.agent.model ? ` (${run.agent.model})` : ""}`,
      });
      const agentResult = await adapter.run({
        contract: effectiveContract,
        runId: run.id,
        workspace: agentWorkspace,
        artifactsDir,
        sandbox,
        onEvent: emit,
      });
      agentExitCode = agentResult.exitCode;
      agentTimedOut = agentResult.timedOut;
      agentDurationMs = agentResult.durationMs;

      const stdoutArtifact = recorder.put("agent-log", "agent-stdout.log", agentResult.stdout);
      const stderrArtifact = recorder.put("agent-log", "agent-stderr.log", agentResult.stderr);
      if (fs.existsSync(agentResult.promptPath)) {
        recorder.putFile("prompt", "prompt.md", agentResult.promptPath);
      }
      if (agentResult.trajectoryPath && fs.existsSync(agentResult.trajectoryPath)) {
        const trajectoryText = fs.readFileSync(agentResult.trajectoryPath, "utf8");
        recorder.put("trajectory", "trajectory.jsonl", trajectoryText, {
          mime: "application/json; charset=utf-8",
        });
        const summary = summarizeTrajectory(trajectoryText);
        usage = summary.usage;
        for (const call of summary.toolCalls) {
          emit("agent_tool", {
            toolName: call.toolName,
            args: call.args,
            isError: call.isError ?? false,
            ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
          });
        }
        if (summary.assistantText) {
          emit("agent_message", { text: clampText(summary.assistantText, 2000) });
        }
      }
      emit("agent_result", {
        adapter: run.agent.adapter,
        exitCode: agentResult.exitCode,
        timedOut: agentResult.timedOut,
        durationMs: agentResult.durationMs,
        usage: usage ?? null,
      });

      // Collect patch even on failure (partial work is useful evidence).
      store.setRunStatus(run.id, "collecting");
      let patchCollectError: string | undefined;
      try {
        patch = collectPatch(agentWorkspace, contract.repo.baseCommit);
      } catch (err) {
        patchCollectError = err instanceof Error ? err.message : String(err);
      }
      recorder.put("patch", "patch.diff", patch, {
        meta: { source: "agent", adapter: run.agent.adapter },
      });

      const agentFailed =
        agentResult.exitCode !== 0 || agentResult.timedOut || Boolean(agentResult.error) || Boolean(patchCollectError);
      store.addEvidence({
        runId: run.id,
        kind: "agent",
        name: "Agent 执行",
        status: agentFailed ? "fail" : "pass",
        details: agentFailed
          ? `Agent 执行失败（exit=${agentResult.exitCode ?? "null"}, timedOut=${agentResult.timedOut}` +
            `${agentResult.error ? `, error=${agentResult.error}` : ""}` +
            `${patchCollectError ? `, patchError=${patchCollectError}` : ""}）`
          : `Agent 完成执行（exit=0, duration=${agentResult.durationMs}ms, adapter=${run.agent.adapter}）`,
        artifactSha256: stdoutArtifact.sha256,
        required: true,
      });

      if (agentFailed) {
        const reason = agentResult.timedOut
          ? `Agent 执行超时（${contract.limits.timeoutSec}s）`
          : agentResult.error
            ? `Agent 执行错误: ${agentResult.error}`
            : patchCollectError
              ? `无法收集候选补丁: ${patchCollectError}`
              : `Agent 以非零退出码结束（exit=${agentResult.exitCode}）`;
        emit("step", { title: "Agent 执行失败，跳过独立验证", detail: reason });
        store.addEvidence({
          runId: run.id,
          kind: "check",
          name: "独立验证",
          status: "fail",
          details: "Agent 未能产出可验证的变更，独立验证未执行",
          artifactSha256: stderrArtifact.sha256,
          required: true,
        });
        return finishSynthetic("FAIL", [reason], {
          patch,
          patchApplied: false,
          patchApplyError: "未执行独立验证（Agent 失败）",
          usage,
          agentExitCode,
          agentTimedOut,
          agentDurationMs,
        });
      }
    }

    // ------------------------------------------------ independent verification
    store.setRunStatus(run.id, "verifying");
    emit("step", { title: "独立验证开始", detail: "在干净工作区应用补丁、注入隐藏测试并运行确定性检查" });

    let outcome: VerificationOutcome;
    try {
      outcome = await verifyCandidate({
        contract: effectiveContract,
        patch,
        workDir,
        sandbox,
        onEvent: emit,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      store.addEvidence({
        runId: run.id,
        kind: "verifier",
        name: "独立验证器",
        status: "unknown",
        details: `验证器执行错误: ${message}`,
        required: true,
      });
      return finishSynthetic("UNKNOWN", [`独立验证器执行错误: ${message}`], {
        patch,
        patchApplied: false,
        patchApplyError: message,
        usage,
        agentExitCode,
        agentTimedOut,
        agentDurationMs,
        error: message,
      });
    }

    const { report, logs, hiddenFiles } = outcome;

    // Store verifier logs. Track the first log per check for evidence links.
    const checkLogHashes = new Map<number, string>();
    let logCursor = 0;
    const stableNames = report.checks.map((c, i) => `${String(i + 1).padStart(2, "0")}-${c.name}`);
    for (let ci = 0; ci < report.checks.length; ci++) {
      const check = report.checks[ci];
      for (let attempt = 1; attempt <= check.repeats.length; attempt++) {
        const log = logs[logCursor++];
        if (!log) break;
        const stored = recorder.put("verifier-log", log.name, log.content);
        if (attempt === 1 && !checkLogHashes.has(ci)) {
          checkLogHashes.set(ci, stored.sha256);
        }
      }
    }

    recorder.put(
      "report",
      "verification-report.json",
      JSON.stringify(report, null, 2),
      { mime: "application/json; charset=utf-8" },
    );

    if (hiddenFiles.length > 0) {
      const hiddenArtifact = recorder.put(
        "hidden-tests",
        "hidden-tests.json",
        JSON.stringify(
          {
            note: "Hidden acceptance tests are stored for the task owner and injected only into the verifier workspace.",
            files: hiddenFiles.map((f) => ({
              group: f.group,
              path: f.path,
              sha256: f.sha256,
              content: f.content,
            })),
          },
          null,
          2,
        ),
        { mime: "application/json; charset=utf-8" },
      );
      store.addEvidence({
        runId: run.id,
        kind: "hidden-test",
        name: "隐藏验收测试",
        status: "info",
        details: `${hiddenFiles.length} 个隐藏测试文件已注入独立验证工作区（Agent 不可见）：${hiddenFiles
          .map((f) => f.path)
          .join(", ")}`,
        artifactSha256: hiddenArtifact.sha256,
        required: false,
      });
    }

    const replayScript = buildReplayScript({
      contract,
      patchArtifactName: "patch.diff",
      hiddenTests: hiddenFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
    });
    const replayArtifact = recorder.put("script", "replay.sh", replayScript, {
      meta: { executable: true },
    });

    // Policy evidence (before verdict evidence so the UI reads top-down).
    const policyPassed = report.policy.passed;
    store.addEvidence({
      runId: run.id,
      kind: "policy",
      name: "路径与保护规则",
      status: policyPassed ? "pass" : "rejected",
      details: policyPassed
        ? `修改 ${report.changedPaths.length} 个文件，均在允许范围内（allowedPaths: ${report.policy.allowedPaths.join(", ")}）`
        : `策略拒绝：${report.policy.violations.map((v) => `${v.path}（${v.reason}）`).join("；")}`,
      artifactSha256: recorder.collected.find((a) => a.name === "verification-report.json")?.sha256 ?? null,
      required: true,
    });

    if (report.patchApplied && report.changedPaths.length > 0) {
      store.addEvidence({
        runId: run.id,
        kind: "diff",
        name: "候选变更文件",
        status: "info",
        details: report.changedPaths.join(", "),
        artifactSha256: recorder.collected.find((a) => a.name === "patch.diff")?.sha256 ?? null,
        required: false,
      });
    }

    if (!report.patchApplied) {
      store.addEvidence({
        runId: run.id,
        kind: "patch",
        name: "补丁应用",
        status: "fail",
        details: `候选补丁无法应用到基线提交：${report.patchApplyError ?? "unknown"}`,
        artifactSha256: recorder.collected.find((a) => a.name === "patch.diff")?.sha256 ?? null,
        required: true,
      });
    }

    const environment = {
      ...environmentBase,
      finishedAt: nowIso(),
      verdict: report.verdict,
      verification: report.environment,
      replayScriptArtifact: replayArtifact.sha256,
    };
    const envArtifact = recorder.put(
      "environment",
      "environment.json",
      JSON.stringify(environment, null, 2),
      { mime: "application/json; charset=utf-8" },
    );
    store.addEvidence({
      runId: run.id,
      kind: "environment",
      name: "执行环境",
      status: "info",
      details: `sandbox=${report.environment.sandbox}; base=${report.baseCommit}; node=${process.version}`,
      artifactSha256: envArtifact.sha256,
      required: false,
    });

    const evidenceExtra: Array<{
      kind: string;
      name: string;
      status: "pass" | "fail" | "unknown" | "info" | "rejected";
      details: string;
      artifactSha256?: string | null;
      required?: boolean;
    }> = [];

    await storeEvidenceAndBundle({
      recorder,
      store,
      contract,
      contractHash: task.contractHash,
      run,
      report,
      extraEvidence: evidenceExtra,
      checkLogHashes,
      environment,
    });

    emit("verification_complete", {
      verdict: report.verdict,
      reasons: report.reasons,
      changedPaths: report.changedPaths,
    });

    const summary: RunSummary = {
      verdictReasons: report.reasons,
      changedPaths: report.changedPaths,
      ...(usage ? { usage } : {}),
      ...(agentExitCode !== undefined ? { agentExitCode } : {}),
      ...(agentTimedOut !== undefined ? { agentTimedOut } : {}),
      ...(agentDurationMs !== undefined ? { agentDurationMs } : {}),
      verificationDurationMs: report.durationMs,
    };
    const finished = store.finishRun(run.id, report.verdict, summary, null);
    log(
      `[run ${run.id}] verdict=${report.verdict} checks=${report.checks
        .map((c) => `${c.name}:${c.status}`)
        .join(",")}`,
    );
    return finished;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.addEvidence({
      runId: run.id,
      kind: "system",
      name: "运行时错误",
      status: "unknown",
      details: message,
      required: true,
    });
    return finishSynthetic("UNKNOWN", [`运行时错误: ${message}`], {
      error: message,
      usage: undefined,
    });
  } finally {
    if (process.env.WORKBENCH_KEEP_WORK !== "1") {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

export { hashEvidence };
