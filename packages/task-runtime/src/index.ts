import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  getDbPath,
  newId,
  nowIso,
  statusToVerdict,
  verdictToRunStatus,
  type AgentConfig,
  type ArtifactRecord,
  type EvidenceItem,
  type RegressionRecord,
  type RunDetail,
  type RunEventRecord,
  type RunRecord,
  type RunStatus,
  type RunSummary,
  type TaskContract,
  type TaskDetail,
  type TaskRecord,
  type Verdict,
} from "@replayloom/core";
import { contractHash, taskTitle } from "@replayloom/contracts";

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : asString(value);
}

export interface TaskListItem extends TaskRecord {
  latestRun: RunRecord | null;
  runCount: number;
}

export class WorkbenchStore {
  readonly dbPath: string;
  readonly dataDir: string;
  readonly db: DatabaseSync;

  constructor(dbPath = getDbPath()) {
    this.dbPath = path.resolve(dbPath);
    this.dataDir = path.dirname(this.dbPath);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        contract_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        agent_json TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        verdict TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        error TEXT,
        summary_json TEXT,
        regression_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
      CREATE TABLE IF NOT EXISTS run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, seq);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        meta_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);
      CREATE TABLE IF NOT EXISTS evidence_items (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        details TEXT NOT NULL,
        artifact_sha256 TEXT,
        required INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence_items(run_id);
      CREATE TABLE IF NOT EXISTS regressions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        source_verdict TEXT,
        artifact_hashes_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  // ---------------------------------------------------------------- tasks

  createTask(contract: TaskContract, agentOverride?: AgentConfig): { task: TaskRecord; run: RunRecord } {
    const id = newId("task");
    const createdAt = nowIso();
    const hash = contractHash(contract);
    const title = taskTitle(contract);
    this.db
      .prepare(
        "INSERT INTO tasks (id, title, contract_json, contract_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, title, JSON.stringify(contract), hash, createdAt);
    const task: TaskRecord = { id, title, contract, contractHash: hash, createdAt };
    const run = this.createRun(id, agentOverride ?? contract.agent);
    return { task, run };
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(limit = 100): TaskListItem[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => {
      const task = this.mapTask(row);
      const runs = this.listRuns(task.id);
      return { ...task, latestRun: runs[0] ?? null, runCount: runs.length };
    });
  }

  private mapTask(row: Row): TaskRecord {
    return {
      id: asString(row.id),
      title: asString(row.title),
      contract: parseJson<TaskContract>(row.contract_json, {} as TaskContract),
      contractHash: asString(row.contract_hash),
      createdAt: asString(row.created_at),
    };
  }

  // ----------------------------------------------------------------- runs

  createRun(
    taskId: string,
    agent: AgentConfig,
    opts: { regressionId?: string | null; mode?: TaskContract["mode"] } = {},
  ): RunRecord {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    const id = newId("run");
    const createdAt = nowIso();
    const mode = opts.mode ?? task.contract.mode;
    this.db
      .prepare(
        `INSERT INTO runs (id, task_id, agent_json, mode, status, created_at, regression_id)
         VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
      )
      .run(id, taskId, JSON.stringify(agent), mode, createdAt, opts.regressionId ?? null);
    this.appendEvent(id, "run_queued", {
      agent: agent.adapter,
      model: agent.model ?? null,
      mode,
      ...(opts.regressionId ? { regressionId: opts.regressionId } : {}),
    });
    return this.getRun(id)!;
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRuns(taskId: string): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(taskId) as Row[];
    return rows.map((r) => this.mapRun(r));
  }

  private mapRun(row: Row): RunRecord {
    return {
      id: asString(row.id),
      taskId: asString(row.task_id),
      agent: parseJson<AgentConfig>(row.agent_json, { adapter: "pi" }),
      mode: asString(row.mode) as TaskContract["mode"],
      status: asString(row.status) as RunStatus,
      verdict: (row.verdict ? asString(row.verdict) : null) as Verdict | null,
      createdAt: asString(row.created_at),
      startedAt: asNullableString(row.started_at),
      finishedAt: asNullableString(row.finished_at),
      error: asNullableString(row.error),
      summary: row.summary_json ? parseJson<RunSummary | null>(row.summary_json, null) : null,
      regressionId: asNullableString(row.regression_id),
    };
  }

  claimNextQueuedRun(): RunRecord | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1")
        .get() as Row | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const runId = asString(row.id);
      const startedAt = nowIso();
      this.db
        .prepare("UPDATE runs SET status = 'preparing', started_at = ? WHERE id = ?")
        .run(startedAt, runId);
      this.db.exec("COMMIT");
      const run = this.getRun(runId)!;
      this.appendEvent(runId, "run_status", { status: "preparing", startedAt });
      return run;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setRunStatus(
    runId: string,
    status: RunStatus,
    patch: { error?: string | null; summary?: RunSummary | null; verdict?: Verdict | null } = {},
  ): RunRecord {
    const now = nowIso();
    const existing = this.getRun(runId);
    if (!existing) throw new Error(`run not found: ${runId}`);
    const verdict = patch.verdict !== undefined ? patch.verdict : existing.verdict;
    const summary = patch.summary !== undefined ? patch.summary : existing.summary;
    const error = patch.error !== undefined ? patch.error : existing.error;
    const terminal = ["passed", "failed", "unknown", "rejected"].includes(status);
    this.db
      .prepare(
        `UPDATE runs SET status = ?, verdict = ?, summary_json = ?, error = ?,
         finished_at = CASE WHEN ? = 1 THEN COALESCE(finished_at, ?) ELSE finished_at END
         WHERE id = ?`,
      )
      .run(
        status,
        verdict,
        summary ? JSON.stringify(summary) : null,
        error,
        terminal ? 1 : 0,
        now,
        runId,
      );
    this.appendEvent(runId, "run_status", {
      status,
      ...(verdict ? { verdict } : {}),
      ...(error ? { error } : {}),
    });
    return this.getRun(runId)!;
  }

  finishRun(
    runId: string,
    verdict: Verdict,
    summary: RunSummary,
    error: string | null = null,
  ): RunRecord {
    const status = verdictToRunStatus(verdict);
    return this.setRunStatus(runId, status, { verdict, summary, error });
  }

  // --------------------------------------------------------------- events

  appendEvent(runId: string, type: string, payload: Record<string, unknown> = {}): RunEventRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE run_id = ?")
        .get(runId) as Row | undefined;
      const seq = Number(row?.max_seq ?? 0) + 1;
      const ts = nowIso();
      this.db
        .prepare("INSERT INTO run_events (run_id, seq, ts, type, payload_json) VALUES (?, ?, ?, ?, ?)")
        .run(runId, seq, ts, type, JSON.stringify(payload));
      const idRow = this.db.prepare("SELECT last_insert_rowid() AS id").get() as Row;
      this.db.exec("COMMIT");
      return { id: Number(idRow.id), runId, seq, ts, type, payload };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listEvents(runId: string, afterSeq = 0): RunEventRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC")
      .all(runId, afterSeq) as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId: asString(row.run_id),
      seq: Number(row.seq),
      ts: asString(row.ts),
      type: asString(row.type),
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    }));
  }

  // ------------------------------------------------------------- artifacts

  addArtifact(input: {
    runId: string;
    taskId: string;
    kind: string;
    name: string;
    mime: string;
    sha256: string;
    size: number;
    meta?: Record<string, unknown>;
  }): ArtifactRecord {
    const id = newId("art");
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO artifacts (id, run_id, task_id, kind, name, mime, sha256, size, created_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.taskId,
        input.kind,
        input.name,
        input.mime,
        input.sha256,
        input.size,
        createdAt,
        JSON.stringify(input.meta ?? {}),
      );
    return {
      id,
      runId: input.runId,
      taskId: input.taskId,
      kind: input.kind,
      name: input.name,
      mime: input.mime,
      sha256: input.sha256,
      size: input.size,
      createdAt,
      meta: input.meta ?? {},
    };
  }

  getArtifactByHash(sha256: string): ArtifactRecord | null {
    const row = this.db
      .prepare("SELECT * FROM artifacts WHERE sha256 = ? ORDER BY created_at ASC LIMIT 1")
      .get(sha256) as Row | undefined;
    if (!row) return null;
    return {
      id: asString(row.id),
      runId: asString(row.run_id),
      taskId: asString(row.task_id),
      kind: asString(row.kind),
      name: asString(row.name),
      mime: asString(row.mime),
      sha256: asString(row.sha256),
      size: Number(row.size),
      createdAt: asString(row.created_at),
      meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
    };
  }

  listArtifacts(runId: string): ArtifactRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as Row[];
    return rows.map((row) => ({
      id: asString(row.id),
      runId: asString(row.run_id),
      taskId: asString(row.task_id),
      kind: asString(row.kind),
      name: asString(row.name),
      mime: asString(row.mime),
      sha256: asString(row.sha256),
      size: Number(row.size),
      createdAt: asString(row.created_at),
      meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
    }));
  }

  // -------------------------------------------------------------- evidence

  addEvidence(input: {
    runId: string;
    kind: string;
    name: string;
    status: EvidenceItem["status"];
    details: string;
    artifactSha256?: string | null;
    required?: boolean;
  }): EvidenceItem {
    const id = newId("ev");
    const createdAt = nowIso();
    const required = input.required ?? true;
    this.db
      .prepare(
        `INSERT INTO evidence_items (id, run_id, kind, name, status, details, artifact_sha256, required, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.kind,
        input.name,
        input.status,
        input.details,
        input.artifactSha256 ?? null,
        required ? 1 : 0,
        createdAt,
      );
    return {
      id,
      runId: input.runId,
      kind: input.kind,
      name: input.name,
      status: input.status,
      details: input.details,
      artifactSha256: input.artifactSha256 ?? null,
      required,
      createdAt,
    };
  }

  listEvidence(runId: string): EvidenceItem[] {
    const rows = this.db
      .prepare("SELECT * FROM evidence_items WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as Row[];
    return rows.map((row) => ({
      id: asString(row.id),
      runId: asString(row.run_id),
      kind: asString(row.kind),
      name: asString(row.name),
      status: asString(row.status) as EvidenceItem["status"],
      details: asString(row.details),
      artifactSha256: asNullableString(row.artifact_sha256),
      required: Number(row.required) === 1,
      createdAt: asString(row.created_at),
    }));
  }

  // ----------------------------------------------------------- regressions

  createRegression(input: {
    taskId: string;
    sourceRunId: string;
    title?: string;
    notes?: string;
    artifactHashes?: string[];
  }): RegressionRecord {
    const task = this.getTask(input.taskId);
    if (!task) throw new Error(`task not found: ${input.taskId}`);
    const sourceRun = this.getRun(input.sourceRunId);
    if (!sourceRun) throw new Error(`run not found: ${input.sourceRunId}`);
    const artifactHashes =
      input.artifactHashes ?? this.listArtifacts(input.sourceRunId).map((a) => a.sha256);
    const id = newId("reg");
    const createdAt = nowIso();
    const title = input.title?.trim() || task.title;
    const notes = input.notes?.trim() || "";
    this.db
      .prepare(
        `INSERT INTO regressions (id, task_id, source_run_id, title, notes, contract_json, source_verdict, artifact_hashes_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        task.id,
        sourceRun.id,
        title,
        notes,
        JSON.stringify(task.contract),
        sourceRun.verdict,
        JSON.stringify(artifactHashes),
        createdAt,
      );
    return {
      id,
      taskId: task.id,
      sourceRunId: sourceRun.id,
      title,
      notes,
      contract: task.contract,
      sourceVerdict: sourceRun.verdict,
      artifactHashes,
      createdAt,
    };
  }

  listRegressions(limit = 100): RegressionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM regressions ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => this.mapRegression(row));
  }

  getRegression(id: string): RegressionRecord | null {
    const row = this.db.prepare("SELECT * FROM regressions WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapRegression(row) : null;
  }

  private mapRegression(row: Row): RegressionRecord {
    return {
      id: asString(row.id),
      taskId: asString(row.task_id),
      sourceRunId: asString(row.source_run_id),
      title: asString(row.title),
      notes: asString(row.notes),
      contract: parseJson<TaskContract>(row.contract_json, {} as TaskContract),
      sourceVerdict: (row.source_verdict ? asString(row.source_verdict) : null) as Verdict | null,
      artifactHashes: parseJson<string[]>(row.artifact_hashes_json, []),
      createdAt: asString(row.created_at),
    };
  }

  // --------------------------------------------------------------- details

  getRunDetail(runId: string): RunDetail | null {
    const run = this.getRun(runId);
    if (!run) return null;
    const task = this.getTask(run.taskId);
    if (!task) return null;
    const artifacts = this.listArtifacts(runId);
    const evidence = this.listEvidence(runId);
    const events = this.listEvents(runId);
    let verificationReport: unknown | null = null;
    const reportArtifact = artifacts.find((a) => a.name === "verification-report.json");
    if (reportArtifact) {
      try {
        const blob = path.join(
          this.dataDir,
          "artifacts",
          "sha256",
          reportArtifact.sha256.slice(0, 2),
          reportArtifact.sha256,
        );
        if (fs.existsSync(blob)) {
          verificationReport = JSON.parse(fs.readFileSync(blob, "utf8"));
        }
      } catch {
        verificationReport = null;
      }
    }
    return { run, artifacts, evidence, events, verificationReport, task };
  }

  getTaskDetail(taskId: string, runId?: string): TaskDetail | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const runs = this.listRuns(taskId);
    const selected = runId ? runs.find((r) => r.id === runId) : runs[0];
    return {
      task,
      runs,
      selectedRun: selected ? this.getRunDetail(selected.id) : null,
    };
  }
}

let defaultStore: WorkbenchStore | null = null;
let defaultStorePath: string | null = null;

export function getStore(): WorkbenchStore {
  const dbPath = getDbPath();
  if (!defaultStore || defaultStorePath !== dbPath) {
    defaultStore?.close();
    defaultStore = new WorkbenchStore(dbPath);
    defaultStorePath = dbPath;
  }
  return defaultStore;
}

export function resetStoreForTests(): void {
  defaultStore?.close();
  defaultStore = null;
  defaultStorePath = null;
}

export function runVerdictToStatus(verdict: Verdict): RunStatus {
  return verdictToRunStatus(verdict);
}

export function runStatusToVerdict(status: RunStatus): Verdict | null {
  return statusToVerdict(status);
}
