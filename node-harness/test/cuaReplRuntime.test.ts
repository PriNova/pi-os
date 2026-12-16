import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CuaReplRuntime,
  sanitizeExecArgvForTsWorker,
} from "../src/cua/replRuntime.js";
import {
  CuaError,
  type CuaCapabilities,
  type CuaProgramImage,
  type CuaRpcDispatcher,
} from "../src/cua/types.js";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeCapabilities(overrides?: Partial<CuaCapabilities>): CuaCapabilities {
  return {
    platform: "win32",
    backend: "cua-driver",
    scope: "root",
    allowSystemInput: false,
    inputGapEnabled: true,
    supportsWgc: true,
    supportsShowDiff: true,
    supportsBackgroundInput: true,
    supportsDesktopRoot: true,
    supportsSplitHeldInput: false,
    supportsPatternReflection: false,
    ...overrides,
  };
}

function makeFakeImage(overrides?: Partial<CuaProgramImage>): CuaProgramImage {
  return {
    __cuaImage: true,
    mimeType: "image/png",
    width: 640,
    height: 480,
    data: SAMPLE_PNG_BASE64,
    captureId: "cap-1",
    windowId: "1001",
    ...overrides,
  };
}

function createMockDispatcher(
  handler?: (
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let disposed = false;
  const dispatcher: CuaRpcDispatcher = {
    async dispatch(method, params, signal) {
      calls.push({ method, params });
      if (handler) return handler(method, params, signal);
      return {};
    },
    getCapabilities() {
      return makeCapabilities();
    },
    async dispose() {
      disposed = true;
    },
  };
  return { dispatcher, calls, isDisposed: () => disposed };
}

test("sanitizeExecArgvForTsWorker strips test/eval flags and preserves tsx loaders", () => {
  const cleaned = sanitizeExecArgvForTsWorker([
    "--import",
    "./test/no-live-models.mjs",
    "--import",
    "tsx",
    "--test",
    "--test-concurrency=1",
    "--test-name-pattern",
    "foo",
    "-e",
    "console.log(1)",
    "--require",
    "C:\\tsx\\preflight.cjs",
  ]);
  assert.deepEqual(cleaned, [
    "--import",
    "./test/no-live-models.mjs",
    "--import",
    "tsx",
    "--require",
    "C:\\tsx\\preflight.cjs",
  ]);
});

test("persists const, let, var, destructuring, functions, classes, and strips TS types across calls", async () => {
  const { dispatcher } = createMockDispatcher();
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(`
      type Pair = { a: number; b: string };
      interface CounterBox { count: number }
      enum Mode { Fast = "fast", Safe = "safe" }

      const base: number = await Promise.resolve(10);
      let counter: number = 1;
      var mode: Mode = Mode.Safe;
      const { a, b: label }: Pair = await Promise.resolve({ a: 5, b: "ok" });
      const [first, ...rest]: number[] = [100, 200, 300];

      async function bump(delta: number): Promise<number> {
        counter += delta;
        return counter + base;
      }

      class Box implements CounterBox {
        constructor(public count: number) {}
      }

      for (const temp of [1, 2]) {
        const innerOnly = temp * 2;
        void innerOnly;
      }

      inspect("init", { base, counter, mode, a, label, first, rest });
    `);
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.textOutputs.length, 1);
    assert.match(r1.textOutputs[0]!, /base: 10/);
    assert.match(r1.textOutputs[0]!, /mode: 'safe'/);

    const r2 = await runtime.runCode(`
      const sum = await bump(4);
      const box = new Box(sum);
      const leakedTemp = typeof temp;
      const leakedInner = typeof innerOnly;
      inspect(JSON.stringify({ sum, counter, a, label, first, rest, boxCount: box.count, leakedTemp, leakedInner }));
    `);
    assert.equal(r2.ok, true, r2.error);
    const parsed = JSON.parse(r2.textOutputs[0]!);
    assert.deepEqual(parsed, {
      sum: 15,
      counter: 5,
      a: 5,
      label: "ok",
      first: 100,
      rest: [200, 300],
      boxCount: 15,
      leakedTemp: "undefined",
      leakedInner: "undefined",
    });
  } finally {
    await runtime.dispose();
  }
});

