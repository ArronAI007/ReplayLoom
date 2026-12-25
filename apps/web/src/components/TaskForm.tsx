"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AcceptanceCommand, AgentName } from "@replayloom/core";
import type { TaskInput } from "@replayloom/contracts";

function splitCommand(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`命令 JSON 解析失败: ${trimmed}`);
    }
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
      throw new Error(`命令 JSON 必须是字符串数组: ${trimmed}`);
    }
    return parsed;
  }
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[++i];
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[++i];
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error(`命令中存在未闭合的引号: ${trimmed}`);
  if (current) tokens.push(current);
  return tokens;
}

function parseCommandLines(text: string): AcceptanceCommand[] {
  const commands: AcceptanceCommand[] = [];
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((line, index) => {
      const sep = line.indexOf("::");
      const name = (sep >= 0 ? line.slice(0, sep) : `check-${index + 1}`).trim() || `check-${index + 1}`;
      const cmdText = (sep >= 0 ? line.slice(sep + 2) : line).trim();
      const command = splitCommand(cmdText);
      if (command.length === 0) throw new Error(`验收命令 ${name} 为空`);
      commands.push({ name, command });
    });
  return commands;
}

interface Props {
  defaultRepoPath: string;
}

export function TaskForm({ defaultRepoPath }: Props) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<"agent" | "patch">("agent");
  const [repoPath, setRepoPath] = useState(defaultRepoPath);
  const [baseCommit, setBaseCommit] = useState("HEAD");
  const [candidatePatch, setCandidatePatch] = useState("");
  const [adapter, setAdapter] = useState<AgentName>("pi");
  const [model, setModel] = useState("");
  const [thinking, setThinking] = useState("");
  const [customCommand, setCustomCommand] = useState('["python3", "-c", "print(1)"]');
  const [timeoutSec, setTimeoutSec] = useState("300");
  const [budgetUsd, setBudgetUsd] = useState("");
  const [allowedPaths, setAllowedPaths] = useState("**");
  const [protectedPaths, setProtectedPaths] = useState("");
  const [commandsText, setCommandsText] = useState("");
  const [hiddenTestsText, setHiddenTestsText] = useState("");
  const [repeat, setRepeat] = useState("2");
  const [sandbox, setSandbox] = useState<"local" | "docker">("local");
  const [image, setImage] = useState("");
  const [verifierImage, setVerifierImage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  function fillExample() {
    setTitle("示例：验证基线仓库可运行");
    setGoal("确认仓库在基线提交上处于可运行状态，并输出 Node.js 版本作为验证信息。");
    setMode("agent");
    setAdapter("pi");
    setModel("");
    setAllowedPaths("**");
    setCommandsText("node-version :: node --version");
    setRepeat("2");
    setHiddenTestsText("");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErrors([]);
    try {
      const commands = parseCommandLines(commandsText);
      let hiddenTests: TaskInput["acceptance"]["hiddenTests"];
      if (hiddenTestsText.trim()) {
        hiddenTests = JSON.parse(hiddenTestsText) as TaskInput["acceptance"]["hiddenTests"];
        if (!Array.isArray(hiddenTests)) throw new Error("隐藏验收测试必须是 JSON 数组");
      }
      let agentCommand: string[] | undefined;
      if (adapter === "custom") {
        const parsed = JSON.parse(customCommand) as unknown;
        if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
          throw new Error("custom Agent 命令必须是字符串数组 JSON");
        }
        agentCommand = parsed;
      }
      const paths = allowedPaths
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const protectedList = protectedPaths
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);

      const input: TaskInput = {
        title: title.trim() || undefined,
        goal: goal.trim(),
        mode,
        repo: { path: repoPath.trim(), baseCommit: baseCommit.trim() },
        ...(mode === "patch" ? { candidatePatch } : {}),
        agent: {
          adapter,
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(thinking.trim() ? { thinking: thinking.trim() } : {}),
          ...(agentCommand ? { command: agentCommand } : {}),
        },
        limits: {
          timeoutSec: Number(timeoutSec),
          ...(budgetUsd.trim() ? { budgetUsd: Number(budgetUsd) } : {}),
        },
        allowedPaths: paths.length ? paths : ["**"],
        ...(protectedList.length ? { protectedPaths: protectedList } : {}),
        acceptance: {
          commands,
          ...(hiddenTests?.length ? { hiddenTests } : {}),
          repeat: Number(repeat),
        },
        ...(sandbox !== "local" || image.trim() || verifierImage.trim()
          ? {
              environment: {
                sandbox,
                ...(image.trim() ? { image: image.trim() } : {}),
                ...(verifierImage.trim() ? { verifierImage: verifierImage.trim() } : {}),
              },
            }
          : {}),
      };
      setSubmitting(true);
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const data = (await res.json()) as { task?: { id: string }; runId?: string; errors?: string[]; error?: string };
      if (!res.ok) {
        setErrors(data.errors ?? [data.error ?? `创建失败 (${res.status})`]);
        return;
      }
      router.push(`/tasks/${data.task!.id}?run=${data.runId}`);
    } catch (err) {
      setErrors([err instanceof Error ? err.message : String(err)]);
    } finally {
      setSubmitting(false);
    }
  }

  const inputClass =
    "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 shadow-sm outline-none transition placeholder:text-zinc-400 focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200";
  const labelClass = "mb-1 block text-xs font-medium text-zinc-600";

  return (
    <form onSubmit={submit} className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-900">创建任务</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            定义目标、允许范围与独立验收标准；Worker 在隔离环境执行，系统给出可追溯结论。
          </p>
        </div>
        <button
          type="button"
          onClick={fillExample}
          className="shrink-0 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-100"
        >
          填入示例
        </button>
      </div>

      {errors.length > 0 && (
        <div className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
          <div className="font-semibold">无法创建任务</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {errors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-4">
        <div>
          <label className={labelClass} htmlFor="goal">
            要完成什么（目标）
          </label>
          <textarea
            id="goal"
            required
            rows={3}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="例如：修复导出逻辑，使 tests/test_export.py 全部通过。"
            className={inputClass}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelClass} htmlFor="title">
              标题（可选）
            </label>
            <input
              id="title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="任务标题"
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="mode">
              任务模式
            </label>
            <select
              id="mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as "agent" | "patch")}
              className={inputClass}
            >
              <option value="agent">Agent 现场执行并产出变更</option>
              <option value="patch">独立验证已有候选补丁</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelClass} htmlFor="repo">
              Git 仓库路径
            </label>
            <input
              id="repo"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/path/to/repo"
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="base">
              基线提交（commit / ref）
            </label>
            <input
              id="base"
              value={baseCommit}
              onChange={(e) => setBaseCommit(e.target.value)}
              placeholder="HEAD 或 abc1234"
              className={inputClass}
            />
          </div>
        </div>

        {mode === "patch" && (
          <div>
            <label className={labelClass} htmlFor="patch">
              候选补丁（unified diff）
            </label>
            <textarea
              id="patch"
              required
              rows={6}
              value={candidatePatch}
              onChange={(e) => setCandidatePatch(e.target.value)}
              placeholder="diff --git a/... b/..."
              className={`${inputClass} font-mono text-xs`}
            />
          </div>
        )}

        <details className="rounded-lg border border-zinc-200 bg-zinc-50/60 p-3" open={mode === "agent"}>
          <summary className="cursor-pointer text-xs font-semibold text-zinc-700">
            Agent 配置（执行与取证）
          </summary>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={labelClass} htmlFor="adapter">
                Agent 适配器
              </label>
              <select
                id="adapter"
                value={adapter}
                onChange={(e) => setAdapter(e.target.value as AgentName)}
                className={inputClass}
              >
                <option value="pi">Pi（@earendil-works/pi-coding-agent）</option>
                <option value="codex">Codex CLI</option>
                <option value="claude">Claude Code</option>
                <option value="custom">Custom 命令</option>
              </select>
            </div>
            <div>
              <label className={labelClass} htmlFor="model">
                模型（可选）
              </label>
              <input
                id="model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="provider/model[:thinking]"
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor="thinking">
                思考等级（可选）
              </label>
              <select
                id="thinking"
                value={thinking}
                onChange={(e) => setThinking(e.target.value)}
                className={inputClass}
              >
                <option value="">默认</option>
                {["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass} htmlFor="timeout">
                单次执行超时（秒）
              </label>
              <input
                id="timeout"
                type="number"
                min={1}
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(e.target.value)}
                className={inputClass}
              />
            </div>
            {adapter === "custom" && (
              <div className="sm:col-span-2">
                <label className={labelClass} htmlFor="custom-cmd">
                  Custom Agent 命令（JSON 字符串数组，支持 {"{prompt}"} / {"{prompt_file}"}）
                </label>
                <textarea
                  id="custom-cmd"
                  rows={2}
                  value={customCommand}
                  onChange={(e) => setCustomCommand(e.target.value)}
                  className={`${inputClass} font-mono text-xs`}
                />
              </div>
            )}
          </div>
        </details>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelClass} htmlFor="allowed">
              允许修改路径（每行一个 glob）
            </label>
            <textarea
              id="allowed"
              rows={2}
              value={allowedPaths}
              onChange={(e) => setAllowedPaths(e.target.value)}
              placeholder={"src/**\ntests/**"}
              className={`${inputClass} font-mono text-xs`}
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="protected">
              受保护路径（可选，每行一个；隐藏测试路径自动加入）
            </label>
            <textarea
              id="protected"
              rows={2}
              value={protectedPaths}
              onChange={(e) => setProtectedPaths(e.target.value)}
              placeholder={".github/**"}
              className={`${inputClass} font-mono text-xs`}
            />
          </div>
        </div>

        <div>
          <label className={labelClass} htmlFor="commands">
            可见验收命令（每行：名称 :: 命令；命令可写 shell 风格或 JSON 数组）
          </label>
          <textarea
            id="commands"
            rows={3}
            value={commandsText}
            onChange={(e) => setCommandsText(e.target.value)}
            placeholder={'unit-tests :: pytest -q\nlint :: ["npm", "run", "lint"]'}
            className={`${inputClass} font-mono text-xs`}
          />
        </div>

        <details className="rounded-lg border border-zinc-200 bg-zinc-50/60 p-3">
          <summary className="cursor-pointer text-xs font-semibold text-zinc-700">
            高级：隐藏验收测试 / 稳定性重复 / 沙箱
          </summary>
          <div className="mt-3 space-y-3">
            <div>
              <label className={labelClass} htmlFor="hidden">
                隐藏验收测试（JSON 数组；仅注入独立验证工作区，Agent 不可见）
              </label>
              <textarea
                id="hidden"
                rows={4}
                value={hiddenTestsText}
                onChange={(e) => setHiddenTestsText(e.target.value)}
                placeholder={`[{"name":"hidden","files":[{"path":"tests/hidden.test.mjs","content":"..."}],"commands":[{"name":"hidden-test","command":["node","--test","tests/hidden.test.mjs"]}]}]`}
                className={`${inputClass} font-mono text-xs`}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="repeat">
                  每条检查重复运行次数（1-10，用于识别不稳定）
                </label>
                <input
                  id="repeat"
                  type="number"
                  min={1}
                  max={10}
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor="budget">
                  预算（USD，可选，仅展示/记录）
                </label>
                <input
                  id="budget"
                  type="number"
                  min={0}
                  step="0.01"
                  value={budgetUsd}
                  onChange={(e) => setBudgetUsd(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className={labelClass} htmlFor="sandbox">
                  沙箱
                </label>
                <select
                  id="sandbox"
                  value={sandbox}
                  onChange={(e) => setSandbox(e.target.value as "local" | "docker")}
                  className={inputClass}
                >
                  <option value="local">local（本地隔离进程）</option>
                  <option value="docker">docker（容器隔离）</option>
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="image">
                  Agent 镜像（可选）
                </label>
                <input
                  id="image"
                  value={image}
                  onChange={(e) => setImage(e.target.value)}
                  placeholder="node:22-bookworm"
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass} htmlFor="vimage">
                  验证镜像（可选）
                </label>
                <input
                  id="vimage"
                  value={verifierImage}
                  onChange={(e) => setVerifierImage(e.target.value)}
                  placeholder="node:22-bookworm"
                  className={inputClass}
                />
              </div>
            </div>
          </div>
        </details>
      </div>

      <button
        type="submit"
        disabled={submitting}
        className="mt-5 w-full rounded-lg bg-zinc-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {submitting ? "正在创建并排队…" : "创建任务并执行"}
      </button>
      <p className="mt-2 text-center text-[11px] text-zinc-400">
        创建后由独立 Worker 进程执行；请确保 Worker 已启动（pnpm dev）。
      </p>
    </form>
  );
}
