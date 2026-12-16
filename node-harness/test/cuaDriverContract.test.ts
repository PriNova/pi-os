import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CuaDriverLike, ToolResult } from "@trycua/cua-driver";
import { createCuaDriverBackend } from "../src/cua/cuaDriverBackend.js";
import { CuaError } from "../src/cua/types.js";

interface ToolSchemaProp {
  type?: string;
  enum?: unknown[];
}

interface ToolDefinition {
  name: string;
  inputSchema?: { properties?: Record<string, ToolSchemaProp> };
  input_schema?: { properties?: Record<string, ToolSchemaProp> };
}

const MISSING_WINDOW = { pid: 999_999_999, windowId: "999999999" } as const;
const MISSING_WINDOW_TARGET = { kind: "window", ...MISSING_WINDOW } as const;

const WIRE_ERROR_RE =
  /cannot be combined|unknown field|invalid_params|invalid parameter|missing field|unexpected field/i;

async function loadNativeCuaDriver() {
  try {
    const sdk = await import("@trycua/cua-driver");
    const driver = sdk.CuaDriver.create({
      embedded: true,
      claudeCodeCompatibility: false,
    });
    return driver;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

test("cua-driver live tool schemas match every tool and property used by cuaDriverBackend", async (t) => {
  const driverOrErr = await loadNativeCuaDriver();
  if (typeof driverOrErr === "string") {
    t.skip(`@trycua/cua-driver native binary unavailable on this platform: ${driverOrErr}`);
    return;
  }

  try {
    const parsed = JSON.parse(await driverOrErr.listToolsJson()) as
      | ToolDefinition[]
      | { tools?: ToolDefinition[] };
    const tools = Array.isArray(parsed) ? parsed : (parsed.tools ?? []);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const expectedProps: Record<string, string[]> = {
      launch_app: [
        "session",
        "aumid",
        "launch_path",
        "path",
        "bundle_id",
        "name",
        "start_minimized",
      ],
      bring_to_front: ["session", "pid", "window_id"],
      get_window_state: [
        "session",
        "pid",
        "window_id",
        "include_accessibility_tree",
        "include_screenshot",
        "max_elements",
        "max_depth",
        "query",
        "since",
        "timeout_ms",
      ],
      click: [
        "session",
        "target",
        "delivery_mode",
        "button",
        "count",
        "modifier",
        "element_token",
        "capture_id",
        "x",
        "y",
      ],
      move_cursor: ["session", "target", "x", "y"],
      drag: [
        "session",
        "target",
        "from_x",
        "from_y",
        "to_x",
        "to_y",
        "button",
        "modifier",
        "duration_ms",
        "steps",
        "delivery_mode",
      ],
      scroll: [
        "session",
        "target",
        "direction",
        "amount",
        "by",
        "delivery_mode",
        "x",
        "y",
      ],
      press_key: ["session", "target", "key", "modifiers", "delivery_mode"],
      hotkey: ["session", "target", "keys", "delivery_mode"],
      type_text: ["session", "target", "text", "literal", "delay_ms", "delivery_mode"],
      set_value: ["session", "pid", "window_id", "element_token", "value", "delivery_mode"],
      invoke_menu: ["session", "pid", "window_id", "path", "delivery_mode"],
    };

    for (const [toolName, props] of Object.entries(expectedProps)) {
      const def = byName.get(toolName);
      assert.ok(def, `Expected @trycua/cua-driver tool '${toolName}' to exist`);
      const schemaProps = (def.inputSchema ?? def.input_schema)?.properties ?? {};
      for (const prop of props) {
        assert.ok(
          prop in schemaProps,
          `Expected property '${prop}' in @trycua/cua-driver tool '${toolName}'`,
        );
      }
    }

    const moveCursorProps =
      (byName.get("move_cursor")?.inputSchema ?? byName.get("move_cursor")?.input_schema)
        ?.properties ?? {};
    assert.equal(
      "delivery_mode" in moveCursorProps,
      false,
      "move_cursor does not declare delivery_mode",
    );
  } finally {
    await driverOrErr.shutdown();
  }
});

test("createCuaDriverBackend wire payloads pass real @trycua/cua-driver argument validation", async (t) => {
  const probe = await loadNativeCuaDriver();
  if (typeof probe === "string") {
    t.skip(`@trycua/cua-driver native binary unavailable on this platform: ${probe}`);
    return;
  }
  await probe.shutdown();

  const backend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-contract-test"));
  try {
    await backend.start();

    // Non-destructive read-only checks.
    const size = await backend.getScreenSize();
    assert.ok(size.width > 0 && size.height > 0, `Invalid screen size: ${JSON.stringify(size)}`);

    const windows = await backend.listWindows({ onScreenOnly: true });
    assert.ok(Array.isArray(windows));

    const apps = await backend.listApps();
    assert.ok(Array.isArray(apps));

    // Window-scoped move_cursor updates the virtual agent cursor without moving the OS pointer.
    const moved = await backend.mouseMove(
      MISSING_WINDOW_TARGET,
      { x: 10, y: 10 },
      { deliveryMode: "foreground" },
    );
    assert.equal(moved.dispatched, true);

    // Every mutating action against a nonexistent window must pass wire/schema validation
    // and fail cleanly at window lookup (never INVALID_ARGUMENT or conflicting target fields).
    const windowNotFoundCases: Array<[string, () => Promise<unknown>]> = [
      ["activateWindow", () => backend.activateWindow(MISSING_WINDOW)],
      [
        "click(xy)",
        () =>
          backend.click(
            MISSING_WINDOW_TARGET,
            { x: 10, y: 10 },
            { deliveryMode: "foreground", button: "left", count: 1, modifiers: ["shift"] },
          ),
      ],
      [
        "click(elementId)",
        () =>
          backend.click(
            MISSING_WINDOW_TARGET,
            { elementId: "s00000001:0" },
            { deliveryMode: "foreground", button: "left", count: 1 },
          ),
      ],
      [
        "drag",
        () =>
          backend.drag(
            MISSING_WINDOW_TARGET,
            { x: 10, y: 10 },
            { x: 20, y: 20 },
            {
              deliveryMode: "foreground",
              button: "left",
              modifiers: ["ctrl"],
              durationMs: 50,
              steps: 2,
            },
          ),
      ],
      [
        "scroll",
        () =>
          backend.scroll(MISSING_WINDOW_TARGET, {
            deltaLinesY: -3,
            deltaLinesX: 0,
            x: 10,
            y: 10,
            deliveryMode: "foreground",
          }),
      ],
      [
        "pressKey",
        () =>
          backend.pressKey(MISSING_WINDOW_TARGET, "return", {
            modifiers: ["ctrl"],
            deliveryMode: "foreground",
          }),
      ],
      [
        "hotkey",
        () => backend.hotkey(MISSING_WINDOW_TARGET, ["ctrl", "z"], { deliveryMode: "foreground" }),
      ],
      [
        "typeText",
        () => backend.typeText(MISSING_WINDOW_TARGET, "hello", { deliveryMode: "foreground" }),
      ],
      [
        "setValue",
        () =>
          backend.setValue(MISSING_WINDOW, "s00000001:0", "abc", {
            deliveryMode: "background",
          }),
      ],
    ];

    for (const [name, invoke] of windowNotFoundCases) {
      await assert.rejects(
        invoke,
        (err: unknown) => {
          assert.ok(err instanceof CuaError, `${name}: expected CuaError, got ${String(err)}`);
          assert.equal(
            err.code,
            "WINDOW_NOT_FOUND",
            `${name}: expected WINDOW_NOT_FOUND, got ${err.code}: ${err.message}`,
          );
          assert.doesNotMatch(err.message, WIRE_ERROR_RE, `${name}: wire/schema error`);
          return true;
        },
        `${name} should reject with WINDOW_NOT_FOUND`,
      );
    }

    // invokeMenu & getWindowState also validate arguments cleanly before failing on the missing window.
    const missingWindowNativeCases: Array<[string, () => Promise<unknown>]> = [
      [
        "invokeMenu",
        () =>
          backend.invokeMenu(MISSING_WINDOW, ["File", "New"], {
            deliveryMode: "foreground",
          }),
      ],
      [
        "getWindowState(tree)",
        () =>
          backend.getWindowState(MISSING_WINDOW, {
            includeAccessibilityTree: true,
            includeScreenshot: false,
            maxElements: 10,
          }),
      ],
      [
        "getWindowState(screenshot)",
        () =>
          backend.getWindowState(MISSING_WINDOW, {
            includeAccessibilityTree: true,
            includeScreenshot: true,
            maxElements: 10,
          }),
      ],
    ];

    for (const [name, invoke] of missingWindowNativeCases) {
      await assert.rejects(
        invoke,
        (err: unknown) => {
          assert.ok(err instanceof CuaError, `${name}: expected CuaError, got ${String(err)}`);
          assert.notEqual(
            err.code,
            "INVALID_ARGUMENT",
            `${name}: rejected as INVALID_ARGUMENT: ${err.message}`,
          );
          assert.doesNotMatch(err.message, WIRE_ERROR_RE, `${name}: wire/schema error`);
          return true;
        },
        `${name} should fail at missing window lookup, not schema validation`,
      );
    }
  } finally {
    await backend.dispose();
  }
});

function okToolResult(structured?: Record<string, unknown>): ToolResult {
  return {
    isError: false,
    degraded: false,
    rawJson: "",
    text: "ok",
    images: [],
    structuredJson: structured ? JSON.stringify(structured) : undefined,
  };
}

interface FakeDriverHooks {
  startSession?: (input: { session?: string }) => Promise<unknown>;
  endSession?: (input: { session?: string }) => Promise<unknown>;
  shutdown?: () => Promise<void>;
  uniffiDestroy?: () => void;
  listWindows?: (input: { pid?: number; onScreenOnly?: boolean }) => Promise<{
    windows: Array<{
      windowId: bigint;
      pid?: number;
      appName: string;
      title: string;
      bounds: { x: number; y: number; width: number; height: number };
      isOnScreen: boolean;
      minimized: boolean;
    }>;
  }>;
  callTool?: (name: string, argsJson: string) => Promise<ToolResult>;
  clipboardRead?: (input: { includeText: boolean; session?: string }) => Promise<ToolResult>;
  clipboardWrite?: (input: { text?: string; session?: string }) => Promise<ToolResult>;
}

function createFakeDriver(hooks: FakeDriverHooks = {}): CuaDriverLike & {
  uniffiDestroy: () => void;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  clipboardWrites: Array<{ text?: string; session?: string }>;
  endSessionCount: number;
  shutdownCount: number;
  destroyCount: number;
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const clipboardWrites: Array<{ text?: string; session?: string }> = [];
  const fake = {
    calls,
    clipboardWrites,
    endSessionCount: 0,
    shutdownCount: 0,
    destroyCount: 0,
    async startSession(input: { session?: string }) {
      if (hooks.startSession) return hooks.startSession(input);
      return { session: input.session ?? "test" };
    },
    async endSession(input: { session?: string }) {
      fake.endSessionCount += 1;
      if (hooks.endSession) return hooks.endSession(input);
      return {};
    },
    async shutdown() {
      fake.shutdownCount += 1;
      if (hooks.shutdown) return hooks.shutdown();
    },
    uniffiDestroy() {
      fake.destroyCount += 1;
      hooks.uniffiDestroy?.();
    },
    async listWindows(input: { pid?: number; onScreenOnly?: boolean }) {
      if (hooks.listWindows) return hooks.listWindows(input);
      return { windows: [] };
    },
    async callTool(name: string, argsJson: string) {
      const parsed = JSON.parse(argsJson) as Record<string, unknown>;
      calls.push({ name, args: parsed });
      if (hooks.callTool) return hooks.callTool(name, argsJson);
      return okToolResult();
    },
    async clipboardRead(input: { includeText: boolean; session?: string }) {
      if (hooks.clipboardRead) return hooks.clipboardRead(input);
      return okToolResult();
    },
    async clipboardWrite(input: { text?: string; session?: string }) {
      clipboardWrites.push(input);
      if (hooks.clipboardWrite) return hooks.clipboardWrite(input);
      return okToolResult();
    },
  };
  return fake as unknown as CuaDriverLike & {
    uniffiDestroy: () => void;
    calls: Array<{ name: string; args: Record<string, unknown> }>;
    clipboardWrites: Array<{ text?: string; session?: string }>;
    endSessionCount: number;
    shutdownCount: number;
    destroyCount: number;
  };
}

test("launchApp forwards start_minimized when startMinimized is true", async () => {
  const fake = createFakeDriver();
  const backend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: fake,
    clipboardRestoreDelayMs: 0,
  });
  try {
    await backend.launchApp({ name: "Notepad", startMinimized: true });
    await backend.launchApp({ name: "Calculator" });

    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[0]?.name, "launch_app");
    assert.equal(fake.calls[0]?.args.name, "Notepad");
    assert.equal(fake.calls[0]?.args.start_minimized, true);

    assert.equal(fake.calls[1]?.name, "launch_app");
    assert.equal(fake.calls[1]?.args.name, "Calculator");
    assert.equal("start_minimized" in (fake.calls[1]?.args ?? {}), false);
  } finally {
    await backend.dispose();
  }
});