test("proxies cua RPC calls including app -> window chaining and error codes", async () => {
  const shot = makeFakeImage();
  const { dispatcher, calls } = createMockDispatcher(async (method, params) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindows":
        return [
          {
            windowId: "1001",
            pid: 4242,
            appName: "Notepad",
            title: "Untitled - Notepad",
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            isOnScreen: true,
            minimized: false,
          },
        ];
      case "app.getWindow":
        return { windowId: String(params.windowId), pid: 4242, appHandle: String(params.appHandle) };
      case "window.getAccessibilityTree":
        return params.showDiff ? "[diff] +TextBox(e2)" : "[tree] Window > Edit(e1)";
      case "window.click":
        return { dispatched: true, deliveryMode: "background" };
      case "window.getScreenshot":
        return shot;
      case "clickDesktop":
        throw new CuaError("SYSTEM_INPUT_DENIED", "System input disabled");
      default:
        return { ok: true };
    }
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(`
      const app = await cua.getApp("Notepad");
      const wins = await app.getWindows();
      const win = await app.getWindow(wins[0].windowId);
      const tree = await win.getAccessibilityTree({ maxElements: 50 });
      await win.click("e1", { clickCount: 2 });
      inspect(tree);
    `);
    assert.equal(r1.ok, true, r1.error);
    assert.deepEqual(r1.textOutputs, ["[tree] Window > Edit(e1)"]);

    // Follow-up reuses persisted `win` variable and checks error propagation + screenshot
    const r2 = await runtime.runCode(`
      const diff = await win.getAccessibilityTree({ showDiff: true });
      const img = await win.getScreenshot();
      let caughtCode = "";
      try {
        await cua.clickDesktop(10, 20);
      } catch (err: any) {
        caughtCode = err.code ?? "";
      }
      inspect(diff, img, "caught:" + caughtCode);
    `);
    assert.equal(r2.ok, true, r2.error);
    assert.deepEqual(r2.textOutputs, ["[diff] +TextBox(e2)", "caught:SYSTEM_INPUT_DENIED"]);
    assert.equal(r2.images.length, 1);
    assert.equal(r2.images[0]!.mimeType, "image/png");
    assert.equal(r2.images[0]!.data, SAMPLE_PNG_BASE64);
    assert.equal(r2.images[0]!.width, 640);
    assert.equal(r2.images[0]!.height, 480);

    assert.deepEqual(
      calls.map((c) => c.method),
      [
        "getApp",
        "app.getWindows",
        "app.getWindow",
        "window.getAccessibilityTree",
        "window.click",
        "window.getAccessibilityTree",
        "window.getScreenshot",
        "clickDesktop",
      ],
    );
    assert.deepEqual(calls[4]!.params, {
      appHandle: "app-1",
      windowId: "1001",
      target: { elementId: "e1" },
      clickCount: 2,
    });
  } finally {
    await runtime.dispose();
  }
});

test("enforces text byte budget (64 KB), image cap (8), and captures console output", async () => {
  const { dispatcher } = createMockDispatcher(async (method) => {
    if (method === "window.getScreenshot") return makeFakeImage();
    return {};
  });
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const res = await runtime.runCode(`
      console.log("hello console");
      console.warn("watch out");
      const img = {
        __cuaImage: true,
        mimeType: "image/png",
        width: 100,
        height: 50,
        data: ${JSON.stringify(SAMPLE_PNG_BASE64)},
      };
      for (let i = 0; i < 10; i++) {
        inspect(img);
      }
      inspect("x".repeat(70_000));
    `);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.images.length, 8);
    assert.equal(res.droppedImages, 2);
    assert.equal(res.truncatedText, true);
    assert.equal(res.textOutputs[0], "hello console");
    assert.equal(res.textOutputs[1], "[warn] watch out");
    const totalBytes = res.textOutputs.reduce((acc, s) => acc + Buffer.byteLength(s, "utf8"), 0);
    assert.ok(totalBytes <= 65_536, `expected <= 65536 bytes, got ${totalBytes}`);
  } finally {
    await runtime.dispose();
  }
});

