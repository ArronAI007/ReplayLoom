import { NextRequest, NextResponse } from "next/server";
import { normalizeTaskInput, type TaskInput } from "@replayloom/contracts";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET() {
  const store = getStore();
  return NextResponse.json({ tasks: store.listTasks() });
}

export async function POST(req: NextRequest) {
  let body: TaskInput;
  try {
    body = (await req.json()) as TaskInput;
  } catch {
    return NextResponse.json({ errors: ["请求体不是有效 JSON"] }, { status: 400 });
  }
  const validation = normalizeTaskInput(body);
  if (!validation.ok || !validation.contract) {
    return NextResponse.json({ errors: validation.errors }, { status: 400 });
  }
  const store = getStore();
  const { task, run } = store.createTask(validation.contract);
  return NextResponse.json({ task, runId: run.id }, { status: 201 });
}
