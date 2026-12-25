import { NextRequest, NextResponse } from "next/server";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const runId = req.nextUrl.searchParams.get("run") ?? undefined;
  const detail = getStore().getTaskDetail(id, runId);
  if (!detail) return NextResponse.json({ error: "task not found" }, { status: 404 });
  return NextResponse.json(detail);
}
