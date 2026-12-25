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
  const task = store.getTask(id);
  if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });

  let body: { agent?: Partial<AgentConfig> } = {};
  try {
    body = (await req.json()) as { agent?: Partial<AgentConfig> };
  } catch {
    // empty body is allowed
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
  const agent: AgentConfig = {
    adapter,
    ...(model ? { model } : {}),
    ...(body.agent?.thinking !== undefined
      ? { thinking: body.agent.thinking }
      : adapter === base.adapter && base.thinking
        ? { thinking: base.thinking }
        : {}),
    ...(body.agent?.command ?? (adapter === base.adapter ? base.command : undefined)
      ? { command: body.agent?.command ?? base.command }
      : {}),
    ...(body.agent?.env ?? (adapter === base.adapter ? base.env : undefined)
      ? { env: body.agent?.env ?? base.env }
      : {}),
  };
  if (adapter === "custom" && (!agent.command || agent.command.length === 0)) {
    return NextResponse.json({ error: "custom Agent 需要 command 数组" }, { status: 400 });
  }
  const run = store.createRun(id, agent);
  return NextResponse.json({ run, runId: run.id }, { status: 201 });
}
