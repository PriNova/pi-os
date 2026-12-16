import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  ComputerUseSettings,
  DEFAULT_COMPUTER_USE_CONFIG,
  validateComputerUseConfig,
  type ComputerUseConfig,
} from "../src/agent/computerUseSettings.js";
import { LiveAgentSession } from "../src/agent/liveSession.js";
import { HarnessServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import type { HostClient, DesktopContextSnapshot } from "../src/hostClient.js";
import type { AgentRunOptions } from "../src/agent/agentRunner.js";

test("ComputerUseSettings defaults, persists, normalizes allowlist, and tolerates corrupt files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-cu-settings-"));
  const file = join(dir, "computer-use.json");
  try {
    const initial = new ComputerUseSettings(file, () => {});
    assert.deepEqual(initial.get(), DEFAULT_COMPUTER_USE_CONFIG);
    assert.deepEqual(DEFAULT_COMPUTER_USE_CONFIG, {
      backend: "cua-repl",
      scope: "root",
      consentMode: "allow",
      allowlist: [],
      allowSystemInput: true,
      inputGapEnabled: true,
    });

    const next: ComputerUseConfig = {
      backend: "host",
      scope: "root",
      consentMode: "allowlist",
      allowlist: [" calc.exe ", "Notepad.exe", "CALC.EXE", ""],
      allowSystemInput: false,
      inputGapEnabled: false,
    };
    const prev = initial.set(next);
    assert.equal(prev.backend, "cua-repl");

    const reloaded = new ComputerUseSettings(file, () => {});
    assert.deepEqual(reloaded.get(), {
      backend: "host",
      scope: "root",
      consentMode: "allowlist",
      allowlist: ["calc.exe", "Notepad.exe"],
      allowSystemInput: false,
      inputGapEnabled: false,
    });

    await writeFile(file, "{not-json", "utf8");
    const recovered = new ComputerUseSettings(file, () => {});
    assert.deepEqual(recovered.get(), DEFAULT_COMPUTER_USE_CONFIG);

    assert.equal(validateComputerUseConfig({ backend: "nope" }).ok, false);
    assert.equal(validateComputerUseConfig({ ...next, scope: "bad" }).ok, false);
    assert.equal(validateComputerUseConfig({ ...next, consentMode: "bad" }).ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET/POST /settings/computer-use round-trips and validates auth/body", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-os-cu-api-"));
  const settings = new ComputerUseSettings(join(dir, "computer-use.json"), () => {});
  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "secret", readOnly: false, agentEnabled: false },
    { computerUseSettings: settings },
  );
  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "secret", "Content-Type": "application/json" };
  try {
    assert.equal((await fetch(base + "/settings/computer-use")).status, 401);

    const get1 = await fetch(base + "/settings/computer-use", { headers });
    assert.equal(get1.status, 200);
    assert.deepEqual(((await get1.json()) as { current: ComputerUseConfig }).current, DEFAULT_COMPUTER_USE_CONFIG);

    const bad = await fetch(base + "/settings/computer-use", {
      method: "POST",
      headers,
      body: JSON.stringify({ backend: "invalid" }),
    });
    assert.equal(bad.status, 400);

    const desired: ComputerUseConfig = {
      backend: "cua-repl",
      scope: "pinned-window",
      consentMode: "allow",
      allowlist: ["calc.exe"],
      allowSystemInput: true,
      inputGapEnabled: true,
    };
    const post = await fetch(base + "/settings/computer-use", {
      method: "POST",
      headers,
      body: JSON.stringify(desired),
    });
    assert.equal(post.status, 200);
    assert.deepEqual(((await post.json()) as { current: ComputerUseConfig }).current, desired);
    assert.deepEqual(settings.get(), desired);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows-root cua-repl invocations fall back cleanly on target_gone and survive follow-ups", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-root CUA REPL path is win32-only");
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), "pi-os-cu-root-"));
  const settings = new ComputerUseSettings(join(dir, "computer-use.json"), () => {});
  settings.set({
    backend: "cua-repl",
    scope: "root",
    consentMode: "allow",
    allowlist: [],
    allowSystemInput: true,
    inputGapEnabled: false,
  });

  let snapshotCalls = 0;
  let capturedConfig: ComputerUseConfig | undefined;
  let promptedTexts: string[] = [];

  const hostClient = {
    getSnapshot: async () => {
      snapshotCalls++;
      return { ok: false as const, error: { code: "target_gone", message: "No window focused" } };
    },
    getToolNames: async () => [],
  } as unknown as HostClient;

  const createSession = async (options: AgentRunOptions): Promise<LiveAgentSession> => {
    capturedConfig = options.computerUseConfig;
    const listeners = new Set<(event: any) => void>();
    const fakeTransport = {
      subscribe(fn: (event: any) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async prompt(text: string) {
        promptedTexts.push(text);
        for (const fn of listeners) {
          fn({
            type: "message_end",
            message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `ok:${promptedTexts.length}` }] },
          });
        }
      },
      async abort() {},
      dispose() {},
    };
    return new LiveAgentSession(fakeTransport, new AbortController(), { log: () => {} });
  };

  const server = new HarnessServer(
    { ...loadConfig({}), port: 0, hostToken: "secret", readOnly: false, agentEnabled: true },
    { computerUseSettings: settings, hostClient, createSession },
  );
  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = { "X-Harness-Token": "secret", "Content-Type": "application/json" };

  const waitForTerminal = async (id: string) => {
    for (let i = 0; i < 60; i++) {
      const rec = await (await fetch(`${base}/invocations/${id}`, { headers })).json() as any;
      if (rec.state === "completed" || rec.state === "failed" || rec.state === "aborted") return rec;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error("Timed out waiting for invocation");
  };

  try {
    const inv1 = await fetch(base + "/invoke", {
      method: "POST",
      headers,
      body: JSON.stringify({
        invocationId: "root-1",
        contextId: "ctx-none",
        prompt: "Open Calculator",
        retainSession: true,
        includeScreenshot: false,
      }),
    });
    assert.equal(inv1.status, 202);
    const done1 = await waitForTerminal("root-1");
    assert.equal(done1.state, "completed");
    assert.equal(done1.responseText, "ok:1");
    assert.equal(done1.followupAvailable, true);
    assert.equal(snapshotCalls, 1);
    assert.equal(capturedConfig?.backend, "cua-repl");
    assert.equal(capturedConfig?.scope, "root");

    // Follow-up should NOT re-check hostClient.getSnapshot in root mode.
    const fu = await fetch(`${base}/invocations/root-1/followup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Now multiply by 2" }),
    });
    assert.equal(fu.status, 202);
    const done2 = await waitForTerminal("root-1");
    assert.equal(done2.state, "completed");
    assert.equal(done2.responseText, "ok:2");
    assert.equal(snapshotCalls, 1, "root follow-up must not fail on or re-check pinned HWND");

    // Verify pinned-window scope STILL enforces target_gone!
    settings.set({
      backend: "cua-repl",
      scope: "pinned-window",
      consentMode: "allow",
      allowlist: [],
      allowSystemInput: false,
      inputGapEnabled: false,
    });
    const inv2 = await fetch(base + "/invoke", {
      method: "POST",
      headers,
      body: JSON.stringify({
        invocationId: "pinned-1",
        contextId: "ctx-gone",
        prompt: "Inspect this window",
        retainSession: false,
        includeScreenshot: false,
      }),
    });
    assert.equal(inv2.status, 202);
    const donePinned = await waitForTerminal("pinned-1");
    assert.equal(donePinned.state, "failed");
    assert.match(donePinned.failureMessage ?? "", /target_gone/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Keep DesktopContextSnapshot import referenced for strict noUnusedLocals if enabled later.
const _unused: DesktopContextSnapshot | undefined = undefined;
void _unused;
