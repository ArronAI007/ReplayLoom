import { NextRequest, NextResponse } from "next/server";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const store = getStore();
  const run = store.getRun(id);
  if (!run) return NextResponse.json({ error: "run not found" }, { status: 404 });
  let body: { title?: string; notes?: string } = {};
  try {
    body = (await req.json()) as { title?: string; notes?: string };
  } catch {
    // optional body
  }
  const regression = store.createRegression({
    taskId: run.taskId,
    sourceRunId: run.id,
    title: body.title,
    notes: body.notes,
  });
  return NextResponse.json({ regression }, { status: 201 });
}