test("reset clears persisted variables and spawns a fresh worker", async () => {
  const { dispatcher } = createMockDispatcher();
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(`const sticky = 99; inspect(sticky);`);
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.textOutputs, ["99"]);

    await runtime.reset();

    const r2 = await runtime.runCode(`inspect(typeof sticky);`);
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.textOutputs, ["undefined"]);
  } finally {
    await runtime.dispose();
  }
});

test("timeout terminates hanging script and recovers cleanly on next call", async () => {
  const { dispatcher } = createMockDispatcher();
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const setRes = await runtime.runCode(`const beforeTimeout = "kept?";`);
    assert.equal(setRes.ok, true);

    const timed = await runtime.runCode(`await new Promise(() => {});`, {
      timeoutMs: 1_000,
    });
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);
    assert.match(timed.error ?? "", /timed out/i);

    const after = await runtime.runCode(`inspect(typeof beforeTimeout, 1 + 1);`);
    assert.equal(after.ok, true, after.error);
    assert.deepEqual(after.textOutputs, ["undefined 2"]);
  } finally {
    await runtime.dispose();
  }
});

test("AbortSignal cancels running script, aborts in-flight RPC, and leaves runtime reusable", async () => {
  let rpcAborted = false;
  let notifyRpcStarted!: () => void;
  const rpcStarted = new Promise<void>((resolve) => {
    notifyRpcStarted = resolve;
  });

  const { dispatcher } = createMockDispatcher(async (method, _params, signal) => {
    if (method === "listApps") {
      notifyRpcStarted();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            rpcAborted = true;
            reject(new CuaError("ABORTED", "aborted"));
          },
          { once: true },
        );
      });
    }
    return [];
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const controller = new AbortController();
    const runPromise = runtime.runCode(`await cua.listApps();`, { signal: controller.signal });
    await rpcStarted;
    controller.abort(new Error("user cancelled"));
    await assert.rejects(
      runPromise,
      (err: unknown) =>
        err instanceof Error && err.name === "AbortError" && /user cancelled/i.test(err.message),
    );
    assert.equal(rpcAborted, true);

    // Subsequent call works on a freshly spawned worker.
    const next = await runtime.runCode(`inspect("recovered");`);
    assert.equal(next.ok, true, next.error);
    assert.deepEqual(next.textOutputs, ["recovered"]);
  } finally {
    await runtime.dispose();
  }
});

test("options spread cannot overwrite bound appHandle, windowId, target, text, or desktop coordinates", async () => {
  const { dispatcher, calls } = createMockDispatcher(async (method, params) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-bound",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindow":
        return { windowId: "1001", pid: 4242, appHandle: String(params.appHandle) };
      case "window.getAccessibilityTree":
        return "[tree]";
      default:
        return { dispatched: true, deliveryMode: "background" };
    }
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const res = await runtime.runCode(`
      const app = await cua.getApp("Notepad");
      const win = await app.getWindow("1001");
      const hostile = {
        windowId: "9999",
        appHandle: "evil",
        text: "override",
        target: "override",
      } as any;
      await win.getAccessibilityTree({ ...hostile, maxElements: 25 });
      await win.click([10, 20] as any, { ...hostile, clickCount: 2 });
      await win.scroll({ ...hostile, direction: "down", amount: 3 });
      await win.typeText("hello world", { ...hostile, useSystemInput: true });
      await cua.clickDesktop(15, 25, { x: 999, y: 888, clickCount: 2 } as any);
    `);
    assert.equal(res.ok, true, res.error);

    const byMethod = new Map(calls.map((c) => [c.method, c.params]));
    assert.deepEqual(byMethod.get("window.getAccessibilityTree"), {
      windowId: "1001",
      appHandle: "app-bound",
      text: "override",
      target: "override",
      maxElements: 25,
    });
    assert.deepEqual(byMethod.get("window.click"), {
      windowId: "1001",
      appHandle: "app-bound",
      text: "override",
      target: [10, 20],
      clickCount: 2,
    });
    assert.deepEqual(byMethod.get("window.scroll"), {
      windowId: "1001",
      appHandle: "app-bound",
      text: "override",
      target: "override",
      direction: "down",
      amount: 3,
    });
    assert.deepEqual(byMethod.get("window.typeText"), {
      windowId: "1001",
      appHandle: "app-bound",
      text: "hello world",
      target: "override",
      useSystemInput: true,
    });
    assert.deepEqual(byMethod.get("clickDesktop"), {
      x: 15,
      y: 25,
      clickCount: 2,
    });
  } finally {
    await runtime.dispose();
  }
});

