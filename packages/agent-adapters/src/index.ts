import fs from "node:fs";
import path from "node:path";
import { findWorkspaceRoot, type TaskContract, type UsageSummary } from "@replayloom/core";
import { agentPrompt } from "@replayloom/contracts";
import type { Sandbox } from "@replayloom/sandbox";

export interface AgentRunContext {
  contract: TaskContract;
  runId: string;
  workspace: string;
  artifactsDir: string;
  sandbox: Sandbox;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

export interface AgentRunResult {
  command: string[];
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
  promptPath: string;
  trajectoryPath?: string;
}

export interface TrajectorySummary {
  usage?: UsageSummary;
  toolCalls: Array<{
    toolName: string;
    args?: unknown;
    isError?: boolean;
    durationMs?: number;
  }>;
  assistantText?: string;
}

export interface AgentAdapter {
  readonly name: string;
  run(ctx: AgentRunContext): Promise<AgentRunResult>;
}

function parseCommand(
  template: string[],
  prompt: string,
  promptFile: string,
): string[] {
  return template.map((part) =>
    part.replaceAll("{prompt}", prompt).replaceAll("{prompt_file}", promptFile),
  );
}

function piRunnerHostPath(): string {
  return path.join(findWorkspaceRoot(), "src", "replayloom", "agent", "pi_runner.mjs");
}

export class PiAgentAdapter implements AgentAdapter {
  readonly name = "pi";

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    const { contract, artifactsDir, sandbox } = ctx;
    const prompt = agentPrompt(contract);
    const promptHost = path.join(artifactsDir, "prompt.md");
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(promptHost, prompt, "utf8");

    const promptPath = sandbox.artifactPath(artifactsDir, "prompt.md");
    const trajectoryHost = path.join(artifactsDir, "trajectory.jsonl");
    const trajectoryPath = sandbox.artifactPath(artifactsDir, "trajectory.jsonl");
    const runner = sandbox.toolPath(piRunnerHostPath());
    const command = [
      "node",
      runner,
      "--prompt-file",
      promptPath,
      "--events",
      trajectoryPath,
      ...(contract.agent.model ? ["--model", contract.agent.model] : []),
      ...(contract.agent.thinking ? ["--thinking", contract.agent.thinking] : []),
    ];
    ctx.onEvent?.("agent_command", { command, adapter: "pi" });
    const result = await sandbox.runCommand({
      workspace: ctx.workspace,
      artifactsDir,
      command,
      env: { ...(contract.agent.env ?? {}), REPLAYLOOM_TRAJECTORY: trajectoryPath },
      timeoutSec: contract.limits.timeoutSec,
      phase: "agent",
      image: contract.environment?.image,
    });
    return {
      command,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.error ? { error: result.error } : {}),
      promptPath: promptHost,
      ...(fs.existsSync(trajectoryHost) ? { trajectoryPath: trajectoryHost } : {}),
    };
  }
}

export class CliAgentAdapter implements AgentAdapter {
  constructor(
    readonly name: string,
    private readonly defaultCommand: string[],
    private readonly modelArgs: (model: string) => string[] = () => [],
  ) {}

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    const { contract, artifactsDir, sandbox } = ctx;
    const prompt = agentPrompt(contract);
    const promptHost = path.join(artifactsDir, "prompt.md");
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(promptHost, prompt, "utf8");
    const promptFile = sandbox.artifactPath(artifactsDir, "prompt.md");

    const template = contract.agent.command?.length ? contract.agent.command : this.defaultCommand;
    let command = parseCommand(template, prompt, promptFile);
    if (!template.some((p) => p.includes("{prompt}") || p.includes("{prompt_file}"))) {
      command = [...command, prompt];
    }
    if (contract.agent.model && !contract.agent.command?.length) {
      command = [...this.modelArgs(contract.agent.model), ...command];
    }
    ctx.onEvent?.("agent_command", { command, adapter: this.name });
    const result = await sandbox.runCommand({
      workspace: ctx.workspace,
      artifactsDir,
      command,
      env: contract.agent.env,
      timeoutSec: contract.limits.timeoutSec,
      phase: "agent",
      image: contract.environment?.image,
    });
    return {
      command,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.error ? { error: result.error } : {}),
      promptPath: promptHost,
    };
  }
}

export function getAgentAdapter(contract: TaskContract): AgentAdapter {
  switch (contract.agent.adapter) {
    case "pi":
      return new PiAgentAdapter();
    case "codex":
      return new CliAgentAdapter("codex", ["codex", "exec", "--full-auto", "{prompt}"], (model) => [
        "codex",
        "exec",
        "--full-auto",
        "--model",
        model,
        "{prompt}",
      ]);
    case "claude":
      return new CliAgentAdapter(
        "claude",
        ["claude", "-p", "{prompt}", "--dangerously-skip-permissions"],
        (model) => [
          "claude",
          "-p",
          "{prompt}",
          "--model",
          model,
          "--dangerously-skip-permissions",
        ],
      );
    case "custom":
      return new CliAgentAdapter("custom", ["{prompt}"]);
    default:
      throw new Error(`unsupported agent adapter: ${String(contract.agent.adapter)}`);
  }
}

export function summarizeTrajectory(trajectoryText: string): TrajectorySummary {
  const toolCalls = new Map<string, TrajectorySummary["toolCalls"][number]>();
  const order: string[] = [];
  const usage: UsageSummary = { totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let hasUsage = false;
  let assistantText: string | undefined;

  for (const line of trajectoryText.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event.type;
    if (type === "tool_execution_start") {
      const id = String(event.toolCallId ?? `call-${order.length}`);
      order.push(id);
      toolCalls.set(id, { toolName: String(event.toolName ?? "tool"), args: event.args });
    } else if (type === "tool_execution_end") {
      const id = String(event.toolCallId ?? "");
      const existing = toolCalls.get(id) ?? { toolName: String(event.toolName ?? "tool") };
      existing.isError = Boolean(event.isError);
      if (typeof event.durationMs === "number") existing.durationMs = event.durationMs;
      if (!toolCalls.has(id)) order.push(id);
      toolCalls.set(id, existing);
    } else if (type === "message_end") {
      const msg = event.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") continue;
      const mu = msg.usage as Record<string, unknown> | undefined;
      if (mu) {
        hasUsage = true;
        const cost = mu.cost as Record<string, unknown> | undefined;
        usage.inputTokens += Number(mu.input ?? 0);
        usage.outputTokens += Number(mu.output ?? 0);
        usage.totalTokens += Number(mu.totalTokens ?? Number(mu.input ?? 0) + Number(mu.output ?? 0));
        usage.costUsd += Number(cost?.total ?? 0);
      }
      const content = msg.content;
      if (Array.isArray(content)) {
        const text = content
          .filter((b): b is { type: string; text: string } => {
            const block = b as Record<string, unknown>;
            return block?.type === "text" && typeof block.text === "string";
          })
          .map((b) => b.text)
          .join("");
        if (text) assistantText = text;
      }
    }
  }
  return {
    ...(hasUsage ? { usage } : {}),
    toolCalls: order.map((id) => toolCalls.get(id)!).filter(Boolean),
    ...(assistantText ? { assistantText } : {}),
  };
}
