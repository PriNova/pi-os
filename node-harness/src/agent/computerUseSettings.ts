import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { supportDirectory } from "../platformPaths.js";

/**
 * User-selected Computer Use backend & settings, configured in the Windows
 * tray Settings page and applied by every NEW hotkey invocation.
 *
 * Persisted at %LOCALAPPDATA%\pi-os\computer-use.json (separate from
 * settings.json so model preferences remain independent).
 */

export type ComputerUseBackend = "host" | "cua-repl";
export type CuaScopeMode = "root" | "pinned-window";
export type CuaConsentMode = "prompt" | "allowlist" | "allow";

export interface ComputerUseConfig {
  backend: ComputerUseBackend;
  scope: CuaScopeMode;
  consentMode: CuaConsentMode;
  allowlist: string[];
  allowSystemInput: boolean;
  inputGapEnabled: boolean;
}

export const DEFAULT_COMPUTER_USE_CONFIG: Readonly<ComputerUseConfig> = Object.freeze({
  backend: "cua-repl",
  scope: "root",
  consentMode: "allow",
  allowlist: [],
  allowSystemInput: true,
  inputGapEnabled: true,
});

export function cloneDefaultComputerUseConfig(): ComputerUseConfig {
  return { ...DEFAULT_COMPUTER_USE_CONFIG, allowlist: [] };
}

export function normalizeAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function validateComputerUseConfig(raw: unknown): { ok: true; value: ComputerUseConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "Computer use settings must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.backend !== "host" && obj.backend !== "cua-repl") {
    return { ok: false, error: "backend must be 'host' or 'cua-repl'" };
  }
  if (obj.scope !== "root" && obj.scope !== "pinned-window") {
    return { ok: false, error: "scope must be 'root' or 'pinned-window'" };
  }
  if (obj.consentMode !== "prompt" && obj.consentMode !== "allowlist" && obj.consentMode !== "allow") {
    return { ok: false, error: "consentMode must be 'prompt', 'allowlist', or 'allow'" };
  }
  if (obj.allowlist !== undefined && (!Array.isArray(obj.allowlist) || obj.allowlist.some(v => typeof v !== "string"))) {
    return { ok: false, error: "allowlist must be an array of strings" };
  }
  if (typeof obj.allowSystemInput !== "boolean") {
    return { ok: false, error: "allowSystemInput must be a boolean" };
  }
  if (typeof obj.inputGapEnabled !== "boolean") {
    return { ok: false, error: "inputGapEnabled must be a boolean" };
  }
  return {
    ok: true,
    value: {
      backend: obj.backend,
      scope: obj.scope,
      consentMode: obj.consentMode,
      allowlist: normalizeAllowlist(obj.allowlist ?? []),
      allowSystemInput: obj.allowSystemInput,
      inputGapEnabled: obj.inputGapEnabled,
    },
  };
}

export class ComputerUseSettings {
  private current: ComputerUseConfig;

  constructor(
    private readonly filePath: string = join(supportDirectory(), "computer-use.json"),
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {
    this.current = readConfig(this.filePath, this.log);
  }

  get(): ComputerUseConfig {
    return { ...this.current, allowlist: [...this.current.allowlist] };
  }

  set(config: ComputerUseConfig): ComputerUseConfig {
    const previous = this.get();
    this.current = {
      backend: config.backend,
      scope: config.scope,
      consentMode: config.consentMode,
      allowlist: normalizeAllowlist(config.allowlist),
      allowSystemInput: config.allowSystemInput,
      inputGapEnabled: config.inputGapEnabled,
    };
    writeConfig(this.filePath, this.current, this.log);
    return previous;
  }
}

function readConfig(path: string, log: (line: string) => void): ComputerUseConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return cloneDefaultComputerUseConfig();
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const validated = validateComputerUseConfig(parsed);
    if (validated.ok) return validated.value;
    log(`[settings] ignoring invalid ${path}: ${validated.error}`);
  } catch (error) {
    log(`[settings] ignoring unreadable ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return cloneDefaultComputerUseConfig();
}

function writeConfig(path: string, config: ComputerUseConfig, log: (line: string) => void): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } catch (error) {
    log(`[settings] failed writing ${path}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
  }
}
