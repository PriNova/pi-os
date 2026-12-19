/**
 * Server-owned Realtime Voice settings store.
 *
 * Persisted atomically at %LOCALAPPDATA%\pi-os\realtime-voice.json (via
 * supportDirectory()). Voice is allowlisted, prompt length is bounded, and
 * hotkeyEnabled controls the Windows global voice toggle (Ctrl+Alt+V).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { supportDirectory } from "../platformPaths.js";
import { LEGACY_VOICE_PROMPT, PRE_CANVAS_VOICE_PROMPT, VERBATIM_CANVAS_PROMPT, REALTIME_VOICE_CONFIG, isSupportedVoice } from "./config.js";
import { RealtimeVoiceValidationError } from "./validation.js";

export interface StoredRealtimeVoiceSettings {
  voice: string;
  systemPrompt: string;
  hotkeyEnabled: boolean;
}

export interface RealtimeVoiceSettingsPayload extends StoredRealtimeVoiceSettings {
  supportedVoices: string[];
  defaultPrompt: string;
}

export interface RealtimeVoiceSettingsUpdate {
  voice?: unknown;
  systemPrompt?: unknown;
  hotkeyEnabled?: unknown;
}

function defaultSettings(): StoredRealtimeVoiceSettings {
  return {
    voice: REALTIME_VOICE_CONFIG.defaultVoice,
    systemPrompt: REALTIME_VOICE_CONFIG.defaultSystemPrompt,
    hotkeyEnabled: REALTIME_VOICE_CONFIG.defaultHotkeyEnabled,
  };
}

function normalizeSettings(raw: unknown): StoredRealtimeVoiceSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultSettings();
  }
  const record = raw as Record<string, unknown>;
  const voice = typeof record.voice === "string" && isSupportedVoice(record.voice)
    ? record.voice
    : REALTIME_VOICE_CONFIG.defaultVoice;
  const systemPrompt = typeof record.systemPrompt === "string"
    && record.systemPrompt.trim().length > 0
    && record.systemPrompt !== LEGACY_VOICE_PROMPT
    && record.systemPrompt !== PRE_CANVAS_VOICE_PROMPT
    && record.systemPrompt !== VERBATIM_CANVAS_PROMPT
    ? record.systemPrompt.slice(0, REALTIME_VOICE_CONFIG.maxPromptChars)
    : REALTIME_VOICE_CONFIG.defaultSystemPrompt;
  const hotkeyEnabled = typeof record.hotkeyEnabled === "boolean"
    ? record.hotkeyEnabled
    : REALTIME_VOICE_CONFIG.defaultHotkeyEnabled;
  return { voice, systemPrompt, hotkeyEnabled };
}

export class RealtimeVoiceSettingsStore {
  private current: StoredRealtimeVoiceSettings;

  constructor(
    private readonly filePath: string = join(supportDirectory(), "realtime-voice.json"),
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {
    this.current = readSettings(this.filePath, this.log);
  }

  get(): StoredRealtimeVoiceSettings {
    return { ...this.current };
  }

  toPayload(): RealtimeVoiceSettingsPayload {
    return {
      ...this.current,
      supportedVoices: [...REALTIME_VOICE_CONFIG.supportedVoices],
      defaultPrompt: REALTIME_VOICE_CONFIG.defaultSystemPrompt,
    };
  }

  update(rawUpdate: unknown): StoredRealtimeVoiceSettings {
    if (!rawUpdate || typeof rawUpdate !== "object" || Array.isArray(rawUpdate)) {
      throw new RealtimeVoiceValidationError("Realtime voice settings must be a JSON object");
    }
    const update = rawUpdate as RealtimeVoiceSettingsUpdate;
    const next: StoredRealtimeVoiceSettings = { ...this.current };

    if (update.voice !== undefined) {
      if (typeof update.voice !== "string" || !isSupportedVoice(update.voice)) {
        throw new RealtimeVoiceValidationError(`Unsupported realtime voice: ${String(update.voice)}`);
      }
      next.voice = update.voice;
    }

    if (update.systemPrompt !== undefined) {
      if (typeof update.systemPrompt !== "string") {
        throw new RealtimeVoiceValidationError("systemPrompt must be a string");
      }
      if (update.systemPrompt.trim().length === 0) {
        throw new RealtimeVoiceValidationError("systemPrompt must not be empty");
      }
      if (update.systemPrompt.length > REALTIME_VOICE_CONFIG.maxPromptChars) {
        throw new RealtimeVoiceValidationError(
          `Realtime voice system prompt exceeds ${REALTIME_VOICE_CONFIG.maxPromptChars} characters`,
        );
      }
      next.systemPrompt = update.systemPrompt;
    }

    if (update.hotkeyEnabled !== undefined) {
      if (typeof update.hotkeyEnabled !== "boolean") {
        throw new RealtimeVoiceValidationError("hotkeyEnabled must be a boolean");
      }
      next.hotkeyEnabled = update.hotkeyEnabled;
    }

    this.current = next;
    writeSettings(this.filePath, this.current, this.log);
    return this.get();
  }

  reset(): StoredRealtimeVoiceSettings {
    this.current = defaultSettings();
    writeSettings(this.filePath, this.current, this.log);
    return this.get();
  }
}

function readSettings(path: string, log: (line: string) => void): StoredRealtimeVoiceSettings {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return defaultSettings();
  }
  try {
    return normalizeSettings(JSON.parse(raw) as unknown);
  } catch (error) {
    log(`[settings] ignoring unreadable ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return defaultSettings();
  }
}

function writeSettings(path: string, config: StoredRealtimeVoiceSettings, log: (line: string) => void): void {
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
