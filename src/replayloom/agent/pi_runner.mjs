#!/usr/bin/env node
/**
 * ReplayLoom Pi agent runner.
 *
 * Runs one headless task through @earendil-works/pi-coding-agent's SDK using a
 * clean, in-memory session. Final assistant text goes to stdout, diagnostics to
 * stderr, and structured session events to a JSONL trajectory file.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const USAGE = `Usage: replayloom-pi-agent [options] [prompt]

Runs one Pi coding agent session in the current working directory using an
in-memory session (no persistent session files).

Options:
  --prompt <text>          Task prompt text.
  --prompt-file <path>     Read the task prompt from a file.
  --events <path>          Write structured session events as JSONL (default: $REPLAYLOOM_TRAJECTORY).
  --model <pattern>        Model id or provider/id, optional :thinking suffix.
  --provider <id>          Restrict model lookup to a provider (requires --model).
  --thinking <level>       off|minimal|low|medium|high|xhigh|max.
  --tools <list>           Comma-separated tool allowlist (e.g. read,bash,edit,write).
  --exclude-tools <list>   Comma-separated tool denylist.
  --no-tools               Disable all tools.
  --agent-dir <dir>        Pi config dir (default: ~/.pi/agent or $PI_CODING_AGENT_DIR).
  --cwd <dir>              Working directory (default: process.cwd()).
  -h, --help               Show this help.
`;

function parseArgs(argv) {
  const opts = {
    prompt: undefined,
    promptFile: undefined,
    events: undefined,
    model: undefined,
    provider: undefined,
    thinking: undefined,
    tools: undefined,
    excludeTools: undefined,
    noTools: false,
    agentDir: undefined,
    cwd: undefined,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--prompt":
        opts.prompt = next();
        break;
      case "--prompt-file":
        opts.promptFile = next();
        break;
      case "--events":
        opts.events = next();
        break;
      case "--model":
        opts.model = next();
        break;
      case "--provider":
        opts.provider = next();
        break;
      case "--thinking":
        opts.thinking = next();
        break;
      case "--tools":
        opts.tools = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--exclude-tools":
        opts.excludeTools = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--no-tools":
        opts.noTools = true;
        break;
      case "--agent-dir":
        opts.agentDir = next();
        break;
      case "--cwd":
        opts.cwd = next();
        break;
      case "--":
        positional.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
        positional.push(arg);
    }
  }
  if (opts.help) return opts;

  if (opts.prompt !== undefined && opts.promptFile !== undefined) {
    throw new Error("use either --prompt or --prompt-file, not both");
  }
  if (opts.promptFile !== undefined) {
    const filePath = path.resolve(opts.promptFile);
    opts.prompt = fs.readFileSync(filePath, "utf8");
  } else if (opts.prompt === undefined) {
    if (positional.length === 0) {
      throw new Error("missing prompt: pass --prompt, --prompt-file or a positional prompt");
    }
    opts.prompt = positional.join(" ");
  }
  if (opts.provider !== undefined && opts.model === undefined) {
    throw new Error("--provider requires --model");
  }
  if (opts.thinking !== undefined && !THINKING_LEVELS.has(opts.thinking)) {
    throw new Error(
      `invalid --thinking level: ${opts.thinking} (expected ${[...THINKING_LEVELS].join("|")})`,
    );
  }
  return opts;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

async function loadSdk() {
  const candidates = [];
  const add = (spec) => {
    if (spec && !candidates.includes(spec)) candidates.push(spec);
  };

  // 1. Explicit override pointing at the package entry or package directory.
  const override = process.env.PI_CODING_AGENT_MODULE;
  if (override) {
    const resolved = path.resolve(override);
    const entry = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
      ? path.join(resolved, "dist", "index.js")
      : resolved;
    add(pathToFileURL(entry).href);
  }

  // 2. Normal Node resolution (after `npm install` in the ReplayLoom repo).
  add("@earendil-works/pi-coding-agent");

  // 3. Managed Pi installation (~/.pi/agent/install/releases/<version>).
  const piAgentDir =
    process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const versionFile = path.join(piAgentDir, "install", "current-version");
  if (isFile(versionFile)) {
    try {
      const version = fs.readFileSync(versionFile, "utf8").trim();
      const pkg = path.join(
        piAgentDir,
        "install",
        "releases",
        version,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
      );
      if (isFile(path.join(pkg, "dist", "index.js"))) {
        add(pathToFileURL(path.join(pkg, "dist", "index.js")).href);
      }
    } catch {
      // Ignore malformed managed install metadata and keep trying other paths.
    }
  }

  let lastError;
  for (const spec of candidates) {
    try {
      return await import(spec);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    "cannot load @earendil-works/pi-coding-agent. Run `npm install --ignore-scripts` in the " +
      "ReplayLoom repo, or set PI_CODING_AGENT_MODULE to the package entry point. Tried: " +
      candidates.join(", ") +
      `. Last error: ${lastError?.message ?? lastError}`,
  );
}

function splitModelSpec(spec) {
  const parts = spec.split("/");
  let provider;
  let modelPart;
  if (parts.length > 1) {
    provider = parts[0];
    modelPart = parts.slice(1).join("/");
  } else {
    modelPart = parts[0];
  }
  let thinking;
  const idx = modelPart.lastIndexOf(":");
  if (idx > 0) {
    const suffix = modelPart.slice(idx + 1);
    if (THINKING_LEVELS.has(suffix)) {
      thinking = suffix;
      modelPart = modelPart.slice(0, idx);
    }
  }
  return { provider, modelPart, thinking };
}

function pickModel(runtime, spec, providerFlag) {
  const parsed = splitModelSpec(spec);
  const provider = providerFlag || parsed.provider;
  let models = [];
  try {
    models = runtime.getAllModels(provider ? provider : undefined) ?? [];
  } catch (err) {
    throw new Error(`cannot list Pi models: ${err?.message ?? err}`);
  }
  if (models.length === 0) {
    throw new Error(
      `no Pi models available${provider ? ` for provider "${provider}"` : ""}. ` +
        "Configure credentials/models in Pi or pass --agent-dir.",
    );
  }
  const target = parsed.modelPart;
  const exact = models.filter(
    (m) =>
      m.id === target ||
      `${m.provider}/${m.id}` === spec ||
      (provider && m.provider === provider && m.id === target),
  );
  let chosen;
  if (exact.length === 1) {
    chosen = exact[0];
  } else if (exact.length > 1) {
    throw new Error(
      `model "${spec}" is ambiguous: ${exact
        .slice(0, 8)
        .map((m) => `${m.provider}/${m.id}`)
        .join(", ")}`,
    );
  } else {
    const needle = target.toLowerCase();
    const fuzzy = models.filter(
      (m) =>
        String(m.id).toLowerCase().includes(needle) ||
        String(m.name ?? "").toLowerCase().includes(needle),
    );
    if (fuzzy.length === 1) {
      chosen = fuzzy[0];
    } else if (fuzzy.length === 0) {
      throw new Error(
        `no model matches "${spec}". Available: ${models
          .slice(0, 12)
          .map((m) => `${m.provider}/${m.id}`)
          .join(", ")}`,
      );
    } else {
      throw new Error(
        `model "${spec}" is ambiguous; matches: ${fuzzy
          .slice(0, 12)
          .map((m) => `${m.provider}/${m.id}`)
          .join(", ")}`,
      );
    }
  }
  return { model: chosen, thinking: parsed.thinking };
}

function safeStringify(value) {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
}

function sanitizeEvent(event) {
  // Mirror Pi's JSON-mode wire format: drop cumulative snapshots from streaming
  // updates so trajectory size stays linear instead of quadratic.
  if (event && event.type === "message_update") {
    const { message: _message, ...rest } = event;
    if (rest.assistantMessageEvent && typeof rest.assistantMessageEvent === "object") {
      const { partial: _partial, ...ame } = rest.assistantMessageEvent;
      return { ...rest, assistantMessageEvent: ame };
    }
    return rest;
  }
  return event;
}

function makeEventWriter(eventsPath) {
  if (!eventsPath) return { enabled: false, write() {} };
  const resolved = path.resolve(eventsPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, "");
  return {
    enabled: true,
    path: resolved,
    write(event) {
      fs.appendFileSync(resolved, safeStringify(sanitizeEvent(event)) + "\n");
    },
  };
}

function extractAssistantText(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const sdk = await loadSdk();
  const { createAgentSession, SessionManager, ModelRuntime } = sdk;
  if (typeof createAgentSession !== "function" || !SessionManager) {
    throw new Error(
      "loaded module does not expose createAgentSession/SessionManager (is it @earendil-works/pi-coding-agent?)",
    );
  }

  const agentDir = opts.agentDir ? path.resolve(opts.agentDir) : undefined;
  let modelRuntime;
  if (agentDir) {
    modelRuntime = await ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
    });
  }
  let model;
  let thinking = opts.thinking;
  if (opts.model) {
    if (!modelRuntime) modelRuntime = await ModelRuntime.create({});
    const picked = pickModel(modelRuntime, opts.model, opts.provider);
    model = picked.model;
    if (!thinking && picked.thinking) thinking = picked.thinking;
  }

  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd,
    ...(agentDir ? { agentDir } : {}),
    ...(modelRuntime ? { modelRuntime } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinkingLevel: thinking } : {}),
    ...(opts.noTools ? { noTools: "all" } : {}),
    ...(opts.tools ? { tools: opts.tools } : {}),
    ...(opts.excludeTools ? { excludeTools: opts.excludeTools } : {}),
    // Replay runs must never read/write the user's persistent session store.
    sessionManager: SessionManager.inMemory(),
  });

  const eventsPath = opts.events || process.env.REPLAYLOOM_TRAJECTORY || undefined;
  const writer = makeEventWriter(eventsPath);
  writer.write({
    type: "session",
    version: 3,
    id: session.sessionId,
    timestamp: new Date().toISOString(),
    cwd,
  });

  let exitCode = 0;
  let unsubscribe = () => {};
  try {
    unsubscribe = session.subscribe((event) => {
      try {
        writer.write(event);
      } catch (err) {
        process.stderr.write(`pi-runner: failed to write event: ${err?.message ?? err}\n`);
      }
    });

    await session.prompt(opts.prompt);

    const messages = session.messages ?? [];
    const lastAssistant = [...messages].reverse().find((m) => m && m.role === "assistant");
    const finalText =
      typeof session.getLastAssistantText === "function"
        ? session.getLastAssistantText()
        : extractAssistantText(lastAssistant);
    if (finalText) {
      process.stdout.write(finalText.endsWith("\n") ? finalText : finalText + "\n");
    }

    if (!lastAssistant) {
      process.stderr.write("pi-runner: Pi produced no assistant message\n");
      exitCode = 1;
    } else if (lastAssistant.stopReason !== "stop") {
      const detail = lastAssistant.errorMessage
        ? `: ${lastAssistant.errorMessage}`
        : "";
      process.stderr.write(
        `pi-runner: assistant finished with stopReason=${lastAssistant.stopReason}${detail}\n`,
      );
      exitCode = 1;
    }
    if (!session.model && modelFallbackMessage) {
      process.stderr.write(`pi-runner: ${modelFallbackMessage}\n`);
    }
  } finally {
    unsubscribe();
    await session.dispose();
  }
  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`pi-runner: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  });
