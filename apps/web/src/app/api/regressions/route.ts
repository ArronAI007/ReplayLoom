import { NextResponse } from "next/server";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET() {
  const store = getStore();
  const regressions = store.listRegressions().map((regression) => ({
    ...regression,
    sourceRun: store.getRun(regression.sourceRunId),
  }));
  return NextResponse.json({ regressions });
}
