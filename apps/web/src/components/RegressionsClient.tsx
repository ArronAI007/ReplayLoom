"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AgentName, RegressionRecord, RunRecord } from "@replayloom/core";
import { formatTime, shortHash, verdictTone } from "../lib/format";

export interface RegressionListItem extends RegressionRecord {
  sourceRun: RunRecord | null;
  taskTitle?: string;
}

export function RegressionsClient({ items }: { items: RegressionListItem[] }) {
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<{ id: string; message: string } | null>(null);
  const [agents, setAgents] = useState<Record<string, AgentName>>({});
  const [models, setModels] = useState<Record<string, string>>({});

  if (items.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-10 text-center">
        <div className="text-sm font-medium text-zinc-600">回归库为空</div>
        <p className="mt-1 text-xs text-zinc-400">
          在任务运行页点击「保存当前运行到回归库」，把真实失败转成可跨 Agent 重跑的测试。
        </p>
        <Link href="/" className="mt-3 inline-block text-xs font-medium text-zinc-900 underline">
          前往任务 →
        </Link>
      </div>
    );
  }

  async function rerun(item: RegressionListItem) {
    setBusyId(item.id);
    setErrorId(null);
    try {
      const adapter = agents[item.id] ?? item.sourceRun?.agent.adapter ?? "pi";
      const model = models[item.id] ?? "";
      const res = await fetch(`/api/regressions/${item.id}/rerun`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: { adapter, ...(model.trim() ? { model: model.trim() } : {}) },
        }),
      });
      const data = (await res.json()) as {
        runId?: string;
        taskId?: string;
        error?: string;
      };
      if (!res.ok || !data.runId || !data.taskId) {
        setErrorId({ id: item.id, message: data.error ?? "重跑失败" });
        return;
      }
      router.push(`/tasks/${data.taskId}?run=${data.runId}`);
      router.refresh();
    } catch (err) {
      setErrorId({ id: item.id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      {items.map((item) => {
        const tone = verdictTone(item.sourceVerdict);
        const agent = agents[item.id] ?? item.sourceRun?.agent.adapter ?? "pi";
        return (
          <div key={item.id} className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-zinc-900">{item.title}</span>
                  <span
                    className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${tone.bg} ${tone.text} ${tone.border}`}
                  >
                    源结论 {item.sourceVerdict ?? "—"}
                  </span>
                  {item.sourceRun?.regressionId && (
                    <span className="text-[10px] text-zinc-400">（来源运行本身是回归重跑）</span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-600">
                  {item.contract.goal}
                </p>
                {item.notes && (
                  <p className="mt-1 rounded-md bg-zinc-50 px-2 py-1 text-xs text-zinc-600">
                    备注：{item.notes}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px] text-zinc-400">
                  <span>{formatTime(item.createdAt)}</span>
                  <span>reg={item.id}</span>
                  <span>task={item.taskId.slice(0, 12)}…</span>
                  <span>
                    源运行 {shortHash(item.sourceRunId)} · {item.sourceRun?.agent.adapter ?? "?"}
                    {item.sourceRun?.agent.model ? ` (${item.sourceRun.agent.model})` : ""}
                  </span>
                  <span>{item.artifactHashes.length} 个产物哈希</span>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">
                <Link
                  href={`/tasks/${item.taskId}?run=${item.sourceRunId}`}
                  className="text-xs font-medium text-zinc-600 underline decoration-dotted hover:text-zinc-900"
                >
                  查看任务与证据
                </Link>
                <div className="flex items-center gap-2">
                  <select
                    value={agent}
                    onChange={(e) =>
                      setAgents((prev) => ({ ...prev, [item.id]: e.target.value as AgentName }))
                    }
                    className="rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-xs outline-none focus:border-zinc-500"
                  >
                    <option value="pi">Pi</option>
                    <option value="codex">Codex</option>
                    <option value="claude">Claude</option>
                  </select>
                  <input
                    value={models[item.id] ?? ""}
                    onChange={(e) => setModels((prev) => ({ ...prev, [item.id]: e.target.value }))}
                    placeholder="模型（可选）"
                    className="w-32 rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-xs outline-none focus:border-zinc-500"
                  />
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => void rerun(item)}
                    className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-60"
                  >
                    {busyId === item.id ? "排队中…" : "用该 Agent 重跑"}
                  </button>
                </div>
                {errorId?.id === item.id && (
                  <div className="text-xs text-rose-600">{errorId.message}</div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
