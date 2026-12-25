import Link from "next/link";
import { findWorkspaceRoot } from "@replayloom/core";
import { getStore } from "@replayloom/task-runtime";
import { TaskForm } from "../components/TaskForm";
import { formatTime, statusLabel, statusTone, verdictTone } from "../lib/format";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const store = getStore();
  const tasks = store.listTasks(60);
  const regressionCount = store.listRegressions(200).length;
  const defaultRepoPath = process.env.WORKBENCH_DEFAULT_REPO || findWorkspaceRoot();

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-3xl">
            <div className="font-mono text-[11px] font-medium uppercase tracking-wide text-zinc-400">
              Verified Agent Workbench
            </div>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-zinc-900">
              用户给出目标，Agent 在隔离环境执行；系统独立验证结果
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-zinc-600">
              展示产物、证据和未完成项，并允许用不同 Agent 重新运行。核心闭环：
              <span className="mx-1 font-mono text-xs text-zinc-900">
                Task → Run → Sandbox → Artifact → Evidence → Verdict
              </span>
              。Agent 负责执行与取证，确定性检查器负责证明，Policy Engine 产生最终结论。
            </p>
          </div>
          <div className="flex gap-2">
            <Link
              href="/regressions"
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100"
            >
              回归库 · {regressionCount}
            </Link>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 text-[11px] text-zinc-500 sm:grid-cols-4">
          {[
            ["1. 任务", "目标 / 仓库 / 允许路径 / 验收标准"],
            ["2. 隔离执行", "Worker + Sandbox（local / docker）"],
            ["3. 独立验证", "隐藏测试 / 重复运行 / 路径策略"],
            ["4. 结论", "PASS / FAIL / UNKNOWN / REJECTED + 证据包"],
          ].map(([title, desc]) => (
            <div key={title} className="rounded-lg border border-zinc-100 bg-zinc-50/70 px-3 py-2">
              <div className="font-semibold text-zinc-700">{title}</div>
              <div className="mt-0.5">{desc}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <TaskForm defaultRepoPath={defaultRepoPath} />
        </div>

        <div className="lg:col-span-7">
          <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-zinc-900">任务</h2>
                <p className="mt-0.5 text-xs text-zinc-500">
                  以任务为中心：查看状态、结论、证据与产物，而不是聊天记录。
                </p>
              </div>
              <span className="text-[11px] text-zinc-400">{tasks.length} 个任务</span>
            </div>

            <div className="mt-4 space-y-2.5">
              {tasks.length === 0 && (
                <div className="rounded-xl border border-dashed border-zinc-300 p-10 text-center">
                  <div className="text-sm font-medium text-zinc-600">还没有任务</div>
                  <p className="mt-1 text-xs text-zinc-400">
                    在左侧填写目标与验收命令创建第一个任务；Worker 会接手执行并给出独立结论。
                  </p>
                </div>
              )}
              {tasks.map((task) => {
                const latest = task.latestRun;
                const tone = verdictTone(latest?.verdict);
                return (
                  <Link
                    key={task.id}
                    href={latest ? `/tasks/${task.id}?run=${latest.id}` : `/tasks/${task.id}`}
                    className="block rounded-xl border border-zinc-200 bg-white p-4 transition hover:border-zinc-400 hover:shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-zinc-900">{task.title}</div>
                        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-zinc-500">
                          {task.contract.goal}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <span
                          className={`inline-flex items-center rounded-lg border px-2.5 py-1 text-xs font-bold ${tone.bg} ${tone.text} ${tone.border}`}
                        >
                          {latest?.verdict ?? (latest ? statusLabel(latest.status) : "等待运行")}
                        </span>
                        {latest && (
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] ${statusTone(latest.status)}`}>
                            {statusLabel(latest.status)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
                      <span>{formatTime(task.createdAt)}</span>
                      <span>
                        {task.contract.mode === "patch" ? "补丁验证" : "Agent 执行"} ·{" "}
                        {latest?.agent.adapter ?? task.contract.agent.adapter}
                        {(latest?.agent.model ?? task.contract.agent.model)
                          ? ` (${latest?.agent.model ?? task.contract.agent.model})`
                          : ""}
                      </span>
                      <span>{task.runCount} 次运行</span>
                      <span className="font-mono">{task.id}</span>
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