test("redacts CuaProgramImage nested inside VM-realm objects while inspect(img) still attaches image", async () => {
  const shot = makeFakeImage();
  const { dispatcher } = createMockDispatcher(async (method) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindow":
        return { windowId: "1001", pid: 4242, appHandle: "app-1" };
      case "window.getScreenshot":
        return shot;
      default:
        return {};
    }
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const res = await runtime.runCode(`
      const app = await cua.getApp("Notepad");
      const win = await app.getWindow("1001");
      const img = await win.getScreenshot();
      inspect({ wrapped: img });
      console.log({ nested: { shot: img } });
      inspect(img);
    `);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.textOutputs.length, 2);
    assert.match(res.textOutputs[0]!, /\[CuaProgramImage 640x480 windowId=1001/);
    assert.match(res.textOutputs[1]!, /\[CuaProgramImage 640x480 windowId=1001/);
    for (const out of res.textOutputs) {
      assert.equal(
        out.includes(SAMPLE_PNG_BASE64),
        false,
        `expected base64 payload to be redacted from text output: ${out}`,
      );
    }
    assert.equal(res.images.length, 1);
    assert.equal(res.images[0]!.data, SAMPLE_PNG_BASE64);
    assert.equal(res.images[0]!.width, 640);
    assert.equal(res.images[0]!.height, 480);
  } finally {
    await runtime.dispose();
  }
});

test("rejects idle background-timer CUA RPCs with ABORTED without dispatching", async () => {
  const { dispatcher, calls } = createMockDispatcher(async () => []);
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(`
      setTimeout(() => {
        void cua.listApps().catch((e: any) => {
          (globalThis as any).bgErr = e.code;
        });
      }, 20);
    `);
    assert.equal(r1.ok, true, r1.error);

    // Wait while no eval is active so the scheduled timer fires during idle time.
    await new Promise((resolve) => setTimeout(resolve, 80));

    const r2 = await runtime.runCode(`inspect((globalThis as any).bgErr);`);
    assert.equal(r2.ok, true, r2.error);
    assert.deepEqual(r2.textOutputs, ["ABORTED"]);
    assert.equal(
      calls.filter((c) => c.method === "listApps").length,
      0,
      "dispatcher.dispatch should not be called for idle RPCs",
    );
  } finally {
    await runtime.dispose();
  }
});

test("persists top-level declarations after regex literal inside template literal interpolation", async () => {
  const { dispatcher } = createMockDispatcher();
  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(
      'const s = `${/["}]/g.test("}")}`;\nconst persistedAfterRegex = 42;\ninspect(s, persistedAfterRegex);',
    );
    assert.equal(r1.ok, true, r1.error);
    assert.deepEqual(r1.textOutputs, ["true 42"]);

    const r2 = await runtime.runCode(`inspect(s, persistedAfterRegex);`);
    assert.equal(r2.ok, true, r2.error);
    assert.deepEqual(r2.textOutputs, ["true 42"]);
  } finally {
    await runtime.dispose();
  }
});

