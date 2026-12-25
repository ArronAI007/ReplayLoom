import { NextRequest } from "next/server";
import { TERMINAL_RUN_STATUSES } from "@replayloom/core";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const store = getStore();
  const task = store.getTask(id);
  if (!task) return new Response("task not found", { status: 404 });

  const url = req.nextUrl;
  const runId = url.searchParams.get("runId") ?? store.listRuns(id)[0]?.id;
  if (!runId) return new Response("no runs", { status: 404 });

  let lastSeq = Number(url.searchParams.get("after") ?? 0);
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", close);
      send("hello", { runId, after: lastSeq });

      const tick = () => {
        if (closed) return;
        try {
          const events = store.listEvents(runId, lastSeq);
          for (const event of events) {
            lastSeq = event.seq;
            send("run-event", event);
          }
          const run = store.getRun(runId);
          if (run && TERMINAL_RUN_STATUSES.has(run.status)) {
            send("done", { status: run.status, verdict: run.verdict });
            close();
          }
        } catch (err) {
          send("error", { message: err instanceof Error ? err.message : String(err) });
          close();
        }
      };
      timer = setInterval(tick, 600);
      tick();
      req.signal.addEventListener("abort", () => {
        if (timer) clearInterval(timer);
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
