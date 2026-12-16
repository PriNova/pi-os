import test from "node:test";
import assert from "node:assert/strict";
import { CuaConsentGate } from "../src/cua/consent.js";
import { buildTargetArgs, createCuaDriverBackend, parsePngDimensions } from "../src/cua/cuaDriverBackend.js";
import { createCuaHostDispatcher } from "../src/cua/facade.js";
import { DEFAULT_INPUT_GAP_POLL_INTERVAL_MS, InputGapGate } from "../src/cua/inputGap.js";
import type { CuaDriverLike, ToolResult } from "@trycua/cua-driver";
import {
  CuaError,
  type CuaActionResult,
  type CuaAppInfo,
  type CuaBackend,
  type CuaDesktopState,
  type CuaFacadeConfig,
  type CuaProgramImage,
  type CuaWindowInfo,
  type CuaWindowStateResult,
} from "../src/cua/types.js";

interface RecordedCall {
  method: string;
  args: unknown[];
}

function makeFakeScreenshot(captureId: string, windowId: string): CuaProgramImage {
  return {
    __cuaImage: true,
    mimeType: "image/png",
    width: 640,
    height: 480,
    data: "iVBORw0KGgo=",
    captureId,
    windowId,
  };
}

function createFakeBackend(options?: {
  apps?: CuaAppInfo[];
  windows?: CuaWindowInfo[];
  onGetWindowState?: (
    target: { pid: number; windowId: string },
    opts: Parameters<CuaBackend["getWindowState"]>[1],
  ) => CuaWindowStateResult;
  onClick?: (
    target: Parameters<CuaBackend["click"]>[0],
    pointOrElement: Parameters<CuaBackend["click"]>[1],
    opts: Parameters<CuaBackend["click"]>[2],
  ) => Promise<CuaActionResult> | CuaActionResult;
}): { backend: CuaBackend; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const apps: CuaAppInfo[] = options?.apps ?? [
    {
      id: "C:\\Windows\\System32\\notepad.exe",
      displayName: "Notepad",
      isRunning: true,
      pid: 1001,
      bundleId: "C:\\Windows\\System32\\notepad.exe",
      launchPath: "C:\\Windows\\System32\\notepad.exe",
      kind: "desktop",
    },
    {
      id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      displayName: "Calculator",
      isRunning: false,
      bundleId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      launchPath: "shell:appsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      kind: "uwp",
    },
    {
      id: "C:\\Windows\\System32\\calc.exe",
      displayName: "Legacy Calc",
      isRunning: true,
      pid: 2002,
      launchPath: "C:\\Windows\\System32\\calc.exe",
      kind: "desktop",
    },
  ];

  const windows: CuaWindowInfo[] = options?.windows ?? [
    {
      windowId: "4660", // 0x1234
      pid: 1001,
      appName: "notepad.exe",
      title: "Untitled - Notepad",
      bounds: { x: 10, y: 20, width: 800, height: 600 },
      isOnScreen: true,
      minimized: false,
    },
    {
      windowId: "9999",
      pid: 2002,
      appName: "calc.exe",
      title: "Calculator",
      bounds: { x: 100, y: 100, width: 320, height: 500 },
      isOnScreen: true,
      minimized: false,
    },
  ];

  const backend: CuaBackend = {
    async start() {
      calls.push({ method: "start", args: [] });
    },
    async dispose() {
      calls.push({ method: "dispose", args: [] });
    },
    async listApps() {
      calls.push({ method: "listApps", args: [] });
      return apps.map((a) => ({ ...a }));
    },
    async listWindows(filter) {
      calls.push({ method: "listWindows", args: [filter] });
      return windows
        .filter((w) => (filter?.pid !== undefined ? w.pid === filter.pid : true))
        .filter((w) => (filter?.onScreenOnly ? w.isOnScreen : true))
        .map((w) => ({ ...w, bounds: { ...w.bounds } }));
    },
    async launchApp(app) {
      calls.push({ method: "launchApp", args: [app] });
      return { dispatched: true, deliveryMode: "foreground", data: { pid: 3003 } };
    },
    async getScreenSize() {
      calls.push({ method: "getScreenSize", args: [] });
      return { width: 1920, height: 1080 };
    },
    async getDesktopState(opts): Promise<CuaDesktopState> {
      calls.push({ method: "getDesktopState", args: [opts] });
      return {
        screenWidth: 1920,
        screenHeight: 1080,
        screenshot: opts?.includeScreenshot === false ? undefined : makeFakeScreenshot("desk-cap-1", "0"),
        windows: windows.map((w) => ({ ...w })),
      };
    },
    async activateWindow(target) {
      calls.push({ method: "activateWindow", args: [target] });
      return { dispatched: true, deliveryMode: "foreground" };
    },
    async getWindowState(target, opts) {
      calls.push({ method: "getWindowState", args: [target, opts] });
      if (options?.onGetWindowState) {
        return options.onGetWindowState(target, opts);
      }
      return {
        windowId: target.windowId,
        pid: target.pid,
        snapshotId: "s00000001",
        captureId: opts.includeScreenshot ? "cap-default" : undefined,
        treeMarkdown: opts.includeAccessibilityTree ? "[1] Button 'OK'" : undefined,
        screenshot: opts.includeScreenshot
          ? makeFakeScreenshot("cap-default", target.windowId)
          : undefined,
      };
    },
    async click(target, pointOrElement, opts) {
      calls.push({ method: "click", args: [target, pointOrElement, opts] });
      if (options?.onClick) {
        return options.onClick(target, pointOrElement, opts);
      }
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async mouseMove(target, point, opts) {
      calls.push({ method: "mouseMove", args: [target, point, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async drag(target, from, to, opts) {
      calls.push({ method: "drag", args: [target, from, to, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async scroll(target, opts) {
      calls.push({ method: "scroll", args: [target, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async pressKey(target, key, opts) {
      calls.push({ method: "pressKey", args: [target, key, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async hotkey(target, keys, opts) {
      calls.push({ method: "hotkey", args: [target, keys, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async typeText(target, text, opts) {
      calls.push({ method: "typeText", args: [target, text, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async paste(target, text, opts) {
      calls.push({ method: "paste", args: [target, text, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async setValue(target, elementId, value, opts) {
      calls.push({ method: "setValue", args: [target, elementId, value, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
    async invokeMenu(target, path, opts) {
      calls.push({ method: "invokeMenu", args: [target, path, opts] });
      return { dispatched: true, deliveryMode: opts.deliveryMode };
    },
  };

  return { backend, calls };
}

function baseConfig(overrides?: Partial<CuaFacadeConfig>): CuaFacadeConfig {
  return {
    scope: "root",
    consentMode: "allow",
    allowlist: [],
    allowSystemInput: true,
    inputGapEnabled: false,
    capturesDir: "C:\\tmp\\cua-test-captures",
    ...overrides,
  };
}

function assertCuaErrorCode(err: unknown, expectedCode: CuaError["code"]): boolean {
  assert.ok(err instanceof CuaError, `Expected CuaError, got ${String(err)}`);
  assert.equal(err.code, expectedCode);
  return true;
}

test("scope enforcement: root allows desktop & multi-app, pinned-window blocks foreign apps and desktop root", async () => {
  const { backend } = createFakeBackend();

  const rootDispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ scope: "root" }),
  });

  const capsRoot = rootDispatcher.getCapabilities();
  assert.equal(capsRoot.scope, "root");
  assert.equal(capsRoot.supportsDesktopRoot, true);

  const deskState = (await rootDispatcher.dispatch("getDesktopState", {})) as CuaDesktopState;
  assert.equal(deskState.screenWidth, 1920);
  assert.equal(deskState.windows.length, 2);

  const { backend: pinnedBackend } = createFakeBackend();
  const pinnedDispatcher = createCuaHostDispatcher({
    backend: pinnedBackend,
    config: baseConfig({
      scope: "pinned-window",
      pinnedTarget: {
        hwnd: "0x1234", // 4660 in decimal
        processId: 1001,
        processName: "notepad.exe",
        title: "Untitled - Notepad",
      },
    }),
  });

  assert.equal(pinnedDispatcher.getCapabilities().supportsDesktopRoot, false);

  await assert.rejects(
    () => pinnedDispatcher.dispatch("getDesktopState", {}),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
  await assert.rejects(
    () => pinnedDispatcher.dispatch("clickDesktop", { x: 10, y: 10 }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
  await assert.rejects(
    () => pinnedDispatcher.dispatch("pressKeyDesktop", { key: "escape" }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
  await assert.rejects(
    () => pinnedDispatcher.dispatch("hotkeyDesktop", { keys: ["ctrl", "c"] }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );

  // Foreign app rejected with SCOPE_RESTRICTED
  await assert.rejects(
    () => pinnedDispatcher.dispatch("getApp", { selector: "calc.exe" }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
  await assert.rejects(
    () => pinnedDispatcher.dispatch("getApp", { selector: "Calculator" }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );

  // Scoped listApps / listWindows only return pinned app & window
  const scopedApps = (await pinnedDispatcher.dispatch("listApps", {})) as CuaAppInfo[];
  assert.equal(scopedApps.length, 1);
  assert.equal(scopedApps[0]?.displayName, "Notepad");

  const scopedWins = (await pinnedDispatcher.dispatch("listWindows", {})) as CuaWindowInfo[];
  assert.equal(scopedWins.length, 1);
  assert.equal(scopedWins[0]?.windowId, "4660");

  // Pinned app and window work, foreign windowId on handle is rejected
  const { appHandle } = (await pinnedDispatcher.dispatch("getApp", {
    selector: "Notepad",
  })) as { appHandle: string; app: CuaAppInfo };

  const win = (await pinnedDispatcher.dispatch("app.getWindow", {
    appHandle,
    windowId: "4660",
  })) as { windowId: string; pid: number };
  assert.equal(win.windowId, "4660");
  assert.equal(win.pid, 1001);

  await assert.rejects(
    () => pinnedDispatcher.dispatch("app.getWindow", { appHandle, windowId: "9999" }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
  await assert.rejects(
    () =>
      pinnedDispatcher.dispatch("window.click", {
        appHandle,
        windowId: "9999",
        target: "s00000001:1",
      }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
});

test("consent gate: allow, allowlist (case-insensitive exe vs case-sensitive AUMID), and prompt caching", async () => {
  const notepadApp: CuaAppInfo = {
    id: "C:\\Windows\\System32\\notepad.exe",
    displayName: "Notepad",
    isRunning: true,
    pid: 1001,
    launchPath: "C:\\Windows\\System32\\notepad.exe",
    kind: "desktop",
  };
  const uwpCalcApp: CuaAppInfo = {
    id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    displayName: "Calculator",
    isRunning: false,
    bundleId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    launchPath: "shell:appsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    kind: "uwp",
  };

  // allow mode
  const allowGate = new CuaConsentGate({
    mode: "allow",
    allowlist: [],
    allowSystemInput: false,
  });
  await allowGate.requireAppConsent(notepadApp, "notepad");
  await allowGate.requireAppConsent(uwpCalcApp, "Calculator");

  // allowlist mode: exe basename case-insensitive, AUMID case-sensitive
  const listGate = new CuaConsentGate({
    mode: "allowlist",
    allowlist: ["NOTEPAD.EXE", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"],
    allowSystemInput: false,
  });
  await listGate.requireAppConsent(notepadApp, "notepad.exe");
  await listGate.requireAppConsent(uwpCalcApp, "Calculator");

  // Wrong-case AUMID should NOT match
  const wrongCaseAumidGate = new CuaConsentGate({
    mode: "allowlist",
    allowlist: ["microsoft.windowscalculator_8wekyb3d8bbwe!app"],
    allowSystemInput: false,
  });
  await assert.rejects(
    () => wrongCaseAumidGate.requireAppConsent(uwpCalcApp, "Calculator"),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );

  // Unlisted app denied
  await assert.rejects(
    () =>
      listGate.requireAppConsent(
        {
          id: "C:\\Windows\\System32\\mspaint.exe",
          displayName: "Paint",
          isRunning: false,
          launchPath: "C:\\Windows\\System32\\mspaint.exe",
        },
        "mspaint.exe",
      ),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );

  // prompt mode: caches allow and deny decisions
  let promptCalls = 0;
  const promptGate = new CuaConsentGate({
    mode: "prompt",
    allowlist: [],
    allowSystemInput: false,
    promptUser: async (req) => {
      promptCalls += 1;
      return req.appName === "Notepad";
    },
  });

  await promptGate.requireAppConsent(notepadApp, "Notepad");
  await promptGate.requireAppConsent(notepadApp, "notepad.exe");
  assert.equal(promptCalls, 1, "allowed app decision should be cached across selectors");

  await assert.rejects(
    () => promptGate.requireAppConsent(uwpCalcApp, "Calculator"),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  await assert.rejects(
    () => promptGate.requireAppConsent(uwpCalcApp, "Calculator"),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  assert.equal(promptCalls, 2, "denied app decision should be cached without re-prompting");
});

test("allowSystemInput=false blocks foreground & desktop input while permitting background actions", async () => {
  const { backend, calls } = createFakeBackend();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ allowSystemInput: false, inputGapEnabled: false }),
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  // Background observation and element actions succeed
  const tree = (await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle,
    windowId: "4660",
  })) as string;
  assert.match(tree, /Button 'OK'/);

  const bgClick = (await dispatcher.dispatch("window.click", {
    appHandle,
    windowId: "4660",
    target: "s00000001:1",
  })) as CuaActionResult;
  assert.equal(bgClick.dispatched, true);
  assert.equal(bgClick.deliveryMode, "background");

  const bgInvoke = (await dispatcher.dispatch("window.invoke", {
    appHandle,
    windowId: "4660",
    elementId: "s00000001:1",
  })) as CuaActionResult;
  assert.equal(bgInvoke.dispatched, true);

  const bgType = (await dispatcher.dispatch("window.typeText", {
    appHandle,
    windowId: "4660",
    text: "hello",
    useSystemInput: false,
  })) as CuaActionResult;
  assert.equal(bgType.deliveryMode, "background");

  // When allowSystemInput=false, default typeText/paste also use background delivery
  const bgTypeDefault = (await dispatcher.dispatch("window.typeText", {
    appHandle,
    windowId: "4660",
    text: "hello default",
  })) as CuaActionResult;
  assert.equal(bgTypeDefault.deliveryMode, "background");

  const bgPasteDefault = (await dispatcher.dispatch("window.paste", {
    appHandle,
    windowId: "4660",
    text: "pasted default",
  })) as CuaActionResult;
  assert.equal(bgPasteDefault.deliveryMode, "background");

  // Explicit foreground / desktop actions blocked with SYSTEM_INPUT_DENIED
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.click", {
        appHandle,
        windowId: "4660",
        target: [50, 60],
        useSystemInput: true,
      }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );
  await assert.rejects(
    () => dispatcher.dispatch("window.activate", { appHandle, windowId: "4660" }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );
  await assert.rejects(
    () => dispatcher.dispatch("app.activate", { appHandle }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.typeText", {
        appHandle,
        windowId: "4660",
        text: "explicit foreground",
        useSystemInput: true,
      }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.paste", {
        appHandle,
        windowId: "4660",
        text: "pasted foreground",
        useSystemInput: true,
      }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );
  await assert.rejects(
    () => dispatcher.dispatch("clickDesktop", { x: 100, y: 100 }),
    (err) => assertCuaErrorCode(err, "SYSTEM_INPUT_DENIED"),
  );

  // Ensure activateWindow was never called on backend
  assert.equal(calls.filter((c) => c.method === "activateWindow").length, 0);
});

test("InputGapGate waits until quiet and throws USER_ACTIVE when user stays busy", async () => {
  let fakeNow = 0;
  const idleReadings = [50, 120, 350, 600];
  let idx = 0;

  const gate = new InputGapGate({
    enabled: true,
    getIdleMs: async () => idleReadings[Math.min(idx++, idleReadings.length - 1)] ?? 0,
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms;
    },
    pollIntervalMs: 25,
  });

  await gate.waitForQuiet("systemInput");
  assert.equal(idx, 4);
  assert.equal(fakeNow, 75);

  // Busy user exceeds maxWaitMs -> USER_ACTIVE
  let busyNow = 0;
  const busyGate = new InputGapGate({
    enabled: true,
    getIdleMs: async () => 10,
    now: () => busyNow,
    sleep: async (ms) => {
      busyNow += ms;
    },
    pollIntervalMs: 50,
    policies: {
      systemInput: { quietForMs: 500, maxWaitMs: 200 },
    },
  });

  await assert.rejects(
    () => busyGate.waitForQuiet("systemInput"),
    (err) => assertCuaErrorCode(err, "USER_ACTIVE"),
  );
  assert.equal(busyNow, 200);

  // Integrated into dispatcher: foreground click fails with USER_ACTIVE
  const { backend } = createFakeBackend();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ allowSystemInput: true, inputGapEnabled: true }),
    inputGap: new InputGapGate({
      enabled: true,
      getIdleMs: async () => 0,
      now: () => busyNow,
      sleep: async (ms) => {
        busyNow += ms;
      },
      policies: {
        systemInput: { quietForMs: 500, maxWaitMs: 100 },
      },
    }),
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.click", {
        appHandle,
        windowId: "4660",
        target: [10, 10],
        useSystemInput: true,
      }),
    (err) => assertCuaErrorCode(err, "USER_ACTIVE"),
  );
});

test("window.getAccessibilityTree showDiff forwards since=lastSnapshotId and formats diff/no_change", async () => {
  let readNum = 0;
  const seenSince: Array<string | undefined> = [];

  const { backend } = createFakeBackend({
    onGetWindowState: (target, opts) => {
      seenSince.push(opts.since);
      readNum += 1;
      if (readNum === 1) {
        return {
          windowId: target.windowId,
          pid: target.pid,
          snapshotId: "s00000001",
          treeMarkdown: "[1] Edit 'Document'",
        };
      }
      if (readNum === 2) {
        return {
          windowId: target.windowId,
          pid: target.pid,
          snapshotId: "s00000002",
          sinceStatus: "diff",
          treeMarkdown: "~ [1] Edit 'Document' value='Hello'",
        };
      }
      return {
        windowId: target.windowId,
        pid: target.pid,
        snapshotId: "s00000003",
        sinceStatus: "no_change",
      };
    },
  });

  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig(),
  });
  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  const first = (await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle,
    windowId: "4660",
    showDiff: true,
  })) as string;
  assert.match(first, /snapshotId=s00000001/);
  assert.match(first, /Edit 'Document'/);

  const second = (await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle,
    windowId: "4660",
    showDiff: true,
  })) as string;
  assert.match(second, /\[diff since s00000001 -> s00000002\]/);
  assert.match(second, /value='Hello'/);

  const third = (await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle,
    windowId: "4660",
    showDiff: true,
  })) as string;
  assert.match(third, /\[no_change since s00000002\]/);

  assert.deepEqual(seenSince, [undefined, "s00000001", "s00000002"]);
});

test("window.getScreenshot tracks captureId for subsequent coordinate clicks", async () => {
  const { backend, calls } = createFakeBackend({
    onGetWindowState: (target) => ({
      windowId: target.windowId,
      pid: target.pid,
      captureId: "cap-wgc-77",
      screenshot: makeFakeScreenshot("cap-wgc-77", target.windowId),
    }),
  });

  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig(),
  });
  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  const shot = (await dispatcher.dispatch("window.getScreenshot", {
    appHandle,
    windowId: "4660",
  })) as CuaProgramImage;
  assert.equal(shot.__cuaImage, true);
  assert.equal(shot.captureId, "cap-wgc-77");

  await dispatcher.dispatch("window.click", {
    appHandle,
    windowId: "4660",
    target: [120, 80],
  });

  const clickCall = calls.find((c) => c.method === "click");
  assert.ok(clickCall);
  assert.deepEqual(clickCall.args[1], { x: 120, y: 80, captureId: "cap-wgc-77" });
});

test("mutating operations serialize via queue and stopped app launches after consent + inputGap", async () => {
  const events: string[] = [];
  const { backend, calls } = createFakeBackend({
    onClick: async (_target, pointOrElement) => {
      const id = "elementId" in pointOrElement ? pointOrElement.elementId : "coord";
      events.push(`start:${id}`);
      await new Promise((r) => setTimeout(r, 15));
      events.push(`end:${id}`);
      return { dispatched: true, deliveryMode: "background" };
    },
  });

  let gapChecks = 0;
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ inputGapEnabled: true }),
    getIdleMs: async () => {
      gapChecks += 1;
      return 5000;
    },
  });

  // Stopped UWP app should trigger launchApp after consent + inputGap("activate")
  const { appHandle, app } = (await dispatcher.dispatch("getApp", {
    selector: "Calculator",
  })) as { appHandle: string; app: CuaAppInfo };
  assert.equal(app.isRunning, true);
  assert.equal(app.pid, 3003);
  assert.equal(gapChecks, 1);
  assert.equal(calls.filter((c) => c.method === "launchApp").length, 1);

  // Concurrent window.invoke calls must execute strictly sequentially
  const { appHandle: notepadHandle } = (await dispatcher.dispatch("getApp", {
    selector: "Notepad",
  })) as { appHandle: string };

  await Promise.all([
    dispatcher.dispatch("window.invoke", {
      appHandle: notepadHandle,
      windowId: "4660",
      elementId: "s00000001:1",
    }),
    dispatcher.dispatch("window.invoke", {
      appHandle: notepadHandle,
      windowId: "4660",
      elementId: "s00000001:2",
    }),
  ]);

  assert.deepEqual(events, [
    "start:s00000001:1",
    "end:s00000001:1",
    "start:s00000001:2",
    "end:s00000001:2",
  ]);
  assert.ok(appHandle);
});

test("findApps caps non-empty queries at 20 matches and parsePngDimensions reads IHDR", async () => {
  const manyApps: CuaAppInfo[] = Array.from({ length: 25 }, (_, i) => ({
    id: `app-${i}`,
    displayName: `Test Tool ${i}`,
    isRunning: false,
  }));
  const { backend } = createFakeBackend({ apps: manyApps });
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig(),
  });

  const all = (await dispatcher.dispatch("findApps", { query: null })) as CuaAppInfo[];
  assert.equal(all.length, 25);

  await assert.rejects(
    () => dispatcher.dispatch("findApps", { query: "Test Tool" }),
    (err) => assertCuaErrorCode(err, "AMBIGUOUS_APP"),
  );

  // Minimal valid PNG header with width=1280, height=720 in IHDR bytes 16..24
  const pngHeader = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
  pngHeader.writeUInt32BE(13, 8);
  pngHeader.write("IHDR", 12, "ascii");
  pngHeader.writeUInt32BE(1280, 16);
  pngHeader.writeUInt32BE(720, 20);
  assert.deepEqual(parsePngDimensions(pngHeader), { width: 1280, height: 720 });
});

test("UWP app handle resolves ApplicationFrameHost.exe windows by title without leaking sibling UWP windows", async () => {
  const uwpCalc: CuaAppInfo = {
    id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    displayName: "Windows Calculator",
    isRunning: true,
    bundleId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
    kind: "uwp",
  };
  const sharedHostWindows: CuaWindowInfo[] = [
    {
      windowId: "9001",
      pid: 7777,
      appName: "ApplicationFrameHost.exe",
      title: "Calculator",
      bounds: { x: 0, y: 0, width: 400, height: 600 },
      isOnScreen: true,
      minimized: false,
    },
    {
      windowId: "9002",
      pid: 7777,
      appName: "ApplicationFrameHost.exe",
      title: "Settings",
      bounds: { x: 100, y: 100, width: 900, height: 700 },
      isOnScreen: true,
      minimized: false,
    },
  ];
  const { backend } = createFakeBackend({ apps: [uwpCalc], windows: sharedHostWindows });
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig(),
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Calculator" })) as { appHandle: string };
  const wins1 = (await dispatcher.dispatch("app.getWindows", { appHandle })) as CuaWindowInfo[];
  assert.deepEqual(wins1.map((w) => w.windowId), ["9001"]);

  // Second call must STILL exclude unrelated sibling UWP windows on the same ApplicationFrameHost PID.
  const wins2 = (await dispatcher.dispatch("app.getWindows", { appHandle })) as CuaWindowInfo[];
  assert.deepEqual(wins2.map((w) => w.windowId), ["9001"]);
});

test("allowSystemInput=true defaults all actions to foreground, consumes captureId once, and expands bare element indices", async () => {
  const { backend, calls } = createFakeBackend();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ allowSystemInput: true, inputGapEnabled: false }),
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as { appHandle: string };

  // Seed lastSnapshotIdByWindow and lastCaptureIdByWindow
  await dispatcher.dispatch("window.getAccessibilityTree", { appHandle, windowId: "4660" });
  await dispatcher.dispatch("window.getScreenshot", { appHandle, windowId: "4660" });

  // All window actions default to foreground when allowSystemInput=true
  const clickRes = (await dispatcher.dispatch("window.click", { appHandle, windowId: "4660", target: [10, 20] })) as CuaActionResult;
  assert.equal(clickRes.deliveryMode, "foreground");
  const click2Res = (await dispatcher.dispatch("window.click", { appHandle, windowId: "4660", target: [30, 40] })) as CuaActionResult;
  assert.equal(click2Res.deliveryMode, "foreground");

  // First click consumed cached captureId; second click must NOT re-send the consumed captureId
  const clickCalls = calls.filter((c) => c.method === "click");
  assert.equal((clickCalls[0]!.args[1] as { captureId?: string }).captureId, "cap-default");
  assert.equal((clickCalls[1]!.args[1] as { captureId?: string }).captureId, undefined);

  const dragRes = (await dispatcher.dispatch("window.drag", { appHandle, windowId: "4660", from: [10, 10], to: [50, 50] })) as CuaActionResult;
  assert.equal(dragRes.deliveryMode, "foreground");

  // Window-scoped mouseMove updates only the virtual agent cursor overlay, so it always uses background delivery.
  const moveRes = (await dispatcher.dispatch("window.mouseMove", { appHandle, windowId: "4660", target: [15, 25] })) as CuaActionResult;
  assert.equal(moveRes.deliveryMode, "background");

  // Bare "[7]" and "42" element indices expand against latest snapshotId ("s00000001")
  const invokeRes = (await dispatcher.dispatch("window.invoke", { appHandle, windowId: "4660", elementId: "[7]" })) as CuaActionResult;
  assert.equal(invokeRes.deliveryMode, "foreground");
  const setValRes = (await dispatcher.dispatch("window.setValue", { appHandle, windowId: "4660", elementId: "42", value: "#123456" })) as CuaActionResult;
  assert.equal(setValRes.deliveryMode, "foreground");

  const invokeCall = calls.filter((c) => c.method === "click").at(-1)!;
  assert.equal((invokeCall.args[1] as { elementId?: string }).elementId, "s00000001:7");
  const setValCall = calls.find((c) => c.method === "setValue")!;
  assert.equal(setValCall.args[1], "s00000001:42");

  // Explicit { useSystemInput: false } can still opt into background per call
  const bgOptIn = (await dispatcher.dispatch("window.click", {
    appHandle,
    windowId: "4660",
    target: "9",
    useSystemInput: false,
  })) as CuaActionResult;
  assert.equal(bgOptIn.deliveryMode, "background");
});

test("getApp('mspaint') binds to running mspaint.exe instead of launching stopped Paint 3D", async () => {
  const apps: CuaAppInfo[] = [
    {
      id: "Microsoft.Paint_8wekyb3d8bbwe",
      displayName: "Paint",
      isRunning: false,
      bundleId: "Microsoft.Paint_8wekyb3d8bbwe",
      kind: "uwp",
    },
    {
      id: "Microsoft.MSPaint_8wekyb3d8bbwe",
      displayName: "Paint 3D",
      isRunning: false,
      bundleId: "Microsoft.MSPaint_8wekyb3d8bbwe",
      kind: "uwp",
    },
  ];
  const windows: CuaWindowInfo[] = [
    {
      windowId: "5555",
      pid: 4321,
      appName: "mspaint.exe",
      title: "Untitled - Paint",
      bounds: { x: 0, y: 0, width: 960, height: 1000 },
      isOnScreen: true,
      minimized: false,
    },
  ];
  const { backend, calls } = createFakeBackend({ apps, windows });
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig(),
  });

  const res = (await dispatcher.dispatch("getApp", { selector: "mspaint" })) as {
    appHandle: string;
    app: CuaAppInfo;
  };
  assert.equal(res.app.pid, 4321);
  assert.equal(res.app.isRunning, true);
  assert.equal(calls.filter((c) => c.method === "launchApp").length, 0, "must NOT launch stopped Paint 3D");
});

test("buildTargetArgs emits only target without conflicting legacy scope/pid/window_id fields", () => {
  const desktop = buildTargetArgs({ kind: "desktop" });
  assert.deepEqual(desktop, {
    target: { kind: "desktop", display_id: "primary" },
  });
  assert.equal("scope" in desktop, false);
  assert.equal("pid" in desktop, false);
  assert.equal("window_id" in desktop, false);

  const win = buildTargetArgs({ kind: "window", pid: 4321, windowId: "5555" });
  assert.deepEqual(win, {
    target: { kind: "window", pid: 4321, window_id: 5555 },
  });
  assert.equal("scope" in win, false);
  assert.equal("pid" in win, false);
  assert.equal("window_id" in win, false);
});

test("BUG-H1: resolveWindowTarget enforces per-app window ownership even after listWindows populates global cache", async () => {
  const { backend, calls } = createFakeBackend();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({
      scope: "root",
      consentMode: "allowlist",
      allowlist: ["notepad.exe"],
      allowSystemInput: true,
      inputGapEnabled: false,
    }),
  });

  // Populate global windowPidCache with all desktop windows, including calc.exe (pid 2002, windowId 9999)
  const allWindows = (await dispatcher.dispatch("listWindows", {})) as CuaWindowInfo[];
  assert.ok(allWindows.some((w) => w.windowId === "9999" && w.pid === 2002));

  // Acquire consented Notepad appHandle (pid 1001, windowId 4660)
  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  // Accessing unconsented calc.exe window through Notepad's handle must be rejected
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.getAccessibilityTree", {
        appHandle,
        windowId: "9999",
      }),
    (err) => assertCuaErrorCode(err, "WINDOW_NOT_FOUND"),
  );

  await assert.rejects(
    () =>
      dispatcher.dispatch("window.click", {
        appHandle,
        windowId: "9999",
        target: [10, 10],
      }),
    (err) => assertCuaErrorCode(err, "WINDOW_NOT_FOUND"),
  );

  // Backend must NEVER have been invoked for pid 2002 on getWindowState or click
  const pid2002StateCalls = calls.filter(
    (c) =>
      c.method === "getWindowState" &&
      (c.args[0] as { pid: number }).pid === 2002,
  );
  const pid2002ClickCalls = calls.filter(
    (c) =>
      c.method === "click" &&
      (c.args[0] as { kind: string; pid?: number }).pid === 2002,
  );
  assert.equal(pid2002StateCalls.length, 0);
  assert.equal(pid2002ClickCalls.length, 0);

  // Owned Notepad window still works normally
  const tree = (await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle,
    windowId: "4660",
  })) as string;
  assert.match(tree, /Button 'OK'/);
});

test("BUG-H2: InputGapGate recognizes agent's own recent input without a 1.5s blind spot for user activity", async () => {
  let fakeNow = 10_000;
  let lastInputAt = 0; // timestamp of last OS input (user or agent)

  const { backend } = createFakeBackend({
    onClick: () => {
      // Simulate SendInput updating OS GetLastInputInfo timestamp
      lastInputAt = fakeNow;
      return { dispatched: true, deliveryMode: "foreground" };
    },
  });

  // Also stamp lastInputAt on activateWindow & pressKey via a thin wrapper
  const wrappedBackend: CuaBackend = {
    ...backend,
    async activateWindow(target, signal) {
      lastInputAt = fakeNow;
      return backend.activateWindow(target, signal);
    },
    async pressKey(target, key, opts, signal) {
      lastInputAt = fakeNow;
      return backend.pressKey(target, key, opts, signal);
    },
  };

  const gate = new InputGapGate({
    enabled: true,
    getIdleMs: async () => fakeNow - lastInputAt,
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms;
    },
    pollIntervalMs: 25,
    policies: {
      activate: { quietForMs: 1000, maxWaitMs: 300 },
      systemInput: { quietForMs: 500, maxWaitMs: 200 },
    },
  });

  const dispatcher = createCuaHostDispatcher({
    backend: wrappedBackend,
    config: baseConfig({ allowSystemInput: true, inputGapEnabled: true }),
    inputGap: gate,
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  // Sequential window.click -> window.click spaced 100ms apart (only agent's input) succeeds
  await dispatcher.dispatch("window.click", { appHandle, windowId: "4660", target: [10, 10] });
  fakeNow += 100;
  await dispatcher.dispatch("window.click", { appHandle, windowId: "4660", target: [20, 20] });

  // Sequential clickDesktop -> pressKeyDesktop spaced 100ms apart succeeds
  fakeNow += 100;
  await dispatcher.dispatch("clickDesktop", { x: 100, y: 100 });
  fakeNow += 100;
  await dispatcher.dispatch("pressKeyDesktop", { key: "enter" });

  // Sequential app.activate -> window.click spaced 100ms apart succeeds
  fakeNow += 100;
  await dispatcher.dispatch("app.activate", { appHandle });
  fakeNow += 100;
  await dispatcher.dispatch("window.click", { appHandle, windowId: "4660", target: [30, 30] });

  // Now simulate user moving the mouse continuously (idleMs = 0) 100ms after the last click.
  // Click 2 MUST immediately detect user activity and fail with USER_ACTIVE (no 1.5s blind spot).
  let userActive = false;
  let loopNow = 20_000;
  let loopLastAgentInputAt = 0;

  const loopBackend = createFakeBackend({
    onClick: () => {
      loopLastAgentInputAt = loopNow;
      return { dispatched: true, deliveryMode: "foreground" };
    },
  }).backend;

  const loopGate = new InputGapGate({
    enabled: true,
    getIdleMs: async () => (userActive ? 0 : loopNow - loopLastAgentInputAt),
    now: () => loopNow,
    sleep: async (ms) => {
      loopNow += ms;
    },
    pollIntervalMs: 25,
    policies: {
      systemInput: { quietForMs: 500, maxWaitMs: 150 },
    },
  });

  const loopDispatcher = createCuaHostDispatcher({
    backend: loopBackend,
    config: baseConfig({ allowSystemInput: true, inputGapEnabled: true }),
    inputGap: loopGate,
  });

  const { appHandle: loopHandle } = (await loopDispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };

  // Click 1 succeeds
  await loopDispatcher.dispatch("window.click", { appHandle: loopHandle, windowId: "4660", target: [10, 10] });

  // 100ms later user starts moving mouse
  loopNow += 100;
  userActive = true;

  await assert.rejects(
    () =>
      loopDispatcher.dispatch("window.click", {
        appHandle: loopHandle,
        windowId: "4660",
        target: [15, 15],
      }),
    (err) => assertCuaErrorCode(err, "USER_ACTIVE"),
  );
});

test("BUG-H4: screenshot_context_missing recovery checks live bounds before refreshing and refuses missing window_bounds", async () => {
  interface ToolInvocation {
    name: string;
    args: Record<string, unknown>;
  }

  function makeToolResult(partial: Partial<ToolResult>): ToolResult {
    return {
      isError: false,
      degraded: false,
      rawJson: "",
      text: "",
      images: [],
      ...partial,
    };
  }

  function createFakeDriver(handlers: {
    getBounds: () => { x: number; y: number; width: number; height: number };
    onCallTool: (name: string, args: Record<string, unknown>) => ToolResult;
  }): { driver: CuaDriverLike; toolCalls: ToolInvocation[] } {
    const toolCalls: ToolInvocation[] = [];
    const driver = {
      async startSession() {
        return { session: "test" };
      },
      async endSession() {
        return { ended: true };
      },
      async shutdown() {},
      async listWindows() {
        return {
          windows: [
            {
              windowId: 4660n,
              pid: 1001,
              appName: "notepad.exe",
              title: "Untitled - Notepad",
              bounds: handlers.getBounds(),
              isOnScreen: true,
              minimized: false,
            },
          ],
        };
      },
      async callTool(name: string, argsJson: string) {
        const parsed = JSON.parse(argsJson) as Record<string, unknown>;
        toolCalls.push({ name, args: parsed });
        return handlers.onCallTool(name, parsed);
      },
    } as unknown as CuaDriverLike;
    return { driver, toolCalls };
  }

  // Case 1: Window resized (800x600 -> 1200x900) after initial screenshot.
  // click returns screenshot_context_missing -> must NOT call get_window_state(include_screenshot: true)
  // and must reject with STALE_SNAPSHOT on both first and second click attempts.
  let currentBounds = { x: 0, y: 0, width: 800, height: 600 };
  const resizedFake = createFakeDriver({
    getBounds: () => currentBounds,
    onCallTool: (name) => {
      if (name === "get_window_state") {
        return makeToolResult({
          structuredJson: JSON.stringify({
            capture_id: "cap-1",
            window_bounds: currentBounds,
          }),
        });
      }
      if (name === "click") {
        return makeToolResult({
          isError: true,
          errorCode: "screenshot_context_missing",
          text: "No screenshot frame for window",
        });
      }
      throw new Error(`Unexpected tool: ${name}`);
    },
  });

  const resizedBackend = createCuaDriverBackend("C:\\tmp\\cua-unused", undefined, {
    driver: resizedFake.driver,
  });
  await resizedBackend.getWindowState(
    { pid: 1001, windowId: "4660" },
    { includeAccessibilityTree: false, includeScreenshot: true },
  );
  assert.equal(resizedFake.toolCalls.filter((c) => c.name === "get_window_state").length, 1);

  // Resize window
  currentBounds = { x: 0, y: 0, width: 1200, height: 900 };

  await assert.rejects(
    () =>
      resizedBackend.click(
        { kind: "window", pid: 1001, windowId: "4660" },
        { x: 100, y: 100, captureId: "cap-1" },
        { deliveryMode: "foreground", button: "left", count: 1 },
      ),
    (err) => assertCuaErrorCode(err, "STALE_SNAPSHOT"),
  );
  // Must NOT have called get_window_state again during recovery
  assert.equal(resizedFake.toolCalls.filter((c) => c.name === "get_window_state").length, 1);

  // Second click still rejects with STALE_SNAPSHOT and still does not call get_window_state
  await assert.rejects(
    () =>
      resizedBackend.click(
        { kind: "window", pid: 1001, windowId: "4660" },
        { x: 100, y: 100 },
        { deliveryMode: "foreground", button: "left", count: 1 },
      ),
    (err) => assertCuaErrorCode(err, "STALE_SNAPSHOT"),
  );
  assert.equal(resizedFake.toolCalls.filter((c) => c.name === "get_window_state").length, 1);

  // Case 2: Unchanged bounds (800x600), but refreshed get_window_state omits window_bounds ->
  // must refuse to blindly retry click and reject with STALE_SNAPSHOT.
  let missingBoundsShotCount = 0;
  const missingBoundsFake = createFakeDriver({
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    onCallTool: (name) => {
      if (name === "get_window_state") {
        missingBoundsShotCount += 1;
        return makeToolResult({
          structuredJson: JSON.stringify(
            missingBoundsShotCount === 1
              ? { capture_id: "cap-init", window_bounds: { x: 0, y: 0, width: 800, height: 600 } }
              : { capture_id: "cap-refresh" }, // window_bounds intentionally missing
          ),
        });
      }
      if (name === "click") {
        return makeToolResult({
          isError: true,
          errorCode: "screenshot_context_missing",
          text: "No screenshot frame for window",
        });
      }
      throw new Error(`Unexpected tool: ${name}`);
    },
  });

  const missingBoundsBackend = createCuaDriverBackend("C:\\tmp\\cua-unused", undefined, {
    driver: missingBoundsFake.driver,
  });
  await missingBoundsBackend.getWindowState(
    { pid: 1001, windowId: "4660" },
    { includeAccessibilityTree: false, includeScreenshot: true },
  );
  await assert.rejects(
    () =>
      missingBoundsBackend.click(
        { kind: "window", pid: 1001, windowId: "4660" },
        { x: 50, y: 60, captureId: "cap-init" },
        { deliveryMode: "foreground", button: "left", count: 1 },
      ),
    (err) => assertCuaErrorCode(err, "STALE_SNAPSHOT"),
  );
  assert.equal(missingBoundsFake.toolCalls.filter((c) => c.name === "get_window_state").length, 2);
  assert.equal(
    missingBoundsFake.toolCalls.filter((c) => c.name === "click").length,
    1,
    "must not blindly retry click when refreshed shot omits window_bounds",
  );

  // Case 3: Unchanged bounds (800x600) AND refreshed get_window_state confirms 800x600 ->
  // retries click without capture_id and succeeds.
  let okClickCalls = 0;
  const okFake = createFakeDriver({
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    onCallTool: (name) => {
      if (name === "get_window_state") {
        return makeToolResult({
          structuredJson: JSON.stringify({
            capture_id: "cap-fresh",
            window_bounds: { x: 0, y: 0, width: 800, height: 600 },
          }),
        });
      }
      if (name === "click") {
        okClickCalls += 1;
        if (okClickCalls === 1) {
          return makeToolResult({
            isError: true,
            errorCode: "screenshot_context_missing",
            text: "No screenshot frame for window",
          });
        }
        return makeToolResult({ text: "clicked" });
      }
      throw new Error(`Unexpected tool: ${name}`);
    },
  });

  const okBackend = createCuaDriverBackend("C:\\tmp\\cua-unused", undefined, {
    driver: okFake.driver,
  });
  await okBackend.getWindowState(
    { pid: 1001, windowId: "4660" },
    { includeAccessibilityTree: false, includeScreenshot: true },
  );
  const res = await okBackend.click(
    { kind: "window", pid: 1001, windowId: "4660" },
    { x: 50, y: 60, captureId: "cap-stale" },
    { deliveryMode: "foreground", button: "left", count: 1 },
  );
  assert.equal(res.dispatched, true);
  const clickCalls = okFake.toolCalls.filter((c) => c.name === "click");
  assert.equal(clickCalls.length, 2);
  assert.equal(clickCalls[0]!.args.capture_id, "cap-stale");
  assert.equal("capture_id" in clickCalls[1]!.args, false, "retry click must omit capture_id");
});

test("BUG-M1: allowSystemInput=false launches stopped apps minimized without foreground input gap", async () => {
  let bgGapChecks = 0;
  const bgFake = createFakeBackend();
  const bgDispatcher = createCuaHostDispatcher({
    backend: bgFake.backend,
    config: baseConfig({ allowSystemInput: false, inputGapEnabled: true }),
    getIdleMs: async () => {
      bgGapChecks += 1;
      return 0;
    },
  });

  const { appHandle } = (await bgDispatcher.dispatch("getApp", { selector: "Calculator" })) as {
    appHandle: string;
  };
  await bgDispatcher.dispatch("app.launch", { appHandle });

  const bgLaunches = bgFake.calls.filter((c) => c.method === "launchApp");
  assert.equal(bgLaunches.length, 2);
  assert.equal((bgLaunches[0]!.args[0] as { startMinimized?: boolean }).startMinimized, true);
  assert.equal((bgLaunches[1]!.args[0] as { startMinimized?: boolean }).startMinimized, true);
  assert.equal(bgGapChecks, 0, "background launch must not run foreground InputGapGate");

  let fgGapChecks = 0;
  const fgFake = createFakeBackend();
  const fgDispatcher = createCuaHostDispatcher({
    backend: fgFake.backend,
    config: baseConfig({ allowSystemInput: true, inputGapEnabled: true }),
    getIdleMs: async () => {
      fgGapChecks += 1;
      return 5000;
    },
  });

  await fgDispatcher.dispatch("getApp", { selector: "Calculator" });
  const fgLaunches = fgFake.calls.filter((c) => c.method === "launchApp");
  assert.equal(fgLaunches.length, 1);
  assert.equal((fgLaunches[0]!.args[0] as { startMinimized?: boolean }).startMinimized, undefined);
  assert.equal(fgGapChecks, 1);
});

test("BUG-M2: UWP app hosted by ApplicationFrameHost.exe is visible and accessible in pinned-window scope", async () => {
  const apps: CuaAppInfo[] = [
    {
      id: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      displayName: "Windows Calculator",
      isRunning: true,
      pid: 5100, // distinct from ApplicationFrameHost.exe PID
      bundleId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      kind: "uwp",
    },
    {
      id: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
      displayName: "Settings",
      isRunning: true,
      pid: 5200,
      bundleId: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
      kind: "uwp",
    },
  ];
  const windows: CuaWindowInfo[] = [
    {
      windowId: "9001",
      pid: 7777,
      appName: "ApplicationFrameHost.exe",
      title: "Calculator",
      bounds: { x: 0, y: 0, width: 400, height: 600 },
      isOnScreen: true,
      minimized: false,
    },
    {
      windowId: "9002",
      pid: 7777,
      appName: "ApplicationFrameHost.exe",
      title: "Settings",
      bounds: { x: 100, y: 100, width: 900, height: 700 },
      isOnScreen: true,
      minimized: false,
    },
  ];
  const { backend } = createFakeBackend({ apps, windows });
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({
      scope: "pinned-window",
      pinnedTarget: {
        hwnd: "9001",
        processId: 7777,
        processName: "ApplicationFrameHost.exe",
        title: "Calculator",
      },
    }),
  });

  const scopedApps = (await dispatcher.dispatch("listApps", {})) as CuaAppInfo[];
  assert.deepEqual(
    scopedApps.map((a) => a.displayName),
    ["Windows Calculator"],
  );

  const { appHandle, app } = (await dispatcher.dispatch("getApp", { selector: "Calculator" })) as {
    appHandle: string;
    app: CuaAppInfo;
  };
  assert.equal(app.displayName, "Windows Calculator");

  const scopedWins = (await dispatcher.dispatch("app.getWindows", { appHandle })) as CuaWindowInfo[];
  assert.deepEqual(
    scopedWins.map((w) => w.windowId),
    ["9001"],
  );

  // Sibling UWP app hosted by the same ApplicationFrameHost PID must still be rejected
  await assert.rejects(
    () => dispatcher.dispatch("getApp", { selector: "Settings" }),
    (err) => assertCuaErrorCode(err, "SCOPE_RESTRICTED"),
  );
});

test("BUG-M3: getApp live-window fallback preserves launchPath and bundleId from catalog for allowlist matching", async () => {
  const apps: CuaAppInfo[] = [
    {
      id: "Microsoft.Paint_8wekyb3d8bbwe!App",
      displayName: "Paint",
      isRunning: false,
      bundleId: "Microsoft.Paint_8wekyb3d8bbwe!App",
      launchPath: "C:\\Windows\\System32\\mspaint.exe",
      kind: "desktop",
    },
    {
      id: "Microsoft.MSPaint_8wekyb3d8bbwe!App",
      displayName: "Paint 3D",
      isRunning: false,
      bundleId: "Microsoft.MSPaint_8wekyb3d8bbwe!App",
      kind: "uwp",
    },
  ];
  const windows: CuaWindowInfo[] = [
    {
      windowId: "5555",
      pid: 4321,
      appName: "mspaint.exe",
      title: "Untitled - Paint",
      bounds: { x: 0, y: 0, width: 960, height: 1000 },
      isOnScreen: true,
      minimized: false,
    },
  ];

  // Allowlist by AUMID
  const { backend: aumidBackend } = createFakeBackend({ apps, windows });
  const aumidDispatcher = createCuaHostDispatcher({
    backend: aumidBackend,
    config: baseConfig({
      consentMode: "allowlist",
      allowlist: ["Microsoft.Paint_8wekyb3d8bbwe!App"],
    }),
  });
  const aumidRes = (await aumidDispatcher.dispatch("getApp", { selector: "mspaint" })) as {
    app: CuaAppInfo;
  };
  assert.equal(aumidRes.app.pid, 4321);
  assert.equal(aumidRes.app.isRunning, true);
  assert.equal(aumidRes.app.bundleId, "Microsoft.Paint_8wekyb3d8bbwe!App");
  assert.equal(aumidRes.app.launchPath, "C:\\Windows\\System32\\mspaint.exe");

  // Allowlist by full executable path
  const { backend: pathBackend } = createFakeBackend({ apps, windows });
  const pathDispatcher = createCuaHostDispatcher({
    backend: pathBackend,
    config: baseConfig({
      consentMode: "allowlist",
      allowlist: ["C:\\Windows\\System32\\mspaint.exe"],
    }),
  });
  const pathRes = (await pathDispatcher.dispatch("getApp", { selector: "mspaint" })) as {
    app: CuaAppInfo;
  };
  assert.equal(pathRes.app.pid, 4321);
  assert.equal(pathRes.app.launchPath, "C:\\Windows\\System32\\mspaint.exe");
});

test("BUG-M4: window.mouseMove succeeds with allowSystemInput=false and skips InputGapGate", async () => {
  let gapChecks = 0;
  const { backend, calls } = createFakeBackend();
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ allowSystemInput: false, inputGapEnabled: true }),
    getIdleMs: async () => {
      gapChecks += 1;
      return 0;
    },
  });

  const { appHandle } = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };
  const res = (await dispatcher.dispatch("window.mouseMove", {
    appHandle,
    windowId: "4660",
    target: [40, 80],
    useSystemInput: true,
  })) as CuaActionResult;

  assert.equal(res.dispatched, true);
  assert.equal(res.deliveryMode, "background");
  assert.equal(gapChecks, 0, "window.mouseMove must not invoke InputGapGate");
  const moveCall = calls.find((c) => c.method === "mouseMove");
  assert.ok(moveCall);
  assert.deepEqual(moveCall.args[2], { deliveryMode: "background" });
});

