import { NextRequest, NextResponse } from "next/server";
import type { AgentConfig, AgentName } from "@replayloom/core";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

const ADAPTERS: AgentName[] = ["pi", "codex", "claude", "custom"];

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const store = getStore();
  const regression = store.getRegression(id);
  if (!regression) return NextResponse.json({ error: "regression not found" }, { status: 404 });
  const task = store.getTask(regression.taskId);
  if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });

  let body: { agent?: Partial<AgentConfig> } = {};
  try {
    body = (await req.json()) as { agent?: Partial<AgentConfig> };
  } catch {
    // optional body
  }
  const base = task.contract.agent;
  const adapter = (body.agent?.adapter ?? base.adapter) as AgentName;
  if (!ADAPTERS.includes(adapter)) {
    return NextResponse.json({ error: `unsupported adapter: ${String(adapter)}` }, { status: 400 });
  }
  const model =
    body.agent?.model !== undefined
      ? body.agent.model
      : adapter === base.adapter
        ? base.model
        : undefined;
  const command = body.agent?.command ?? (adapter === base.adapter ? base.command : undefined);
  const env = body.agent?.env ?? (adapter === base.adapter ? base.env : undefined);
  const agent: AgentConfig = {
    adapter,
    ...(model ? { model } : {}),
    ...(body.agent?.thinking !== undefined
      ? { thinking: body.agent.thinking }
      : adapter === base.adapter && base.thinking
        ? { thinking: base.thinking }
        : {}),
    ...(command?.length ? { command } : {}),
    ...(env ? { env } : {}),
  };
  if (adapter === "custom" && (!agent.command || agent.command.length === 0)) {
    return NextResponse.json({ error: "custom Agent 需要 command 数组" }, { status: 400 });
  }
  const run = store.createRun(task.id, agent, { regressionId: regression.id });
  return NextResponse.json({ run, runId: run.id, taskId: task.id }, { status: 201 });
}
