import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  SCHEMA_VERSION,
  canonicalJson,
  sha256Hex,
  type AcceptanceCommand,
  type AgentConfig,
  type AgentName,
  type HiddenTestGroup,
  type TaskContract,
} from "@replayloom/core";

const AGENTS: readonly AgentName[] = ["pi", "codex", "claude", "custom"];

export interface TaskInput {
  title?: string;
  goal: string;
  mode?: "agent" | "patch";
  repo: { path: string; baseCommit: string };
  candidatePatch?: string;
  agent?: Partial<AgentConfig>;
  limits?: { timeoutSec?: number; budgetUsd?: number };
  allowedPaths?: string[];
  protectedPaths?: string[];
  acceptance: {
    commands?: AcceptanceCommand[];
    hiddenTests?: Array<{
      name: string;
      files?: Array<{ path: string; content?: string; sourcePath?: string }>;
      commands?: AcceptanceCommand[];
    }>;
    repeat?: number;
  };
  environment?: TaskContract["environment"];
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  contract?: TaskContract;
}

function resolveRepo(repoPath: string): string {
  const expanded = repoPath.startsWith("~")
    ? path.join(process.env.HOME ?? "", repoPath.slice(1))
    : repoPath;
  return path.resolve(expanded);
}

function git(repo: string, args: string[]) {
  return spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

export function normalizeTaskInput(input: TaskInput): ValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== "object") return { ok: false, errors: ["任务输入必须是对象"] };
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal) errors.push("goal 不能为空");

  const repoPath = typeof input.repo?.path === "string" ? resolveRepo(input.repo.path) : "";
  const baseCommit = typeof input.repo?.baseCommit === "string" ? input.repo.baseCommit.trim() : "";
  if (!repoPath) errors.push("repo.path 不能为空");
  if (!baseCommit) errors.push("repo.baseCommit 不能为空");
  if (repoPath) {
    if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
      errors.push(`repo.path 不存在或不是目录: ${repoPath}`);
    } else {
      const inside = git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.status !== 0 || inside.stdout.trim() !== "true") {
        errors.push(`repo.path 不是 git 仓库: ${repoPath}`);
      } else if (baseCommit) {
        const resolved = git(repoPath, ["rev-parse", "--verify", `${baseCommit}^{commit}`]);
        if (resolved.status !== 0) {
          errors.push(`无法解析基线提交: ${baseCommit}`);
        }
      }
    }
  }

  const mode = input.mode ?? (input.candidatePatch ? "patch" : "agent");
  if (mode !== "agent" && mode !== "patch") errors.push("mode 必须是 agent 或 patch");
  if (mode === "patch" && (!input.candidatePatch || !input.candidatePatch.trim())) {
    errors.push("patch 模式需要提供 candidatePatch");
  }

  const adapter = (input.agent?.adapter ?? "pi") as AgentName;
  if (!AGENTS.includes(adapter)) {
    errors.push(`不支持的 agent.adapter: ${String(adapter)}（可选 ${AGENTS.join(", ")}）`);
  }
  if (adapter === "custom" && mode === "agent") {
    const cmd = input.agent?.command;
    if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((x) => typeof x === "string")) {
      errors.push("custom Agent 需要 agent.command 字符串数组");
    }
  }
  const agent: AgentConfig = {
    adapter,
    ...(input.agent?.model ? { model: String(input.agent.model) } : {}),
    ...(input.agent?.thinking ? { thinking: String(input.agent.thinking) } : {}),
    ...(input.agent?.command ? { command: input.agent.command.map(String) } : {}),
    ...(input.agent?.env ? { env: input.agent.env } : {}),
  };

  const timeoutSec = Number(input.limits?.timeoutSec ?? 600);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) errors.push("limits.timeoutSec 必须为正数");
  const budgetUsd =
    input.limits?.budgetUsd === undefined ? undefined : Number(input.limits.budgetUsd);
  if (budgetUsd !== undefined && (!Number.isFinite(budgetUsd) || budgetUsd < 0)) {
    errors.push("limits.budgetUsd 必须为非负数");
  }

  let allowedPaths = Array.isArray(input.allowedPaths) && input.allowedPaths.length > 0
    ? input.allowedPaths.map(String).map((s) => s.trim()).filter(Boolean)
    : ["**"];
  if (allowedPaths.length === 0) allowedPaths = ["**"];
  const protectedPaths = Array.from(
    new Set(
      [
        ...(input.protectedPaths ?? []),
        ...(input.acceptance?.hiddenTests?.flatMap((g) => g.files?.map((f) => f.path) ?? []) ?? []),
      ]
        .map(String)
        .map((s) => s.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter(Boolean),
    ),
  );

  const repeat = Number(input.acceptance?.repeat ?? 2);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
    errors.push("acceptance.repeat 必须是 1-10 的整数");
  }

  const normalizeCommands = (cmds: AcceptanceCommand[] | undefined): AcceptanceCommand[] => {
    if (!cmds) return [];
    return cmds.map((cmd, i) => ({
      name: String(cmd.name || `check-${i + 1}`).trim(),
      command: Array.isArray(cmd.command) ? cmd.command.map(String) : [],
      ...(cmd.timeoutSec !== undefined ? { timeoutSec: Number(cmd.timeoutSec) } : {}),
      ...(cmd.required !== undefined ? { required: Boolean(cmd.required) } : {}),
    }));
  };
  const commands = normalizeCommands(input.acceptance?.commands);
  for (const cmd of commands) {
    if (!cmd.name) errors.push("验收命令缺少 name");
    if (cmd.command.length === 0) errors.push(`验收命令 ${cmd.name} 的 command 不能为空`);
    if (cmd.timeoutSec !== undefined && (!Number.isFinite(cmd.timeoutSec) || cmd.timeoutSec <= 0)) {
      errors.push(`验收命令 ${cmd.name} 的 timeoutSec 无效`);
    }
  }

  const hiddenTests: HiddenTestGroup[] = [];
  for (const [gi, group] of (input.acceptance?.hiddenTests ?? []).entries()) {
    const groupName = (group.name || `hidden-${gi + 1}`).trim();
    const files = [];
    for (const file of group.files ?? []) {
      if (!file.path) {
        errors.push(`隐藏测试组 ${groupName} 存在缺少 path 的文件`);
        continue;
      }
      let content = file.content;
      if (content === undefined && file.sourcePath) {
        const sourcePath = path.resolve(file.sourcePath);
        try {
          content = fs.readFileSync(sourcePath, "utf8");
        } catch {
          errors.push(`无法读取隐藏测试文件: ${sourcePath}`);
          continue;
        }
      }
      if (content === undefined) {
        errors.push(`隐藏测试文件 ${file.path} 需要 content 或 sourcePath`);
        continue;
      }
      const normalized = file.path.replace(/\\/g, "/").replace(/^\/+/, "");
      if (normalized.split("/").includes("..")) {
        errors.push(`隐藏测试路径非法: ${file.path}`);
        continue;
      }
      files.push({ path: normalized, content });
    }
    const groupCommands = normalizeCommands(group.commands);
    for (const cmd of groupCommands) {
      if (!cmd.name) errors.push("隐藏验收命令缺少 name");
      if (cmd.command.length === 0) errors.push(`隐藏验收命令 ${cmd.name} 的 command 不能为空`);
    }
    if (files.length === 0 && groupCommands.length === 0) {
      errors.push(`隐藏测试组 ${groupName} 至少需要 files 或 commands`);
    }
    hiddenTests.push({ name: groupName, files, ...(groupCommands.length ? { commands: groupCommands } : {}) });
  }

  const totalCommands =
    commands.length + hiddenTests.reduce((sum, g) => sum + (g.commands?.length ?? 0), 0);
  if (totalCommands === 0) {
    errors.push("至少需要一条验收命令或隐藏验收命令，独立验证器不会凭空给出 PASS");
  }

  if (errors.length > 0) return { ok: false, errors };

  const contract: TaskContract = {
    schema: SCHEMA_VERSION,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    goal,
    mode,
    repo: { path: repoPath, baseCommit },
    ...(input.candidatePatch ? { candidatePatch: input.candidatePatch } : {}),
    agent,
    limits: { timeoutSec, ...(budgetUsd !== undefined ? { budgetUsd } : {}) },
    allowedPaths,
    ...(protectedPaths.length ? { protectedPaths } : {}),
    acceptance: {
      commands,
      ...(hiddenTests.length ? { hiddenTests } : {}),
      repeat,
    },
    ...(input.environment ? { environment: input.environment } : {}),
  };
  return { ok: true, errors: [], contract };
}

export function contractHash(contract: TaskContract): string {
  return sha256Hex(canonicalJson(contract));
}

export function taskTitle(contract: TaskContract): string {
  if (contract.title?.trim()) return contract.title.trim();
  const firstLine = contract.goal.split("\n")[0]?.trim() ?? "Untitled task";
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

export function agentPrompt(contract: TaskContract): string {
  const lines: string[] = [];
  lines.push(contract.goal.trim());
  lines.push("");
  lines.push("You are working in the repository at the current working directory.");
  lines.push(`The repository is checked out at base commit ${contract.repo.baseCommit}.`);
  lines.push("Make the necessary code changes directly in the working tree. Do not commit unless asked.");
  if (contract.allowedPaths.length > 0) {
    lines.push("");
    lines.push("Allowed change paths (other paths are rejected by policy):");
    for (const p of contract.allowedPaths) lines.push(`- ${p}`);
  }
  if (contract.acceptance.commands.length > 0) {
    lines.push("");
    lines.push("Visible acceptance commands that will be run independently:");
    for (const cmd of contract.acceptance.commands) {
      lines.push(`- ${cmd.name}: ${cmd.command.map((x) => JSON.stringify(x)).join(" ")}`);
    }
  }
  return lines.join("\n") + "\n";
}