test("BUG-M6: dispatcher.reset() clears handles and snapshot state while preserving consent decisions", async () => {
  const seenSince: Array<string | undefined> = [];
  let promptCalls = 0;
  const { backend, calls } = createFakeBackend({
    onGetWindowState: (target, opts) => {
      seenSince.push(opts.since);
      return {
        windowId: target.windowId,
        pid: target.pid,
        snapshotId: `s0000000${seenSince.length}`,
        treeMarkdown: "[1] Edit 'Document'",
      };
    },
  });

  const consent = new CuaConsentGate({
    mode: "prompt",
    allowlist: [],
    allowSystemInput: true,
    promptUser: async () => {
      promptCalls += 1;
      return true;
    },
  });

  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ consentMode: "prompt" }),
    consent,
  });

  const first = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };
  await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle: first.appHandle,
    windowId: "4660",
    showDiff: true,
  });
  assert.equal(promptCalls, 1);

  dispatcher.reset();

  // Pre-reset appHandle is no longer valid
  await assert.rejects(
    () =>
      dispatcher.dispatch("window.getAccessibilityTree", {
        appHandle: first.appHandle,
        windowId: "4660",
      }),
    (err) => assertCuaErrorCode(err, "APP_NOT_FOUND"),
  );

  // Re-acquiring Notepad reuses cached consent decision and existing driver session
  const second = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as {
    appHandle: string;
  };
  assert.equal(promptCalls, 1, "cached session consent decision must survive reset()");
  assert.equal(calls.filter((c) => c.method === "start").length, 1, "driver session stays started");

  // Post-reset showDiff sends since=undefined because lastSnapshotIdByWindow was cleared
  await dispatcher.dispatch("window.getAccessibilityTree", {
    appHandle: second.appHandle,
    windowId: "4660",
    showDiff: true,
  });
  assert.deepEqual(seenSince, [undefined, undefined]);
});

