import { NextResponse } from "next/server";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const detail = getStore().getRunDetail(id);
  if (!detail) return NextResponse.json({ error: "run not found" }, { status: 404 });
  return NextResponse.json(detail);
}
