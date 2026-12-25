import { notFound } from "next/navigation";
import { getStore } from "@replayloom/task-runtime";
import { TaskWorkbench } from "../../../components/TaskWorkbench";

export const dynamic = "force-dynamic";

export default async function TaskPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ run?: string }>;
}) {
  const { id } = await params;
  const { run } = await searchParams;
  const detail = getStore().getTaskDetail(id, run);
  if (!detail) notFound();
  return <TaskWorkbench key={detail.selectedRun?.run.id ?? "no-run"} initial={detail} />;
}