test("BUG-M11: displayName slash basename does not match allowlist and concurrent consent callers abort independently", async () => {
  const slashApp: CuaAppInfo = {
    id: "foo-bar-app",
    displayName: "Foo / Bar",
    isRunning: true,
  };
  const allowlistGate = new CuaConsentGate({
    mode: "allowlist",
    allowlist: ["bar"],
    allowSystemInput: false,
  });
  await assert.rejects(
    () => allowlistGate.requireAppConsent(slashApp, "Foo / Bar"),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );

  // Concurrent callers share one prompt; aborting caller 1 must NOT abort caller 2 or the prompt signal
  let promptSignal: AbortSignal | undefined;
  let resolvePrompt!: (allowed: boolean) => void;
  let promptCalls = 0;

  const gate = new CuaConsentGate({
    mode: "prompt",
    allowlist: [],
    allowSystemInput: false,
    promptUser: (_req, sig) => {
      promptCalls += 1;
      promptSignal = sig;
      return new Promise<boolean>((resolve) => {
        resolvePrompt = resolve;
      });
    },
  });

  const targetApp: CuaAppInfo = {
    id: "C:\\Tools\\demo.exe",
    displayName: "Demo",
    isRunning: true,
    launchPath: "C:\\Tools\\demo.exe",
  };

  const ac1 = new AbortController();
  const ac2 = new AbortController();

  const p1 = gate.requireAppConsent(targetApp, "demo", ac1.signal);
  const p2 = gate.requireAppConsent(targetApp, "demo", ac2.signal);

  // Allow microtask so promptUser is invoked once
  await Promise.resolve();
  assert.equal(promptCalls, 1);

  ac1.abort();
  await assert.rejects(() => p1, (err) => assertCuaErrorCode(err, "ABORTED"));
  assert.equal(promptSignal?.aborted, false, "underlying prompt must stay alive while caller 2 waits");

  resolvePrompt(true);
  await p2;

  // When the sole remaining waiter aborts, the underlying prompt signal IS aborted
  let secondPromptSignal: AbortSignal | undefined;
  const gate2 = new CuaConsentGate({
    mode: "prompt",
    allowlist: [],
    allowSystemInput: false,
    promptUser: (_req, sig) => {
      secondPromptSignal = sig;
      return new Promise<boolean>(() => {});
    },
  });
  const ac3 = new AbortController();
  const p3 = gate2.requireAppConsent(targetApp, "demo", ac3.signal);
  await Promise.resolve();
  ac3.abort();
  await assert.rejects(() => p3, (err) => assertCuaErrorCode(err, "ABORTED"));
  assert.equal(secondPromptSignal?.aborted, true, "underlying prompt aborts when last waiter leaves");
});

