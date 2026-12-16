import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCuaReplExtension } from "../src/cua/cuaReplExtension.js";
import {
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

function makeFakeImage(): CuaProgramImage {
  return {
    __cuaImage: true,
    mimeType: "image/png",
    width: 320,
    height: 200,
    data: SAMPLE_PNG_BASE64,
    captureId: "cap-ext-1",
    windowId: "555",
  };
}

function mountExtension(options?: {
  capabilities?: Partial<CuaCapabilities>;
  onDispatch?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}) {
  let dispatcherDisposed = false;
  let dispatcherResetCount = 0;
  const caps = makeCapabilities(options?.capabilities);
  const dispatcher: CuaRpcDispatcher = {
    async dispatch(method, params) {
      if (options?.onDispatch) return options.onDispatch(method, params);
      if (method === "getApp") {
        return {
          appHandle: "app-1",
          app: { id: "notepad.exe", displayName: "Notepad", isRunning: true, pid: 100 },
        };
      }
      if (method === "app.getWindow") {
        return { windowId: "555", pid: 100, appHandle: "app-1" };
      }
      if (method === "window.getScreenshot") {
        return makeFakeImage();
      }
      return {};
    },
    getCapabilities() {
      return caps;
    },
    async reset() {
      dispatcherResetCount += 1;
    },
    async dispose() {
      dispatcherDisposed = true;
    },
  };

  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();

  const extension = createCuaReplExtension({ dispatcher });
  extension.factory({
    on: (event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool: (tool: any) => {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);

  return {
    extension,
    tools,
    handlers,
    isDispatcherDisposed: () => dispatcherDisposed,
    getDispatcherResetCount: () => dispatcherResetCount,
  };
}

async function execTool(tool: any, params: object, signal?: AbortSignal) {
  return tool.execute("call-1", params, signal, undefined, {});
}

test("registers cua_get_api_reference, cua_run_code, cua_reset and appends concise prompt addendum", async () => {
  const { extension, tools, handlers } = mountExtension({
    capabilities: { scope: "pinned-window", supportsDesktopRoot: false },
  });
  try {
    assert.deepEqual([...tools.keys()], [
      "cua_get_api_reference",
      "cua_run_code",
      "cua_reset",
    ]);

    const beforeStart = handlers.get("before_agent_start")?.[0];
    assert.ok(beforeStart, "before_agent_start hook should be registered");
    const out = beforeStart({ systemPrompt: "Base prompt" });
    assert.ok(out.systemPrompt.startsWith("Base prompt\n\n"));
    const addendum = out.systemPrompt.slice("Base prompt\n\n".length);
    assert.ok(addendum.length >= 350 && addendum.length <= 750, `unexpected addendum length: ${addendum.length}`);
    assert.match(addendum, /cua_get_api_reference/);
    assert.match(addendum, /cua_run_code/);
    assert.match(addendum, /pinned-window/);

    const refResult = await execTool(tools.get("cua_get_api_reference"), {});
    assert.equal(refResult.content.length, 1);
    assert.equal(refResult.content[0].type, "text");
    assert.match(refResult.content[0].text, /window\.getAccessibilityTree|getAccessibilityTree/);
    assert.match(refResult.content[0].text, /showDiff/);
    assert.match(refResult.content[0].text, /BACKGROUND_UNAVAILABLE/);
    assert.match(refResult.content[0].text, /USER_ACTIVE/);
  } finally {
    await extension.dispose();
  }
});

test("cua_run_code returns TextContent and ImageContent, suppresses images when unsupported, and cua_reset clears state", async () => {
  const { extension, tools, getDispatcherResetCount } = mountExtension();
  try {
    const r1 = await execTool(tools.get("cua_run_code"), {
      description: "Capture window screenshot and save variable",
      code: `
        const app = await cua.getApp("Notepad");
        const win = await app.getWindow("555");
        const shot = await win.getScreenshot();
        inspect("captured window", shot);
      `,
    });
    assert.equal(r1.details.ok, true);
    assert.equal(r1.content.length, 2);
    assert.deepEqual(r1.content[0], { type: "text", text: "captured window" });
    assert.deepEqual(r1.content[1], {
      type: "image",
      data: SAMPLE_PNG_BASE64,
      mimeType: "image/png",
    });

    // Disable image support for text-only models
    extension.setImageSupport(false);
    const r2 = await execTool(tools.get("cua_run_code"), {
      description: "Inspect screenshot with image support disabled",
      code: `inspect("text still works", await win.getScreenshot());`,
    });
    assert.equal(r2.details.ok, true);
    assert.equal(r2.details.imageCount, 1);
    assert.equal(r2.details.imagesAttached, 0);
    assert.equal(r2.content.some((part: any) => part.type === "image"), false);
    assert.equal(r2.content[0].type, "text");
    assert.equal(r2.content[0].text, "text still works");
    assert.match(r2.content[1].text, /does not support image input/i);

    // Reset clears `win` and calls dispatcher.reset()
    assert.equal(getDispatcherResetCount(), 0);
    const resetRes = await execTool(tools.get("cua_reset"), {});
    assert.equal(resetRes.details.reset, true);
    assert.equal(getDispatcherResetCount(), 1);
    assert.match(resetRes.content[0].text, /reset/i);

    const r3 = await execTool(tools.get("cua_run_code"), {
      description: "Verify variables cleared after reset",
      code: `inspect(typeof win);`,
    });
    assert.equal(r3.details.ok, true);
    assert.deepEqual(r3.content, [{ type: "text", text: "undefined" }]);
  } finally {
    await extension.dispose();
  }
});

test("session_shutdown and dispose clean up runtime worker and dispatcher", async () => {
  const { extension, tools, handlers, isDispatcherDisposed } = mountExtension();

  const r1 = await execTool(tools.get("cua_run_code"), {
    description: "Start worker",
    code: `inspect("alive");`,
  });
  assert.equal(r1.details.ok, true);
  assert.equal(isDispatcherDisposed(), false);

  const shutdown = handlers.get("session_shutdown")?.[0];
  assert.ok(shutdown, "session_shutdown hook should be registered");
  await shutdown();
  assert.equal(isDispatcherDisposed(), true);

  // Calling dispose() again is idempotent
  await extension.dispose();

  // Subsequent execution fails cleanly because runtime is disposed
  await assert.rejects(
    execTool(tools.get("cua_run_code"), {
      description: "Should fail after dispose",
      code: `inspect("nope");`,
    }),
    /disposed/i,
  );
});
