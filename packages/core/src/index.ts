import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SCHEMA_VERSION = 1;

export type Verdict = "PASS" | "FAIL" | "UNKNOWN" | "REJECTED";

export type RunStatus =
  | "queued"
  | "preparing"
  | "running_agent"
  | "collecting"
  | "verifying"
  | "passed"
  | "failed"
  | "unknown"
  | "rejected";

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "passed",
  "failed",
  "unknown",
  "rejected",
]);

export type AgentName = "pi" | "codex" | "claude" | "custom";

export interface AgentConfig {
  adapter: AgentName;
  model?: string;
  thinking?: string;
  command?: string[];
  env?: Record<string, string>;
}

export interface AcceptanceCommand {
  name: string;
  command: string[];
  timeoutSec?: number;
  required?: boolean;
}

export interface HiddenTestFile {
  path: string;
  content: string;
}

export interface HiddenTestGroup {
  name: string;
  files: HiddenTestFile[];
  commands?: AcceptanceCommand[];
}

export interface TaskLimits {
  timeoutSec: number;
  budgetUsd?: number;
}

export interface TaskEnvironment {
  sandbox?: "local" | "docker";
  image?: string;
  verifierImage?: string;
  agentNetwork?: string;
}

export interface TaskContract {
  schema: 1;
  title?: string;
  goal: string;
  mode: "agent" | "patch";
  repo: {
    path: string;
    baseCommit: string;
  };
  candidatePatch?: string;
  agent: AgentConfig;
  limits: TaskLimits;
  allowedPaths: string[];
  protectedPaths?: string[];
  acceptance: {
    commands: AcceptanceCommand[];
    hiddenTests?: HiddenTestGroup[];
    repeat: number;
  };
  environment?: TaskEnvironment;
}

export interface TaskRecord {
  id: string;
  title: string;
  contract: TaskContract;
  contractHash: string;
  createdAt: string;
}

export interface RunRecord {
  id: string;
  taskId: string;
  agent: AgentConfig;
  mode: TaskContract["mode"];
  status: RunStatus;
  verdict: Verdict | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  summary: RunSummary | null;
  regressionId: string | null;
}

export interface UsageSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface PolicyViolation {
  path: string;
  rule: string;
  reason: string;
}

export interface CommandRunResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface CheckEvidence {
  name: string;
  command: string[];
  source: "acceptance" | "hidden";
  required: boolean;
  status: "pass" | "fail" | "unknown";
  stable: boolean;
  repeats: CommandRunResult[];
}

export interface VerificationReport {
  schema: 1;
  patchSha256: string;
  patchBytes: number;
  patchApplied: boolean;
  patchApplyError?: string;
  baseCommit: string;
  changedPaths: string[];
  policy: {
    allowedPaths: string[];
    protectedPaths: string[];
    violations: PolicyViolation[];
    passed: boolean;
  };
  checks: CheckEvidence[];
  hiddenTests: Array<{ group: string; files: Array<{ path: string; sha256: string }> }>;
  verdict: Verdict;
  reasons: string[];
  startedAt: string;
  durationMs: number;
  environment: {
    sandbox: "local" | "docker";
    image?: string;
    verifierImage?: string;
  };
}

export interface RunSummary {
  verdictReasons: string[];
  changedPaths?: string[];
  usage?: UsageSummary;
  agentExitCode?: number | null;
  agentTimedOut?: boolean;
  agentDurationMs?: number;
  verificationDurationMs?: number;
}

export interface ArtifactRecord {
  id: string;
  runId: string;
  taskId: string;
  kind: string;
  name: string;
  mime: string;
  sha256: string;
  size: number;
  createdAt: string;
  meta: Record<string, unknown>;
}

export interface EvidenceItem {
  id: string;
  runId: string;
  kind: string;
  name: string;
  status: "pass" | "fail" | "unknown" | "info" | "rejected";
  details: string;
  artifactSha256: string | null;
  required: boolean;
  createdAt: string;
}

export interface RegressionRecord {
  id: string;
  taskId: string;
  sourceRunId: string;
  title: string;
  notes: string;
  contract: TaskContract;
  sourceVerdict: Verdict | null;
  artifactHashes: string[];
  createdAt: string;
}

export interface RunEventRecord {
  id: number;
  runId: string;
  seq: number;
  ts: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface TaskDetail {
  task: TaskRecord;
  runs: RunRecord[];
  selectedRun: RunDetail | null;
}

export interface RunDetail {
  run: RunRecord;
  artifacts: ArtifactRecord[];
  evidence: EvidenceItem[];
  events: RunEventRecord[];
  verificationReport: unknown | null;
  task: TaskRecord;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function clampText(text: string, max = 4000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n...<truncated ${text.length - max} chars>`;
}

export function findWorkspaceRoot(start = process.cwd()): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, "pnpm-workspace.yaml")) ||
      fs.existsSync(path.join(dir, ".git"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start);
}

export function getDataDir(): string {
  const override = process.env.WORKBENCH_DATA_DIR || process.env.REPLAYLOOM_DATA_DIR;
  if (override) return path.resolve(override);
  return path.join(findWorkspaceRoot(), ".data");
}

export function getDbPath(): string {
  return path.join(getDataDir(), "workbench.sqlite");
}

export function getArtifactsDir(): string {
  return path.join(getDataDir(), "artifacts");
}

export function getWorkDir(): string {
  return path.join(getDataDir(), "work");
}

export function verdictToRunStatus(verdict: Verdict): RunStatus {
  switch (verdict) {
    case "PASS":
      return "passed";
    case "FAIL":
      return "failed";
    case "REJECTED":
      return "rejected";
    case "UNKNOWN":
    default:
      return "unknown";
  }
}

export function statusToVerdict(status: RunStatus): Verdict | null {
  switch (status) {
    case "passed":
      return "PASS";
    case "failed":
      return "FAIL";
    case "rejected":
      return "REJECTED";
    case "unknown":
      return "UNKNOWN";
    default:
      return null;
  }
}

export function mimeForName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".diff") || lower.endsWith(".patch")) return "text/x-diff; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".jsonl")) return "application/json; charset=utf-8";
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  if (lower.endsWith(".log") || lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "text/plain; charset=utf-8";
}
