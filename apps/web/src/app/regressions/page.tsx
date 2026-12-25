import { getStore } from "@replayloom/task-runtime";
import { RegressionsClient, type RegressionListItem } from "../../components/RegressionsClient";

export const dynamic = "force-dynamic";

export default function RegressionsPage() {
  const store = getStore();
  const items: RegressionListItem[] = store.listRegressions(200).map((regression) => {
    const sourceRun = store.getRun(regression.sourceRunId);
    const task = store.getTask(regression.taskId);
    return {
      ...regression,
      sourceRun,
      taskTitle: task?.title,
    };
  });

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
        <div className="font-mono text-[11px] font-medium uppercase tracking-wide text-zinc-400">
          Regression Library
        </div>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-zinc-900">回归库</h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-zinc-600">
          任何真实失败都可以保存为回归用例：输入、环境、隐藏验收条件与失败产物哈希被固定下来。
          之后换 Pi / Codex / Claude 或模型重新运行，比较哪些问题修复、哪些又出现。
        </p>
        <div className="mt-3 font-mono text-[11px] text-zinc-400">
          共 {items.length} 条回归用例
        </div>
      </section>
      <RegressionsClient items={items} />
    </div>
  );
}
