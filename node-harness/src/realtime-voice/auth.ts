/**
 * Resolve the ChatGPT/Codex OAuth credential for Realtime Voice calls.
 *
 * Uses ModelRuntime.getAuth("openai-codex") so OAuth tokens refresh on demand.
 * Neither the bearer token nor the decoded account ID is ever logged or
 * returned to clients.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface VoiceCredential {
  bearer: string;
  accountId: string;
}

const CHATGPT_ACCOUNT_CLAIM = "https://api.openai.com/auth";

export function decodeAccountIdFromToken(bearer: string): string {
  const parts = bearer.split(".");
  if (parts.length !== 3) return "";
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const authClaim = payload[CHATGPT_ACCOUNT_CLAIM];
    if (!authClaim || typeof authClaim !== "object") return "";
    const record = authClaim as Record<string, unknown>;
    if (typeof record.chatgpt_account_id === "string" && record.chatgpt_account_id.trim()) {
      return record.chatgpt_account_id.trim();
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * Resolve a refresh-aware Codex OAuth token. Returns undefined when
 * "openai-codex" authentication is not configured.
 */
export async function resolveOpenaiCodexAuth(
  modelRuntime: Pick<ModelRuntime, "getAuth">,
): Promise<VoiceCredential | undefined> {
  const result = await modelRuntime.getAuth("openai-codex");
  if (!result) return undefined;
  const bearer = result.auth.apiKey;
  if (!bearer || bearer.trim().length === 0) {
    const error: Error & { code?: string } = new Error(
      "Codex OAuth credential is available but exposes no bearer token.",
    );
    error.code = "voice_auth";
    throw error;
  }
  const accountId = decodeAccountIdFromToken(bearer);
  return { bearer, accountId };
}

/** Non-throwing auth presence check for Settings UI status. */
export async function hasOpenaiCodexAuth(
  modelRuntime: Pick<ModelRuntime, "getAuth">,
): Promise<boolean> {
  try {
    const cred = await resolveOpenaiCodexAuth(modelRuntime);
    return cred !== undefined;
  } catch {
    return false;
  }
}