test("mouseMove translates window-local coordinates using window bounds", async () => {
  const fake = createFakeDriver({
    listWindows: async ({ pid }) => ({
      windows:
        pid === 4242
          ? [
              {
                windowId: 12345n,
                pid: 4242,
                appName: "Demo",
                title: "Demo Window",
                bounds: { x: 100, y: 250, width: 800, height: 600 },
                isOnScreen: true,
                minimized: false,
              },
            ]
          : [],
    }),
  });
  const backend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: fake,
    clipboardRestoreDelayMs: 0,
  });
  try {
    await backend.mouseMove(
      { kind: "window", pid: 4242, windowId: "12345" },
      { x: 15, y: 30 },
      { deliveryMode: "foreground" },
    );

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.name, "move_cursor");
    assert.equal(fake.calls[0]?.args.x, 115);
    assert.equal(fake.calls[0]?.args.y, 280);
    assert.deepEqual(fake.calls[0]?.args.target, {
      kind: "window",
      pid: 4242,
      window_id: 12345,
    });

    // Missing window falls back to raw coordinates so wire validation still succeeds.
    await backend.mouseMove(
      { kind: "window", pid: 9999, windowId: "77777" },
      { x: 10, y: 20 },
      { deliveryMode: "foreground" },
    );
    assert.equal(fake.calls[1]?.args.x, 10);
    assert.equal(fake.calls[1]?.args.y, 20);
  } finally {
    await backend.dispose();
  }
});

