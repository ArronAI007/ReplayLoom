#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { ArtifactStore } from "@replayloom/artifact-store";
import { getStore } from "@replayloom/task-runtime";
import { executeRun } from "./runner.ts";

const HELP = `Usage: replayloom-worker [options]

Options:
  --once            Claim and process queued runs until the queue is empty, then exit.
  --poll            Keep polling the queue (daemon mode).
  --interval <ms>   Poll interval in milliseconds (default: 1500).
  -h, --help        Show this help.

Environment:
  WORKBENCH_DATA_DIR   Shared SQLite + artifact directory (default: <repo>/.data)
  WORKBENCH_SANDBOX    local | docker (task environment.sandbox overrides)
`;

function parseArgs(argv: string[]) {
  const opts = { once: false, poll: false, interval: 1500, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--once") opts.once = true;
    else if (arg === "--poll") opts.poll = true;
    else if (arg === "--interval") {
      opts.interval = Math.max(100, Number(argv[++i]) || 1500);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (!opts.once && !opts.poll && !opts.help) opts.once = true;
  return opts;
}

async function drainQueue(): Promise<number> {
  const store = getStore();
  const artifactStore = new ArtifactStore();
  let processed = 0;
  for (;;) {
    const run = store.claimNextQueuedRun();
    if (!run) break;
    try {
      await executeRun(run, { store, artifactStore });
    } catch (err) {
      // executeRun is defensive, but never let one bad run kill the worker.
      console.error(`[worker] run ${run.id} crashed:`, err);
      try {
        store.finishRun(
          run.id,
          "UNKNOWN",
          { verdictReasons: [`worker crashed: ${err instanceof Error ? err.message : String(err)}`] },
          err instanceof Error ? err.message : String(err),
        );
      } catch {
        // ignore
      }
    }
    processed++;
  }
  return processed;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.once) {
    const count = await drainQueue();
    console.log(`[worker] processed ${count} run(s)`);
    return 0;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
    console.log("[worker] stopping after current poll...");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(`[worker] polling every ${opts.interval}ms (data dir shared with web)`);
  while (!stopping) {
    const count = await drainQueue();
    if (count > 0) console.log(`[worker] processed ${count} run(s)`);
    if (stopping) break;
    await sleep(opts.interval);
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`[worker] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 1;
  });