test("PERF-2: DEFAULT_INPUT_GAP_POLL_INTERVAL_MS is 75ms", () => {
  assert.equal(DEFAULT_INPUT_GAP_POLL_INTERVAL_MS, 75);
});

test("safety policy: always blocks pi-os (WindowsHarness.Host) even when consentMode is allow", async () => {
  const promptCalls: Array<{ kind: string; appName: string; selector: string }> = [];
  const { backend } = createFakeBackend({
    apps: [
      {
        id: "C:\\Users\\user\\AppData\\Local\\pi-os\\WindowsHarness.Host.exe",
        displayName: "WindowsHarness.Host",
        isRunning: true,
        pid: 4444,
        launchPath: "C:\\Users\\user\\AppData\\Local\\pi-os\\WindowsHarness.Host.exe",
        kind: "desktop",
      },
      {
        id: "C:\\Windows\\System32\\notepad.exe",
        displayName: "Notepad",
        isRunning: true,
        pid: 1001,
        launchPath: "C:\\Windows\\System32\\notepad.exe",
        kind: "desktop",
      },
    ],
    windows: [
      {
        windowId: "44440",
        pid: 4444,
        appName: "WindowsHarness.Host.exe",
        title: "pi-os settings",
        bounds: { x: 500, y: 500, width: 460, height: 400 },
        isOnScreen: true,
        minimized: false,
      },
      {
        windowId: "4660",
        pid: 1001,
        appName: "notepad.exe",
        title: "Untitled - Notepad",
        bounds: { x: 10, y: 20, width: 400, height: 400 },
        isOnScreen: true,
        minimized: false,
      },
    ],
  });

  const consent = new CuaConsentGate({
    mode: "allow",
    allowlist: [],
    allowSystemInput: true,
    promptUser: async (req) => {
      promptCalls.push(req);
      return true;
    },
  });

  let foregroundWin: { processName?: string; title?: string; className?: string } | null = {
    processName: "WindowsHarness.Host",
    title: "pi-os",
  };

  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ consentMode: "allow", allowSystemInput: true }),
    consent,
    getForegroundWindow: async () => foregroundWin,
  });

  // 1. Direct getApp("WindowsHarness.Host") is hard-blocked without prompting
  await assert.rejects(
    () => dispatcher.dispatch("getApp", { selector: "WindowsHarness.Host" }),
    (err) => assertCuaErrorCode(err, "POLICY_BLOCKED"),
  );
  assert.equal(promptCalls.length, 0);

  // 2. clickDesktop over pi-os window bounds is hard-blocked without prompting
  await assert.rejects(
    () => dispatcher.dispatch("clickDesktop", { x: 550, y: 550 }),
    (err) => assertCuaErrorCode(err, "POLICY_BLOCKED"),
  );
  assert.equal(promptCalls.length, 0);

  // 3. pressKeyDesktop / hotkeyDesktop while pi-os has foreground focus is hard-blocked
  await assert.rejects(
    () => dispatcher.dispatch("pressKeyDesktop", { key: "Enter" }),
    (err) => assertCuaErrorCode(err, "POLICY_BLOCKED"),
  );
  await assert.rejects(
    () => dispatcher.dispatch("hotkeyDesktop", { keys: ["ctrl", "a"] }),
    (err) => assertCuaErrorCode(err, "POLICY_BLOCKED"),
  );
  assert.equal(promptCalls.length, 0);

  // 4. Normal app (Notepad) works without prompting
  foregroundWin = { processName: "notepad", title: "Untitled - Notepad" };
  const handle = (await dispatcher.dispatch("getApp", { selector: "Notepad" })) as { appHandle: string };
  assert.ok(handle.appHandle);
  assert.equal(promptCalls.length, 0);
});