test("start cleans up driver on startSession failure and on concurrent dispose", async () => {
  const failingFake = createFakeDriver({
    startSession: async () => {
      throw new Error("boom during startSession");
    },
  });
  const failingBackend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: failingFake,
    clipboardRestoreDelayMs: 0,
  });
  await assert.rejects(
    () => failingBackend.start(),
    (err: unknown) => err instanceof CuaError && err.code === "NATIVE_ERROR",
  );
  assert.equal(failingFake.endSessionCount, 0);
  assert.equal(failingFake.shutdownCount, 1);
  assert.equal(failingFake.destroyCount, 1);

  // Concurrent dispose while startSession is in-flight.
  let releaseStartSession!: () => void;
  const racingFake = createFakeDriver({
    startSession: async (input) => {
      await new Promise<void>((resolve) => {
        releaseStartSession = resolve;
      });
      return { session: input.session ?? "test" };
    },
  });
  const racingBackend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: racingFake,
    clipboardRestoreDelayMs: 0,
  });

  const startPending = racingBackend.start();
  await racingBackend.dispose();
  releaseStartSession();

  await assert.rejects(
    () => startPending,
    (err: unknown) => err instanceof CuaError && err.code === "ABORTED",
  );
  assert.equal(racingFake.endSessionCount, 1);
  assert.equal(racingFake.shutdownCount, 1);
  assert.equal(racingFake.destroyCount, 1);

  // Calling dispose again must not touch any stale driver reference.
  await racingBackend.dispose();
  assert.equal(racingFake.shutdownCount, 1);
});

