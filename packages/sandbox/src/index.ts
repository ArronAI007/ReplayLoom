import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { findWorkspaceRoot, type CommandRunResult } from "@replayloom/core";

export type SandboxMode = "local" | "docker";

export interface SandboxConfig {
  kind: SandboxMode;
  image?: string;
  verifierImage?: string;
  agentNetwork?: string;
  repoRoot?: string;
}

export interface RunCommandOptions {
  workspace: string;
  artifactsDir: string;
  command: string[];
  env?: Record<string, string>;
  timeoutSec: number;
  phase: "agent" | "verify";
  image?: string;
}

export interface SandboxResult extends CommandRunResult {
  timedOut: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface Sandbox {
  readonly kind: SandboxMode;
  /** Path usable inside the execution environment for a file in artifactsDir. */
  artifactPath(artifactsDir: string, name: string): string;
  /** Path usable inside the execution environment for a host tool (runner script). */
  toolPath(hostPath: string): string;
  /** Verify the sandbox backend is usable; throws if not. */
  ensureAvailable(): void;
  runCommand(opts: RunCommandOptions): Promise<SandboxResult>;
}

export class SandboxUnavailableError extends Error {}

const BASE_INHERIT = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHELL",
  "USER",
  "LOGNAME",
];

// Only model/auth configuration needed by the agent phase is passed through
// from the host environment. Verify phase gets none of these by default.
const AUTH_PREFIXES = [
  "ANTHROPIC_",
  "OPENAI_",
  "CLAUDE_",
  "CODEX_",
  "OPENCODE_",
  "PI_",
  "GEMINI_",
  "GOOGLE_",
  "OPENROUTER_",
  "XAI_",
  "DEEPSEEK_",
  "MISTRAL_",
  "GROQ_",
  "AZURE_",
  "AWS_",
];

export function buildCleanEnv(
  phase: "agent" | "verify",
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  const inherit = new Set(BASE_INHERIT);
  if (phase === "agent") {
    for (const key of Object.keys(process.env)) {
      if (AUTH_PREFIXES.some((prefix) => key.startsWith(prefix))) inherit.add(key);
    }
  }
  for (const key of inherit) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.TERM = "dumb";
  env.CI = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.REPLAYLOOM = "1";
  if (extra) Object.assign(env, extra);
  return env;
}

function spawnWithTimeout(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env: Record<string, string>;
    timeoutSec: number;
    onSpawn?: (child: ReturnType<typeof spawn>) => void;
  },
): Promise<SandboxResult & { killedByTimeout: boolean }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    opts.onSpawn?.(child);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(50, opts.timeoutSec * 1000));

    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        stdout,
        stderr: error ? `${stderr}${stderr ? "\n" : ""}${error}` : stderr,
        ...(error ? { error } : {}),
        killedByTimeout: timedOut,
      });
    };

    child.on("error", (err) => finish(null, `spawn failed: ${err.message}`));
    child.on("close", (code) => finish(code));
  });
}

