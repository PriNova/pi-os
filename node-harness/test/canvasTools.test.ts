import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostClient } from "../src/hostClient.js";
import { CANVAS_TOOLS, registerCanvasTools } from "../src/agent/canvasTools.js";

function fixture(supports = true) {
  const calls: unknown[] = [];
  const tools = new Map<string, any>();
  const dir = fileURLToPath(new URL("../../shared/fixtures/captures/", import.meta.url));
  let prompt = "";
  registerCanvasTools({ on(event: string, handler: Function) {
    if (event === "before_agent_start") prompt = handler({ systemPrompt: "base" }).systemPrompt;
  }, registerTool(tool: any) { tools.set(tool.name, tool); } } as ExtensionAPI,
    { async invokeTool(name: string, args: unknown) {
      calls.push([name, args]);
      return { ok: true, result: name === "canvas.observe" ? {
        filePath: dir + "window.png", imageId: "frame", bounds: { width: 800, height: 600 },
      } : { ids: [] } };
    } } as unknown as HostClient, "pinned", dir, () => supports);
  return { calls, tools, prompt };
}

test("canvas binds tools to the pinned context and delivers a frame with pixel coordinates", async () => {
  const { calls, tools, prompt } = fixture();
  assert.match(prompt, /^base\n.*canvas_observe then canvas_draw/);
  assert.ok(prompt.length < 300);
  assert.deepEqual([...tools.keys()].sort(), [...CANVAS_TOOLS].sort());
  const { content } = await tools.get("canvas_observe").execute("call", {});
  assert.deepEqual(JSON.parse(content[0].text), { frameId: "frame", viewBox: [0, 0, 800, 600] });
  assert.deepEqual(calls[0], ["canvas.observe", { contextId: "pinned" }]);
  assert.equal(content[1].type, "image");
  const args = { id: "label", frameId: "frame", svg: "<text>Hi</text>" };
  await tools.get("canvas_draw").execute("call", { ...args, contextId: "other" });
  assert.deepEqual(calls[1], ["canvas.draw", { ...args, contextId: "pinned" }]);
  for (const action of ["remove", "clear", "list"]) {
    await tools.get("canvas_" + action).execute("call", { id: "label" });
    assert.equal((calls.at(-1) as string[])[0], "canvas." + action);
  }
});

test("cancelled draws and text-only observations never hit the host", async () => {
  const { calls, tools } = fixture(false);
  await assert.rejects(tools.get("canvas_observe").execute("call", {}), /image-capable/);
  await assert.rejects(tools.get("canvas_draw").execute("call", {}, AbortSignal.abort()), /abort/i);
  assert.deepEqual(calls, []);
});

test("foreground observation keeps the session context and scopes targeting to observe", async () => {
  const { calls, tools } = fixture();
  const observe = tools.get("canvas_observe");
  await observe.execute("call", { target: "foreground", contextId: "other" });
  await observe.execute("call", {});
  assert.deepEqual(calls, [
    ["canvas.observe", { target: "foreground", contextId: "pinned" }],
    ["canvas.observe", { contextId: "pinned" }],
  ]);
});