test("typeText clamps PI_OS_TYPE_INTERVAL_MS above 200ms down to 200ms", async () => {
  const prevInterval = process.env.PI_OS_TYPE_INTERVAL_MS;
  process.env.PI_OS_TYPE_INTERVAL_MS = "500";
  const fake = createFakeDriver();
  const backend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: fake,
    clipboardRestoreDelayMs: 0,
  });
  try {
    await backend.typeText(
      { kind: "window", pid: 100, windowId: "200" },
      "hello",
      { deliveryMode: "foreground" },
    );

    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.name, "type_text");
    assert.equal(fake.calls[0]?.args.delay_ms, 200);
  } finally {
    if (prevInterval === undefined) {
      delete process.env.PI_OS_TYPE_INTERVAL_MS;
    } else {
      process.env.PI_OS_TYPE_INTERVAL_MS = prevInterval;
    }
    await backend.dispose();
  }
});

test("paste restores prior clipboard text after ctrl+v and skips when read fails or matches", async () => {
  const events: string[] = [];
  let clipboardReadBehavior: "prior" | "same" | "error" = "prior";
  const fake = createFakeDriver({
    clipboardRead: async () => {
      events.push("clipboardRead");
      if (clipboardReadBehavior === "error") {
        throw new Error("clipboard locked");
      }
      if (clipboardReadBehavior === "same") {
        return okToolResult({ text: "new text" });
      }
      return okToolResult({ text: "prior clipboard" });
    },
    clipboardWrite: async (input) => {
      events.push(`clipboardWrite:${input.text}`);
      return okToolResult();
    },
    callTool: async (name, argsJson) => {
      const parsed = JSON.parse(argsJson) as Record<string, unknown>;
      events.push(`tool:${name}:${JSON.stringify(parsed.keys)}`);
      return okToolResult();
    },
  });
  const backend = createCuaDriverBackend(join(tmpdir(), "pi-os-cua-unit"), undefined, {
    driver: fake,
    clipboardRestoreDelayMs: 0,
  });
  try {
    // Restores prior text after hotkey finishes.
    clipboardReadBehavior = "prior";
    await backend.paste(
      { kind: "window", pid: 100, windowId: "200" },
      "new text",
      { deliveryMode: "foreground" },
    );
    assert.deepEqual(events, [
      "clipboardRead",
      "clipboardWrite:new text",
      'tool:hotkey:["ctrl","v"]',
      "clipboardWrite:prior clipboard",
    ]);

    // Skips restore when prior text matches pasted text.
    events.length = 0;
    clipboardReadBehavior = "same";
    await backend.paste(
      { kind: "window", pid: 100, windowId: "200" },
      "new text",
      { deliveryMode: "foreground" },
    );
    assert.deepEqual(events, [
      "clipboardRead",
      "clipboardWrite:new text",
      'tool:hotkey:["ctrl","v"]',
    ]);

    // Skips restore when clipboard read failed.
    events.length = 0;
    clipboardReadBehavior = "error";
    await backend.paste(
      { kind: "window", pid: 100, windowId: "200" },
      "new text",
      { deliveryMode: "foreground" },
    );
    assert.deepEqual(events, [
      "clipboardRead",
      "clipboardWrite:new text",
      'tool:hotkey:["ctrl","v"]',
    ]);
  } finally {
    await backend.dispose();
  }
});