test("safety policy: sensitive apps & Run dialog always prompt even when consentMode is allow", async () => {
  const promptCalls: Array<{ kind: string; appName: string; selector: string }> = [];
  let nextDecision = false;

  const { backend } = createFakeBackend({
    apps: [
      {
        id: "C:\\Program Files\\1Password\\1Password.exe",
        displayName: "1Password",
        isRunning: true,
        pid: 7001,
        launchPath: "C:\\Program Files\\1Password\\1Password.exe",
        kind: "desktop",
      },
      {
        id: "C:\\Program Files\\WindowsApps\\WindowsTerminal.exe",
        displayName: "Windows Terminal",
        isRunning: true,
        pid: 7002,
        launchPath: "C:\\Program Files\\WindowsApps\\WindowsTerminal.exe",
        kind: "desktop",
      },
      {
        id: "C:\\Windows\\explorer.exe",
        displayName: "File Explorer",
        isRunning: true,
        pid: 7003,
        launchPath: "C:\\Windows\\explorer.exe",
        kind: "desktop",
      },
    ],
    windows: [
      {
        windowId: "70010",
        pid: 7001,
        appName: "1Password.exe",
        title: "1Password",
        bounds: { x: 0, y: 0, width: 500, height: 500 },
        isOnScreen: true,
        minimized: false,
      },
      {
        windowId: "70020",
        pid: 7002,
        appName: "WindowsTerminal.exe",
        title: "PowerShell",
        bounds: { x: 600, y: 0, width: 500, height: 500 },
        isOnScreen: true,
        minimized: false,
      },
      {
        windowId: "70030",
        pid: 7003,
        appName: "explorer.exe",
        title: "Documents",
        bounds: { x: 0, y: 600, width: 500, height: 400 },
        isOnScreen: true,
        minimized: false,
      },
      {
        windowId: "70031",
        pid: 7003,
        appName: "explorer.exe",
        title: "Run",
        bounds: { x: 600, y: 600, width: 400, height: 200 },
        isOnScreen: true,
        minimized: false,
      },
    ],
  });

  const consent = new CuaConsentGate({
    mode: "allow",
    allowlist: [],
    allowSystemInput: true,
    promptUser: async (req) => {
      promptCalls.push(req);
      return nextDecision;
    },
  });

  let foregroundWin: { processName?: string; title?: string; className?: string } | null = null;
  const dispatcher = createCuaHostDispatcher({
    backend,
    config: baseConfig({ consentMode: "allow", allowSystemInput: true }),
    consent,
    getForegroundWindow: async () => foregroundWin,
  });

  // 1. Sensitive app (1Password) prompts even under mode="allow"; denying caches denial
  nextDecision = false;
  await assert.rejects(
    () => dispatcher.dispatch("getApp", { selector: "1Password" }),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  assert.equal(promptCalls.length, 1);
  assert.equal(promptCalls[0]?.kind, "sensitive-app");

  // Second attempt uses cached denial (no duplicate prompt)
  await assert.rejects(
    () => dispatcher.dispatch("clickDesktop", { x: 100, y: 100 }),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  assert.equal(promptCalls.length, 1);

  // 2. Approving sensitive app (Windows Terminal) succeeds and does NOT double-prompt on getWindow / clickDesktop
  nextDecision = true;
  const wt = (await dispatcher.dispatch("getApp", { selector: "Windows Terminal" })) as { appHandle: string };
  assert.equal(promptCalls.length, 2);
  assert.equal(promptCalls[1]?.kind, "sensitive-app");

  await dispatcher.dispatch("app.getWindow", { appHandle: wt.appHandle, windowId: "70020" });
  await dispatcher.dispatch("clickDesktop", { x: 700, y: 100 });
  foregroundWin = { processName: "WindowsTerminal", title: "PowerShell" };
  await dispatcher.dispatch("pressKeyDesktop", { key: "Enter" });
  assert.equal(promptCalls.length, 2, "session approval for WindowsTerminal should be reused across window/desktop calls");

  // 3. Normal app (File Explorer) is allowed without prompting, normal folder window works without prompting,
  //    but Explorer's Run dialog window DOES trigger a sensitive-window prompt!
  const explorer = (await dispatcher.dispatch("getApp", { selector: "File Explorer" })) as { appHandle: string };
  assert.equal(promptCalls.length, 2);
  await dispatcher.dispatch("app.getWindow", { appHandle: explorer.appHandle, windowId: "70030" });
  assert.equal(promptCalls.length, 2);

  nextDecision = false;
  await assert.rejects(
    () => dispatcher.dispatch("app.getWindow", { appHandle: explorer.appHandle, windowId: "70031" }),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  assert.equal(promptCalls.length, 3);
  assert.equal(promptCalls[2]?.kind, "sensitive-window");

  // Desktop keyboard input while Run dialog is foreground also sees the cached denial
  foregroundWin = { processName: "explorer", title: "Run", className: "#32770" };
  await assert.rejects(
    () => dispatcher.dispatch("pressKeyDesktop", { key: "Enter" }),
    (err) => assertCuaErrorCode(err, "CONSENT_DENIED"),
  );
  assert.equal(promptCalls.length, 3);
});