function killTree(child: ReturnType<typeof spawn>) {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function gitCloneAt(repo: string, baseCommit: string, dest: string): void {
  const clone = spawnSync("git", ["clone", "--quiet", "--no-hardlinks", repo, dest], {
    encoding: "utf8",
  });
  if (clone.status !== 0) {
    throw new Error(`git clone failed: ${clone.stderr.trim()}`);
  }
  let checkout = spawnSync("git", ["-C", dest, "checkout", "--quiet", "--detach", baseCommit], {
    encoding: "utf8",
  });
  if (checkout.status !== 0) {
    spawnSync("git", ["-C", dest, "fetch", "--quiet", repo, baseCommit], { encoding: "utf8" });
    checkout = spawnSync("git", ["-C", dest, "checkout", "--quiet", "--detach", baseCommit], {
      encoding: "utf8",
    });
  }
  if (checkout.status !== 0) {
    throw new Error(`git checkout ${baseCommit} failed: ${checkout.stderr.trim()}`);
  }
  for (const [key, value] of [
    ["user.email", "workbench@local"],
    ["user.name", "ReplayLoom Workbench"],
  ]) {
    spawnSync("git", ["-C", dest, "config", key, value], { encoding: "utf8" });
  }
}

export class LocalSandbox implements Sandbox {
  readonly kind = "local" as const;

  ensureAvailable(): void {
    // Local process sandbox is always available; it isolates filesystem and env,
    // not OS/network. Use Docker for strong isolation.
  }

  artifactPath(_artifactsDir: string, name: string): string {
    return path.join(_artifactsDir, name);
  }

  toolPath(hostPath: string): string {
    return hostPath;
  }

  async runCommand(opts: RunCommandOptions): Promise<SandboxResult> {
    const env = buildCleanEnv(opts.phase, opts.env);
    const result = await spawnWithTimeout(opts.command[0], opts.command.slice(1), {
      cwd: opts.workspace,
      env,
      timeoutSec: opts.timeoutSec,
    });
    const { killedByTimeout: _k, ...rest } = result;
    return rest;
  }
}

export class DockerSandbox implements Sandbox {
  readonly kind = "docker" as const;
  private readonly repoRoot: string;

  constructor(private readonly config: SandboxConfig = { kind: "docker" }) {
    this.repoRoot = config.repoRoot ?? findWorkspaceRoot();
  }

  ensureAvailable(): void {
    const info = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10_000 });
    if (info.status !== 0) {
      throw new SandboxUnavailableError(
        `Docker daemon 不可用: ${(info.stderr || info.stdout || "docker info failed").trim().slice(0, 400)}`,
      );
    }
  }

  artifactPath(_artifactsDir: string, name: string): string {
    return path.posix.join("/artifacts", name);
  }

  toolPath(hostPath: string): string {
    const resolved = path.resolve(hostPath);
    const root = path.resolve(this.repoRoot);
    const rel = path.relative(root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return hostPath;
    return path.posix.join("/opt/replayloom", rel.split(path.sep).join("/"));
  }

  async runCommand(opts: RunCommandOptions): Promise<SandboxResult> {
    this.ensureAvailable();
    const prefix = `replayloom-${opts.phase}-${randomUUID().slice(0, 8)}`;
    const image =
      opts.image ??
      (opts.phase === "verify"
        ? this.config.verifierImage ?? this.config.image ?? "node:22-bookworm"
        : this.config.image ?? "node:22-bookworm");
    const env = buildCleanEnv(opts.phase, opts.env);
    env.HOME = "/root";
    env.TMPDIR = "/tmp";
    env.TMP = "/tmp";
    env.TEMP = "/tmp";
    env.PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    const args: string[] = ["run", "--rm", "--name", prefix, "--workdir", "/workspace"];
    args.push(
      "-v",
      `${path.resolve(opts.workspace)}:/workspace`,
      "-v",
      `${path.resolve(opts.artifactsDir)}:/artifacts`,
    );
    if (opts.phase === "agent") {
      // Mount the host Pi SDK runner + node_modules read-only so the Pi adapter works in Docker.
      const runnerRoot = path.resolve(this.repoRoot);
      args.push("-v", `${runnerRoot}:/opt/replayloom:ro`);
      const piAgentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
      if (fs.existsSync(piAgentDir)) {
        args.push("-v", `${piAgentDir}:/pi-agent:ro`);
        env.PI_CODING_AGENT_DIR = "/pi-agent";
      }
      args.push("--network", this.config.agentNetwork ?? "bridge");
    } else {
      args.push("--network", "none");
    }
    for (const [key, value] of Object.entries(env)) {
      args.push("-e", `${key}=${value}`);
    }
    args.push(image, ...opts.command);

    const result = await spawnWithTimeout("docker", args, {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      timeoutSec: opts.timeoutSec,
    });
    if (result.timedOut) {
      spawnSync("docker", ["rm", "-f", prefix], { stdio: "ignore" });
    }
    const { killedByTimeout: _k, ...rest } = result;
    return rest;
  }
}

export function createSandbox(config: SandboxConfig): Sandbox {
  return config.kind === "docker" ? new DockerSandbox(config) : new LocalSandbox();
}

export { gitCloneAt };
