import path from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type CheckEvidence,
  type TaskContract,
  type Verdict,
  type VerificationReport,
} from "@replayloom/core";

export interface EvidenceArtifactInput {
  kind: string;
  name: string;
  mime: string;
  content: Buffer | string;
  meta?: Record<string, unknown>;
}

export interface EvidenceBundleManifest {
  schema: 1;
  generatedAt: string;
  taskContractHash: string;
  verdict: Verdict;
  reasons: string[];
  artifacts: Array<{
    kind: string;
    name: string;
    mime: string;
    sha256: string;
    size: number;
    meta?: Record<string, unknown>;
  }>;
  checks: CheckEvidence[];
  policy: VerificationReport["policy"];
  environment: Record<string, unknown>;
}

export function buildReplayScript(input: {
  contract: TaskContract;
  patchArtifactName: string;
  hiddenTests?: Array<{ path: string; sha256: string }>;
}): string {
  const { contract } = input;
  const lines: string[] = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "# ReplayLoom Workbench evidence replay script",
    `# Task mode: ${contract.mode}   base: ${contract.repo.baseCommit}`,
    `# Sandbox: ${contract.environment?.sandbox ?? process.env.WORKBENCH_SANDBOX ?? "local"}`,
    "# 1. Prepare a clean checkout at the base commit",
    `#    git clone <repo> workspace && git -C workspace checkout --detach ${contract.repo.baseCommit}`,
    "# 2. Apply the candidate patch stored as artifact:",
    `#    git -C workspace apply ${input.patchArtifactName}`,
    "# 3. Write hidden test files (hashes below) into the verifier workspace only:",
  ];
  for (const file of input.hiddenTests ?? []) {
    lines.push(`#    ${file.path}  sha256=${file.sha256}`);
  }
  lines.push("# 4. Run deterministic acceptance commands (no agent credentials):");
  for (const [group, commands] of [
    ["acceptance", contract.acceptance.commands],
    ...(contract.acceptance.hiddenTests ?? []).map(
      (h) => [`hidden:${h.name}`, h.commands ?? []] as const,
    ),
  ] as Array<[string, typeof contract.acceptance.commands]>) {
    for (const cmd of commands) {
      lines.push(`#    [${group}] ${cmd.name}: ${cmd.command.map((x) => JSON.stringify(x)).join(" ")}`);
    }
  }
  lines.push("# Evidence artifacts are addressed by sha256; see evidence-bundle.json.");
  return lines.join("\n") + "\n";
}

export function buildEvidenceBundle(
  contract: TaskContract,
  contractHash: string,
  report: VerificationReport,
  artifacts: Array<{
    kind: string;
    name: string;
    mime: string;
    sha256: string;
    size: number;
    meta?: Record<string, unknown>;
  }>,
  environment: Record<string, unknown>,
  generatedAt: string,
): EvidenceBundleManifest {
  return {
    schema: 1,
    generatedAt,
    taskContractHash: contractHash,
    verdict: report.verdict,
    reasons: report.reasons,
    artifacts: artifacts.map((a) => ({ ...a })),
    checks: report.checks,
    policy: report.policy,
    environment,
  };
}

export function hashEvidence(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function evidenceTitle(kind: string, name: string): string {
  return `${kind}:${name}`;
}

export function normalizeArtifactName(name: string): string {
  return path.posix.basename(name.replace(/\\/g, "/"));
}
