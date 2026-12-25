"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type {
  AgentName,
  ArtifactRecord,
  EvidenceItem,
  RunDetail,
  RunEventRecord,
  TaskDetail,
} from "@replayloom/core";
import {
  eventSummary,
  formatBytes,
  formatDuration,
  formatTime,
  shortHash,
  statusLabel,
  statusTone,
  verdictTone,
} from "../lib/format";

const TERMINAL = new Set(["passed", "failed", "unknown", "rejected"]);

function EvidenceBadge({ status }: { status: string }) {
  const cls =
    status === "pass"
      ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : status === "fail"
        ? "bg-rose-50 text-rose-700 border-rose-200"
        : status === "unknown"
          ? "bg-amber-50 text-amber-700 border-amber-200"
          : status === "rejected"
            ? "bg-violet-50 text-violet-700 border-violet-200"
            : "bg-zinc-100 text-zinc-600 border-zinc-200";
  const label =
    status === "pass" ? "通过" : status === "fail" ? "失败" : status === "unknown" ? "未知" : status === "rejected" ? "拒绝" : "信息";
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${cls}`}>
      {label}
    </span>
  );
}

function Stat({ label, value, mono = false }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] font-medium uppercase tracking-wide text-zinc-400">{label}</div>
      <div className={`mt-0.5 truncate text-xs text-zinc-700 ${mono ? "font-mono" : ""}`}>{value}</div>
    </div>
  );
}

function EventTimeline({ events }: { events: RunEventRecord[] }) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const visible = events.slice(-160);
  return (
    <div className="scrollbar-thin max-h-[420px] space-y-1 overflow-y-auto pr-1">
      {visible.length === 0 && <div className="text-xs text-zinc-400">暂无事件</div>}
      {visible.map((event) => (
        <div key={event.id} className="rounded-lg border border-zinc-100 bg-zinc-50/60 px-2.5 py-1.5">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 shrink-0 font-mono text-[10px] text-zinc-400">
              {formatTime(event.ts).slice(-8)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="break-words text-xs text-zinc-700">
                {eventSummary(event.type, event.payload)}
              </div>
              <div className="mt-0.5 flex items-center gap-2">
                <span className="font-mono text-[10px] text-zinc-400">{event.type}</span>
                {event.type === "agent_tool" || event.type === "agent_command" ? (
                  <button
                    type="button"
                    onClick={() => setExpanded(expanded === event.id ? null : event.id)}
                    className="text-[10px] text-zinc-500 underline decoration-dotted hover:text-zinc-800"
                  >
                    {expanded === event.id ? "收起参数" : "查看参数"}
                  </button>
                ) : null}
              </div>
              {expanded === event.id && (
                <pre className="mt-1 max-h-40 overflow-auto rounded bg-zinc-900 p-2 font-mono text-[10px] leading-relaxed text-zinc-100">
                  {JSON.stringify(event.payload, null, 2)}
                </pre>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function ArtifactPreview({
  artifact,
  text,
  loading,
}: {
  artifact: ArtifactRecord;
  text: string | null;
  loading: boolean;
}) {
  const isImage = artifact.mime.startsWith("image/");
  return (
    <div id="artifact-preview" className="rounded-xl border border-zinc-300 bg-zinc-950 p-3 shadow-inner">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            {artifact.kind}
          </span>
          <span className="truncate font-mono text-xs text-zinc-200">{artifact.name}</span>
          <span className="shrink-0 font-mono text-[10px] text-zinc-500">{shortHash(artifact.sha256)}</span>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={`/api/artifacts/${artifact.sha256}?download=1&name=${encodeURIComponent(artifact.name)}`}
            className="rounded-md border border-zinc-700 px-2 py-1 text-[11px] text-zinc-200 transition hover:bg-zinc-800"
          >
            下载
          </a>
        </div>
      </div>
      {loading ? (
        <div className="py-8 text-center font-mono text-xs text-zinc-500">加载产物…</div>
      ) : isImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={`/api/artifacts/${artifact.sha256}`}
          alt={artifact.name}
          className="mx-auto max-h-[480px] rounded object-contain"
        />
      ) : (
        <pre className="scrollbar-thin max-h-[480px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-100">
          {text ?? ""}
        </pre>
      )}
    </div>
  );
}

export function TaskWorkbench({ initial }: { initial: TaskDetail }) {
  const router = useRouter();
  const [detail, setDetail] = useState<TaskDetail>(initial);
  const [previewSha, setPreviewSha] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [regNotes, setRegNotes] = useState("");
  const [savedRegression, setSavedRegression] = useState<string | null>(null);
  const [regBusy, setRegBusy] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [rerunAdapter, setRerunAdapter] = useState<AgentName>(initial.task.contract.agent.adapter);
  const [rerunModel, setRerunModel] = useState(initial.task.contract.agent.model ?? "");
  const [rerunThinking, setRerunThinking] = useState(initial.task.contract.agent.thinking ?? "");
  const [rerunBusy, setRerunBusy] = useState(false);
  const [rerunError, setRerunError] = useState<string | null>(null);

  const task = detail.task;
  const selected = detail.selectedRun;
  const run = selected?.run ?? null;
  const events = selected?.events ?? [];
  const artifacts = selected?.artifacts ?? [];
  const evidence = selected?.evidence ?? [];
  const active = Boolean(run && !TERMINAL.has(run.status));

  // Live updates via SSE while a run is active, with polling fallback on SSE error.
  useEffect(() => {
    if (!run || TERMINAL.has(run.status)) return;
    const runId = run.id;
    let cancelled = false;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    const refresh = async () => {
      if (cancelled) return;
      try {
        const res = await fetch(`/api/tasks/${task.id}?run=${runId}`, { cache: "no-store" });
        if (res.ok) {
          const next = (await res.json()) as TaskDetail;
          if (!cancelled) setDetail(next);
        }
      } catch {
        // keep previous state; polling/SSE will retry
      }
    };
    const es = new EventSource(`/api/tasks/${task.id}/events?runId=${runId}`);
    es.addEventListener("run-event", () => {
      void refresh();
    });
    es.addEventListener("done", () => {
      void refresh();
      es.close();
    });
    es.onerror = () => {
      es.close();
      if (!fallbackTimer) {
        fallbackTimer = setInterval(() => {
          void refresh();
        }, 1200);
      }
    };
    return () => {
      cancelled = true;
      es.close();
      if (fallbackTimer) clearInterval(fallbackTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, run?.id, run?.status]);

  // Load selected artifact preview.
  useEffect(() => {
    if (!previewSha) {
      setPreviewText(null);
      return;
    }
    const artifact = artifacts.find((a) => a.sha256 === previewSha);
    if (!artifact) return;
    if (artifact.mime.startsWith("image/")) {
      setPreviewText(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    fetch(`/api/artifacts/${previewSha}`, { cache: "force-cache" })
      .then((res) => res.text())
      .then((text) => {
        if (!cancelled) {
          setPreviewText(text);
          setPreviewLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewText("加载产物失败");
          setPreviewLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewSha, run?.id]);

  useEffect(() => {
    if (!previewSha) return;
    document.getElementById("artifact-preview")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [previewSha]);

  const previewArtifact = useMemo(
    () => artifacts.find((a) => a.sha256 === previewSha) ?? null,
    [artifacts, previewSha],
  );

  const verdict = run?.verdict ?? null;
  const tone = verdictTone(verdict);
  const reasons = run?.summary?.verdictReasons ?? [];
  const unfinished = evidence.filter(
    (item) => item.required && ["fail", "unknown", "rejected"].includes(item.status),
  );
  const lastStep = [...events]
    .reverse()
    .find((e) => e.type === "step" || e.type === "run_status" || e.type === "verification_complete");

  async function saveRegression() {
    if (!run) return;
    setRegBusy(true);
    setRegError(null);
    try {
      const res = await fetch(`/api/runs/${run.id}/regression`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: regNotes }),
      });
      const data = (await res.json()) as { regression?: { id: string }; error?: string };
      if (!res.ok || !data.regression) {
        setRegError(data.error ?? "保存失败");
        return;
      }
      setSavedRegression(data.regression.id);
    } catch (err) {
      setRegError(err instanceof Error ? err.message : String(err));
    } finally {
      setRegBusy(false);
    }
  }

  async function rerun() {
    setRerunBusy(true);
    setRerunError(null);
    try {
      const isPatchMode = task.contract.mode === "patch";
      const res = await fetch(`/api/tasks/${task.id}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isPatchMode
            ? {}
            : {
                agent: {
                  adapter: rerunAdapter,
                  ...(rerunModel.trim() ? { model: rerunModel.trim() } : {}),
                  ...(rerunThinking ? { thinking: rerunThinking } : {}),
                },
              },
        ),
      });
      const data = (await res.json()) as { runId?: string; error?: string };
      if (!res.ok || !data.runId) {
        setRerunError(data.error ?? "重新运行失败");
        return;
      }
      router.push(`/tasks/${task.id}?run=${data.runId}`);
      router.refresh();
    } catch (err) {
      setRerunError(err instanceof Error ? err.message : String(err));
    } finally {
      setRerunBusy(false);
    }
  }

  function openEvidenceArtifact(item: EvidenceItem) {
    if (!item.artifactSha256) return;
    setPreviewSha(item.artifactSha256);
  }

  return (
    <div className="space-y-5">
      {/* Header: goal / status / budget / time / agent */}
      <section className="rounded-xl border border-zinc-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link href="/" className="text-xs text-zinc-400 transition hover:text-zinc-700">
                ← 任务列表
              </Link>
              <span className="text-xs text-zinc-300">/</span>
              <span className="font-mono text-[11px] text-zinc-400">{task.id}</span>
            </div>
            <h1 className="mt-2 text-xl font-semibold tracking-tight text-zinc-900">{task.title}</h1>
            <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-zinc-600">
              {task.contract.goal}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2">
            <div className="flex items-center gap-2">
              {run && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${statusTone(run.status)}`}
                >
                  {active && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
                  {statusLabel(run.status)}
                </span>
              )}
              <span
                className={`inline-flex items-center rounded-lg border px-3 py-1 text-sm font-bold tracking-wide ${tone.bg} ${tone.text} ${tone.border}`}
              >
                {verdict ?? "待验证"}
              </span>
            </div>
            {run && (
              <div className="text-right text-[11px] text-zinc-400">
                创建 {formatTime(task.createdAt)}
                {run.finishedAt ? ` · 完成 ${formatTime(run.finishedAt)}` : ""}
              </div>
            )}
          </div>
        </div>

        {run && (
          <div className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-zinc-100 bg-zinc-50/70 p-3 sm:grid-cols-3 lg:grid-cols-6">
            <Stat
              label="执行 Agent"
              value={`${run.agent.adapter}${run.agent.model ? ` · ${run.agent.model}` : ""}`}
            />
            <Stat label="模式" value={task.contract.mode === "patch" ? "补丁验证" : "Agent 执行"} />
            <Stat label="基线" value={shortHash(task.contract.repo.baseCommit)} mono />
            <Stat
              label="耗时"
              value={formatDuration(
                run.startedAt && run.finishedAt
                  ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
                  : null,
              )}
            />
            <Stat
              label="Token / 成本"
              value={
                run.summary?.usage
                  ? `${run.summary.usage.totalTokens} tokens · $${run.summary.usage.costUsd.toFixed(4)}`
                  : "—"
              }
            />
            <Stat
              label="超时 / 预算"
              value={`${task.contract.limits.timeoutSec}s${
                task.contract.limits.budgetUsd !== undefined
                  ? ` / $${task.contract.limits.budgetUsd}`
                  : ""
              }`}
            />
          </div>
        )}

        {run?.error && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {run.error}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: runs, approvals/actions, timeline */}
        <div className="space-y-5 lg:col-span-4">
          <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-900">运行历史</h2>
              <span className="text-[11px] text-zinc-400">{detail.runs.length} 次</span>
            </div>
            <div className="mt-3 space-y-1.5">
              {detail.runs.map((r) => {
                const isSelected = r.id === run?.id;
                return (
                  <Link
                    key={r.id}
                    href={`/tasks/${task.id}?run=${r.id}`}
                    className={`block rounded-lg border px-2.5 py-2 transition ${
                      isSelected
                        ? "border-zinc-900 bg-zinc-900 text-white"
                        : "border-zinc-200 bg-white hover:bg-zinc-50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium">
                        {r.agent.adapter}
                        {r.agent.model ? ` · ${r.agent.model}` : ""}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          isSelected
                            ? "bg-white/15 text-white"
                            : r.verdict === "PASS"
                              ? "bg-emerald-50 text-emerald-700"
                              : r.verdict === "FAIL"
                                ? "bg-rose-50 text-rose-700"
                                : r.verdict === "REJECTED"
                                  ? "bg-violet-50 text-violet-700"
                                  : r.verdict === "UNKNOWN"
                                    ? "bg-amber-50 text-amber-700"
                                    : "bg-zinc-100 text-zinc-500"
                        }`}
                      >
                        {r.verdict ?? statusLabel(r.status)}
                      </span>
                    </div>
                    <div className={`mt-1 flex items-center justify-between text-[10px] ${isSelected ? "text-zinc-300" : "text-zinc-400"}`}>
                      <span>{formatTime(r.createdAt)}</span>
                      {r.regressionId && <span>回归重跑</span>}
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>

          <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-zinc-900">用另一个 Agent 重新运行</h2>
            {task.contract.mode === "patch" ? (
              <p className="mt-2 text-xs leading-relaxed text-zinc-500">
                该任务为「补丁验证」模式：重新运行会再次独立验证同一候选补丁。若要让另一个 Agent
                重新生成补丁，请新建一个 Agent 任务。
              </p>
            ) : (
              <p className="mt-1 text-xs text-zinc-500">
                同一目标与验收标准，在新沙箱中由另一个 Agent 生成补丁并重新独立验证。
              </p>
            )}
            {task.contract.mode === "agent" && (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <select
                  value={rerunAdapter}
                  onChange={(e) => setRerunAdapter(e.target.value as AgentName)}
                  className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-zinc-500"
                >
                  <option value="pi">Pi</option>
                  <option value="codex">Codex</option>
                  <option value="claude">Claude</option>
                </select>
                <input
                  value={rerunModel}
                  onChange={(e) => setRerunModel(e.target.value)}
                  placeholder="模型（可选）"
                  className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-zinc-500"
                />
              </div>
            )}
            {rerunError && <div className="mt-2 text-xs text-rose-600">{rerunError}</div>}
            <button
              type="button"
              disabled={rerunBusy}
              onClick={() => void rerun()}
              className="mt-3 w-full rounded-lg bg-zinc-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-60"
            >
              {rerunBusy
                ? "排队中…"
                : task.contract.mode === "patch"
                  ? "再次独立验证"
                  : "用所选 Agent 重新运行"}
            </button>
          </section>

          <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-semibold text-zinc-900">计划、步骤与工具调用</h2>
            <div className="mt-2 text-[11px] text-zinc-500">
              {lastStep
                ? eventSummary(lastStep.type, lastStep.payload)
                : active
                  ? "等待 Worker 接单…"
                  : "暂无步骤"}
            </div>
            <div className="mt-3">
              <EventTimeline events={events} />
            </div>
          </section>
        </div>

        {/* Right: verdict, evidence, artifacts */}
        <div className="space-y-5 lg:col-span-8">
          {selected && run ? (
            <>
              <section className={`rounded-xl border p-4 shadow-sm ${tone.border} ${tone.bg}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">
                      系统结论（Policy Engine + 确定性检查）
                    </div>
                    <div className={`mt-1 text-2xl font-bold tracking-tight ${tone.text}`}>
                      {verdict ?? "进行中"}
                    </div>
                    {reasons.length > 0 && (
                      <ul className="mt-2 space-y-0.5 text-xs text-zinc-700">
                        {reasons.map((reason, i) => (
                          <li key={i}>• {reason}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="text-right text-xs text-zinc-600">
                    <div className="font-mono text-[11px]">{run.id}</div>
                    <div className="mt-1">
                      {run.agent.adapter}
                      {run.agent.model ? ` · ${run.agent.model}` : ""}
                    </div>
                  </div>
                </div>
                {unfinished.length > 0 && (
                  <div className="mt-3 rounded-lg border border-white/60 bg-white/70 p-2.5">
                    <div className="text-[11px] font-semibold text-zinc-700">未完成 / 阻断项</div>
                    <ul className="mt-1 space-y-1">
                      {unfinished.map((item) => (
                        <li key={item.id} className="flex items-start gap-2 text-xs text-zinc-700">
                          <EvidenceBadge status={item.status} />
                          <span className="min-w-0 flex-1">{item.name}：{item.details}</span>
                          {item.artifactSha256 && (
                            <button
                              type="button"
                              onClick={() => openEvidenceArtifact(item)}
                              className="shrink-0 text-[11px] font-medium text-zinc-600 underline decoration-dotted hover:text-zinc-900"
                            >
                              证据
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-zinc-900">证据清单</h2>
                  <span className="text-[11px] text-zinc-400">{evidence.length} 项</span>
                </div>
                <p className="mt-1 text-[11px] text-zinc-400">
                  每一项都指向可下载的产物或日志；结论只由确定性检查与策略引擎产生。
                </p>
                <div className="mt-3 space-y-2">
                  {evidence.length === 0 && (
                    <div className="rounded-lg border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400">
                      {active ? "等待证据产生…" : "暂无证据"}
                    </div>
                  )}
                  {evidence.map((item) => (
                    <div
                      key={item.id}
                      id={`evidence-${item.id}`}
                      className="flex items-start gap-3 rounded-lg border border-zinc-100 bg-zinc-50/50 px-3 py-2"
                    >
                      <EvidenceBadge status={item.status} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-zinc-800">{item.name}</span>
                          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                            {item.kind}
                          </span>
                          {!item.required && (
                            <span className="text-[10px] text-zinc-400">可选</span>
                          )}
                        </div>
                        <div className="mt-0.5 break-words text-[11px] leading-relaxed text-zinc-600">
                          {item.details}
                        </div>
                      </div>
                      {item.artifactSha256 && (
                        <button
                          type="button"
                          onClick={() => openEvidenceArtifact(item)}
                          className="shrink-0 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-50"
                        >
                          查看证据
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-zinc-900">产物与证据文件</h2>
                  <span className="text-[11px] text-zinc-400">
                    {artifacts.length} 个版本 · content-addressed (sha256)
                  </span>
                </div>

                {previewArtifact && (
                  <div className="mt-3">
                    <ArtifactPreview artifact={previewArtifact} text={previewText} loading={previewLoading} />
                  </div>
                )}

                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {artifacts.length === 0 && (
                    <div className="col-span-full rounded-lg border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400">
                      {active ? "等待产物保存…" : "暂无产物"}
                    </div>
                  )}
                  {artifacts.map((artifact) => (
                    <div
                      key={artifact.id}
                      id={`artifact-${artifact.sha256}`}
                      className={`rounded-lg border px-3 py-2 transition ${
                        previewSha === artifact.sha256
                          ? "border-zinc-900 bg-zinc-50"
                          : "border-zinc-200 bg-white hover:bg-zinc-50"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setPreviewSha(artifact.sha256)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-2">
                            <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                              {artifact.kind}
                            </span>
                            <span className="truncate text-xs font-medium text-zinc-800">
                              {artifact.name}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-zinc-400">
                            <span>{shortHash(artifact.sha256)}</span>
                            <span>{formatBytes(artifact.size)}</span>
                            <span className="truncate text-zinc-300">{artifact.mime.split(";")[0]}</span>
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setPreviewSha(artifact.sha256)}
                            className="rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50"
                          >
                            查看
                          </button>
                          <a
                            href={`/api/artifacts/${artifact.sha256}?download=1&name=${encodeURIComponent(artifact.name)}`}
                            className="rounded border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-600 hover:bg-zinc-50"
                          >
                            下载
                          </a>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm">
                <h2 className="text-sm font-semibold text-zinc-900">保存为回归用例</h2>
                <p className="mt-1 text-xs text-zinc-500">
                  保存任务契约、隐藏验收测试与本次运行的产物哈希；之后可换 Pi / Codex / Claude
                  在干净环境重跑，比较修复与回归。
                </p>
                <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                  <input
                    value={regNotes}
                    onChange={(e) => setRegNotes(e.target.value)}
                    placeholder="备注（可选）：例如来自线上失败 #123"
                    className="flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs outline-none focus:border-zinc-500"
                  />
                  <button
                    type="button"
                    disabled={regBusy}
                    onClick={() => void saveRegression()}
                    className="shrink-0 rounded-lg border border-zinc-900 bg-white px-3 py-2 text-xs font-semibold text-zinc-900 transition hover:bg-zinc-900 hover:text-white disabled:opacity-60"
                  >
                    {regBusy ? "保存中…" : "保存当前运行到回归库"}
                  </button>
                </div>
                {savedRegression && (
                  <div className="mt-2 text-xs text-emerald-700">
                    已保存回归用例（{savedRegression}）。
                    <Link href="/regressions" className="ml-1 underline">
                      前往回归库 →
                    </Link>
                  </div>
                )}
                {regError && <div className="mt-2 text-xs text-rose-600">{regError}</div>}
              </section>
            </>
          ) : (
            <section className="rounded-xl border border-dashed border-zinc-300 bg-white p-10 text-center text-sm text-zinc-500">
              该任务还没有运行记录。
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