test("dehydrates window.getScreenshot() and getDesktopState() over IPC and hydrates on inspect()", async () => {
  const desktopPng = "REVTS1RPUC1QTkctREFUQQ==";
  const { dispatcher } = createMockDispatcher(async (method) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindow":
        return { windowId: "1001", pid: 4242, appHandle: "app-1" };
      case "window.getScreenshot":
        return makeFakeImage();
      case "getDesktopState":
        return {
          screenWidth: 1920,
          screenHeight: 1080,
          windows: [],
          screenshot: makeFakeImage({
            width: 1920,
            height: 1080,
            data: desktopPng,
            windowId: undefined,
          }),
        };
      default:
        return {};
    }
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const r1 = await runtime.runCode(`
      const app = await cua.getApp("Notepad");
      const win = await app.getWindow("1001");
      const img = await win.getScreenshot();
      inspect(JSON.stringify({
        hasRef: typeof img.imageRef === "string",
        dataType: typeof img.data,
        width: img.width,
        height: img.height,
      }));
      inspect(img);
    `);
    assert.equal(r1.ok, true, r1.error);
    assert.deepEqual(JSON.parse(r1.textOutputs[0]!), {
      hasRef: true,
      dataType: "undefined",
      width: 640,
      height: 480,
    });
    assert.equal(r1.images.length, 1);
    assert.equal(r1.images[0]!.data, SAMPLE_PNG_BASE64);

    const r2 = await runtime.runCode(`
      const state = await cua.getDesktopState({ includeScreenshot: true });
      inspect(JSON.stringify({
        hasRef: typeof state.screenshot?.imageRef === "string",
        dataType: typeof state.screenshot?.data,
        width: state.screenshot?.width,
        height: state.screenshot?.height,
      }));
      inspect(state.screenshot);
    `);
    assert.equal(r2.ok, true, r2.error);
    assert.deepEqual(JSON.parse(r2.textOutputs[0]!), {
      hasRef: true,
      dataType: "undefined",
      width: 1920,
      height: 1080,
    });
    assert.equal(r2.images.length, 1);
    assert.equal(r2.images[0]!.data, desktopPng);
    assert.equal(r2.images[0]!.width, 1920);
    assert.equal(r2.images[0]!.height, 1080);
  } finally {
    await runtime.dispose();
  }
});

test("evicts oldest cached screenshot references FIFO and reports expired notice", async () => {
  let shotIdx = 0;
  const payloads = ["UEFZT0FELTE=", "UEFZT0FELTI=", "UEFZT0FELTM="];
  const { dispatcher } = createMockDispatcher(async (method) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindow":
        return { windowId: "1001", pid: 4242, appHandle: "app-1" };
      case "window.getScreenshot":
        return makeFakeImage({ data: payloads[shotIdx++]! });
      default:
        return {};
    }
  });

  const runtime = new CuaReplRuntime(dispatcher, { maxStoredImages: 2 });
  try {
    const res = await runtime.runCode(`
      const app = await cua.getApp("Notepad");
      const win = await app.getWindow("1001");
      const s1 = await win.getScreenshot();
      const s2 = await win.getScreenshot();
      const s3 = await win.getScreenshot();
      inspect(s1, s2, s3);
    `);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.images.length, 2);
    assert.equal(res.images[0]!.data, payloads[1]);
    assert.equal(res.images[1]!.data, payloads[2]);
    assert.ok(
      res.textOutputs.some((line) => /expired from cache/i.test(line)),
      `expected expiry notice in textOutputs, got: ${JSON.stringify(res.textOutputs)}`,
    );
  } finally {
    await runtime.dispose();
  }
});

test("includeImages: false suppresses image hydration and reports suppressedImages count", async () => {
  const { dispatcher } = createMockDispatcher(async (method) => {
    switch (method) {
      case "getApp":
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 4242 },
        };
      case "app.getWindow":
        return { windowId: "1001", pid: 4242, appHandle: "app-1" };
      case "window.getScreenshot":
        return makeFakeImage();
      default:
        return {};
    }
  });

  const runtime = new CuaReplRuntime(dispatcher);
  try {
    const res = await runtime.runCode(
      `
        const app = await cua.getApp("Notepad");
        const win = await app.getWindow("1001");
        inspect("kept text", await win.getScreenshot());
      `,
      { includeImages: false },
    );
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.textOutputs, ["kept text"]);
    assert.deepEqual(res.images, []);
    assert.equal(res.suppressedImages, 1);
  } finally {
    await runtime.dispose();
  }
});