const MINIMAL_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("PERF-1: screenshots parse PNG dimensions without disk I/O by default and write async when saveCaptures is true", async () => {
  const prevEnv = process.env.PI_OS_CUA_SAVE_CAPTURES;
  delete process.env.PI_OS_CUA_SAVE_CAPTURES;

  const tempRoot = await mkdtemp(join(tmpdir(), "pi-os-cua-perf1-"));
  const defaultCapturesDir = join(tempRoot, "default");
  const optInCapturesDir = join(tempRoot, "opt-in");

  const makeScreenshotDriver = () =>
    createFakeDriver({
      callTool: async (name) => {
        if (name === "get_window_state") {
          return {
            isError: false,
            degraded: false,
            rawJson: "",
            text: "ok",
            images: [
              {
                mimeType: "image/png",
                dataBase64: MINIMAL_1X1_PNG_BASE64,
              },
            ],
            structuredJson: JSON.stringify({ capture_id: "cap-perf1" }),
          };
        }
        return okToolResult();
      },
    });

  const defaultBackend = createCuaDriverBackend(defaultCapturesDir, undefined, {
    driver: makeScreenshotDriver(),
    clipboardRestoreDelayMs: 0,
  });
  const optInBackend = createCuaDriverBackend(optInCapturesDir, undefined, {
    driver: makeScreenshotDriver(),
    clipboardRestoreDelayMs: 0,
    saveCaptures: true,
  });

  try {
    // 1. Default: saveCaptures omitted & env unset -> parses 1x1 dimensions, omits filePath, zero disk I/O.
    const defaultState = await defaultBackend.getWindowState(
      { pid: 100, windowId: "200" },
      { includeAccessibilityTree: false, includeScreenshot: true },
    );
    assert.ok(defaultState.screenshot);
    assert.equal(defaultState.screenshot.width, 1);
    assert.equal(defaultState.screenshot.height, 1);
    assert.equal(defaultState.screenshot.filePath, undefined);
    assert.equal("filePath" in defaultState.screenshot, false);

    let defaultFiles: string[] = [];
    try {
      defaultFiles = await readdir(defaultCapturesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    assert.equal(defaultFiles.length, 0);

    // 2. Opt-in: saveCaptures: true -> returns filePath and asynchronously writes valid PNG to disk.
    const optInState = await optInBackend.getWindowState(
      { pid: 100, windowId: "200" },
      { includeAccessibilityTree: false, includeScreenshot: true },
    );
    assert.ok(optInState.screenshot);
    assert.equal(optInState.screenshot.width, 1);
    assert.equal(optInState.screenshot.height, 1);
    assert.ok(optInState.screenshot.filePath, "expected filePath when saveCaptures is true");

    const filePath = optInState.screenshot.filePath;
    const deadline = Date.now() + 500;
    let fileBytes: Buffer | undefined;
    while (Date.now() < deadline) {
      try {
        const candidate = await readFile(filePath);
        if (candidate.length >= PNG_SIGNATURE.length) {
          fileBytes = candidate;
          break;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fileBytes, `expected async screenshot file at ${filePath} within 500ms`);
    assert.equal(fileBytes.subarray(0, 8).equals(PNG_SIGNATURE), true);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.PI_OS_CUA_SAVE_CAPTURES;
    } else {
      process.env.PI_OS_CUA_SAVE_CAPTURES = prevEnv;
    }
    await defaultBackend.dispose();
    await optInBackend.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
