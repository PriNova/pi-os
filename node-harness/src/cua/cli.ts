import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";
import type { CuaConsentMode, CuaScopeMode } from "../agent/computerUseSettings.js";
import { assistantMessageText } from "../agent/liveSession.js";
import { resolveModel } from "../agent/modelCatalog.js";
import { createCuaReplExtension, CUA_REPL_TOOLS } from "./cuaReplExtension.js";

export interface CliOptions {
  prompt: string;
  model?: string;
  effort?: string;
  consent: CuaConsentMode;
  allowlist: string[];
  allowSystemInput: boolean;
  inputGapEnabled: boolean;
  scope: CuaScopeMode;
  help: boolean;
}

const USAGE = `Usage: npm --prefix node-harness run cua-proto -- [options] "<prompt>"

Options:
  --model <provider/modelId>         Model to use (e.g. openai/gpt-5.4)
  --effort <level>                   Thinking effort level (off, minimal, low, medium, high, xhigh, max)
  --consent <prompt|allowlist|allow> App consent mode (default: prompt)
  --allowlist <a,b>                  Comma-separated app allowlist entries
  --system-input                     Allow foreground system input
  --no-input-gap                     Disable user-activity input-gap guard
  --scope <root|pinned-window>       Automation scope (default: root)
  -h, --help                         Show this help message
`;

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let model: string | undefined;
  let effort: string | undefined;
  let consent: CuaConsentMode = "prompt";
  const allowlist: string[] = [];
  let allowSystemInput = false;
  let inputGapEnabled = true;
  let scope: CuaScopeMode = "root";
  let help = false;
  const positional: string[] = [];

  const nextValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1];
    if (val === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--model") {
      model = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--effort") {
      effort = nextValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === "--consent") {
      const value = nextValue(i, arg);
      if (value !== "prompt" && value !== "allowlist" && value !== "allow") {
        throw new Error(`Invalid --consent value "${value}". Expected prompt, allowlist, or allow.`);
      }
      consent = value;
      i += 1;
      continue;
    }
    if (arg === "--allowlist") {
      const value = nextValue(i, arg);
      for (const item of value.split(",")) {
        const trimmed = item.trim();
        if (trimmed) allowlist.push(trimmed);
      }
      i += 1;
      continue;
    }
    if (arg === "--system-input") {
      allowSystemInput = true;
      continue;
    }
    if (arg === "--no-input-gap") {
      inputGapEnabled = false;
      continue;
    }
    if (arg === "--scope") {
      const value = nextValue(i, arg);
      if (value !== "root" && value !== "pinned-window") {
        throw new Error(`Invalid --scope value "${value}". Expected root or pinned-window.`);
      }
      scope = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  return {
    prompt: positional.join(" ").trim(),
    model,
    effort,
    consent,
    allowlist,
    allowSystemInput,
    inputGapEnabled,
    scope,
    help,
  };
}

function parseModelFlag(raw: string): { provider: string; modelId: string } {
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`Invalid --model "${raw}". Expected <provider/modelId>.`);
  }
  return {
    provider: raw.slice(0, slash),
    modelId: raw.slice(slash + 1),
  };
}

async function runCli(argv: readonly string[]): Promise<void> {
  const opts = parseCliArgs(argv);
  if (opts.help || !opts.prompt) {
    process.stdout.write(USAGE);
    if (!opts.help && !opts.prompt) {
      process.exitCode = 1;
    }
    return;
  }

  const log = (line: string) => {
    process.stderr.write(`${line}\n`);
  };

  const [{ createCuaDriverBackend }, { createCuaHostDispatcher }, { createStandaloneIdleProvider }] =
    await Promise.all([
      import("./cuaDriverBackend.js"),
      import("./facade.js"),
      import("./inputGap.js"),
    ]);

  const capturesDir = join(tmpdir(), "pi-os-cua-proto-captures");
  const backend = createCuaDriverBackend(capturesDir, log);
  const idleProvider = createStandaloneIdleProvider();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: {
      scope: opts.scope,
      consentMode: opts.consent,
      allowlist: opts.allowlist,
      allowSystemInput: opts.allowSystemInput,
      inputGapEnabled: opts.inputGapEnabled,
      capturesDir,
    },
    getIdleMs: idleProvider,
    log,
  });

  const extension = createCuaReplExtension({ dispatcher, log });

  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    extensionFactories: [extension],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
  });
  await loader.reload();
  const loadErrors = loader.getExtensions().errors;
  if (loadErrors.length > 0) {
    throw new Error(`Failed to load CUA REPL extension: ${loadErrors.map((e) => e.error).join("; ")}`);
  }

  const modelRuntime = await ModelRuntime.create();
  const sessionOptions: CreateAgentSessionOptions = {
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
    tools: [...CUA_REPL_TOOLS],
  };

  if (opts.model) {
    const selection = parseModelFlag(opts.model);
    const resolved = resolveModel(modelRuntime, selection);
    if (resolved.model) {
      sessionOptions.model = resolved.model;
    } else if (resolved.fallbackReason) {
      log(`[cua-proto] ${resolved.fallbackReason}; using pi default model`);
    }
  }
  if (opts.effort) {
    sessionOptions.thinkingLevel = opts.effort as CreateAgentSessionOptions["thinkingLevel"];
  }

  const { session } = await createAgentSession(sessionOptions);
  extension.setImageSupport(session.model?.input.includes("image") === true);
  log(
    `[cua-proto] model=${session.model ? `${session.model.provider}/${session.model.id}` : "default"} ` +
      `effort=${session.thinkingLevel} scope=${opts.scope} consent=${opts.consent} ` +
      `systemInput=${opts.allowSystemInput} inputGap=${opts.inputGapEnabled}`,
  );

  let finalResponse = "";
  let providerError: string | undefined;

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "tool_execution_start") {
      const desc =
        event.args && typeof event.args === "object" && "description" in event.args
          ? ` (${String((event.args as { description?: unknown }).description ?? "")})`
          : "";
      log(`[tool:start] ${event.toolName}${desc}`);
    } else if (event.type === "tool_execution_end") {
      log(`[tool:end] ${event.toolName}${event.isError ? " [error]" : ""}`);
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      finalResponse = assistantMessageText(event.message);
      if (event.message.stopReason === "error") {
        providerError = event.message.errorMessage ?? "Provider error";
      }
    }
  });

  const onSigInt = () => {
    log("[cua-proto] interrupted, aborting...");
    void session.abort().catch(() => {});
  };
  process.once("SIGINT", onSigInt);

  try {
    await session.prompt(opts.prompt, { expandPromptTemplates: false });
    if (providerError) {
      throw new Error(providerError);
    }
    if (finalResponse.trim()) {
      process.stdout.write(`${finalResponse.trim()}\n`);
    }
  } finally {
    process.removeListener("SIGINT", onSigInt);
    unsubscribe();
    try {
      session.dispose();
    } catch {
      // best-effort session disposal
    }
    try {
      await extension.dispose();
    } finally {
      idleProvider.dispose?.();
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("cli.ts") || process.argv[1].endsWith("cli.js"));

if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[cua-proto] error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
