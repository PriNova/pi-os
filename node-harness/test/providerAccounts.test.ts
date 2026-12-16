import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveOpenaiCodexAuth } from "../src/realtime-voice/auth.js";
import { ProviderAccounts } from "../src/providerAccounts.js";

test("OpenRouter uses SDK storage and survives a fresh runtime without exposing the key", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-accounts-"));
  const old = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(async () => {
    if (old === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = old;
    await rm(dir, { recursive: true, force: true });
  });
  const create = () => ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  const accounts = new ProviderAccounts(create);
  assert.deepEqual(await accounts.handle({ action: "key", value: "!command" }), { state: "invalid" });
  assert.deepEqual(await accounts.handle({ action: "key", value: "dummy-fixture" }), { state: "done" });
  const status = await accounts.handle({ action: "providers" });
  assert.deepEqual(status.router, { stored: true, configured: true });
  assert.ok(!JSON.stringify(status).includes("dummy-fixture"));
  assert.ok((await (await create()).getAvailable("openrouter")).length);
  assert.deepEqual(await accounts.handle({ action: "logout", provider: "openrouter" }), { state: "done" });
  assert.deepEqual(await (await create()).listCredentials(), []);
});

test("browser flow isolates attempts, supports callback and cancels pending prompts", async () => {
  const accounts = new ProviderAccounts(async () => ({
    async login(_provider, _type, interaction) {
      interaction.notify({ type: "auth_url", url: "https://auth.openai.com/authorize" });
      await interaction.prompt({ type: "manual_code", message: "URL" });
      throw new Error("sensitive provider response");
    },
    async logout() {}, async checkAuth() { return undefined; }, async listCredentials() { return []; }
  }));
  const id = "a".repeat(32);
  await accounts.handle({ action: "login", id });
  await setImmediate();
  assert.equal((await accounts.handle({ action: "status", id })).manual, true);
  assert.equal((await accounts.handle({ action: "status", id: "other" })).state, "expired");
  assert.equal((await accounts.handle({ action: "login", id })).state, "busy");
  await accounts.handle({ action: "cancel", id });
  await setImmediate();
  assert.equal((await accounts.handle({ action: "status", id })).state, "cancelled");
  await accounts.handle({ action: "login", id });
  await setImmediate();
  await accounts.handle({ action: "callback", id, value: "http://localhost:1455/auth/callback?state=test&code=dummy" });
  await setImmediate();
  const result = await accounts.handle({ action: "status", id });
  assert.equal(result.state, "failed");
  assert.ok(!JSON.stringify(result).includes("sensitive"));
});

test("a fresh SDK runtime discovers Codex models and voice from the same OAuth credential", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-codex-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authPath = join(dir, "auth.json");
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture" },
  })).toString("base64url");
  await writeFile(authPath, JSON.stringify({
    "openai-codex": {
      type: "oauth", access: "dummy." + payload + ".dummy", refresh: "dummy", expires: Date.now() + 3600000,
    },
  }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
  assert.ok((await runtime.getAvailable("openai-codex")).length);
  assert.equal((await resolveOpenaiCodexAuth(runtime))?.accountId, "fixture");
});
