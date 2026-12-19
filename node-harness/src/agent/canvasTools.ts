import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostClient, ScreenshotRef } from "../hostClient.js";
import { loadScreenshotImage } from "./screenshotImage.js";

export const CANVAS_TOOLS = ["canvas_observe", "canvas_draw", "canvas_remove", "canvas_list", "canvas_clear"];

export function registerCanvasTools(pi: ExtensionAPI, host: HostClient, contextId: string, dir: string,
  supportsImages: () => boolean) {
  pi.on("before_agent_start", ({ systemPrompt }) => ({
    systemPrompt: systemPrompt + "\nFor on-screen ‘where’ or ‘show me’, point without acting. Use canvas_observe then canvas_draw for SVG drawings or sparse numbered labels. For a different active app use target='foreground'. Reobserve after UI changes. Use canvas_remove for one mark, canvas_clear for all.",
  }));
  const empty = Type.Object({}, { additionalProperties: false });
  const id = Type.String({ minLength: 1, maxLength: 64 });
  const invoke = async <T>(name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const response = await host.invokeTool<T>("canvas." + name, { ...args, contextId }, signal);
    if (!response.ok) throw new Error(response.error.code + ": " + response.error.message);
    return response.result;
  };
  const report = (result: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(result) }], details: {} });
  pi.registerTool({
    name: "canvas_observe", label: "Observe Desktop Canvas", parameters: Type.Object({
      target: Type.Optional(Type.Union([Type.Literal("pinned"), Type.Literal("foreground")])),
    }, { additionalProperties: false }),
    description: "For pointing, drawing or explaining on screen, clear prior marks and capture the pinned window (default) or use target='foreground' for the currently active app without changing the pin. Verify the intended app in the image before drawing. Returns the frameId and pixel dimensions for canvas_draw. Never use as input authorization.",
    async execute(_call, { target }, signal) {
      if (!supportsImages()) throw new Error("Canvas observation requires an image-capable model.");
      const shot = await invoke<ScreenshotRef>("observe", target === undefined ? {} : { target }, signal);
      if (!shot?.filePath || !shot.imageId || !shot.bounds) throw new Error("Missing canvas frame.");
      const image = await loadScreenshotImage(shot.filePath, dir);
      signal?.throwIfAborted();
      return { content: [{ type: "text" as const, text: JSON.stringify({ frameId: shot.imageId,
        viewBox: [0, 0, shot.bounds.width, shot.bounds.height] }) }, image], details: {} };
    },
  });
  pi.registerTool({
    name: "canvas_draw", label: "Draw on Desktop",
    description: "Show click-through SVG on the user's screen. First canvas_observe. Use its pixels within 30s. Same id replaces. SVG fragments without root: g, rect (rx), circle, ellipse, line, polyline, polygon, path (M L H V Q T C S A Z and lowercase), text (x/y baseline, font-size, font-weight bold, text-anchor start/middle/end). Named or hex fill/stroke, none, stroke-width, opacity. For arrows use marker-end='url(#arrow)' on line/path. No CSS, transforms or HTML. Example: <circle cx='80' cy='60' r='22' fill='none' stroke='orange' stroke-width='4'/>. Clear before UI changes. Never cover or imitate security prompts.",
    parameters: Type.Object({ id, frameId: Type.String(), svg: Type.String({ maxLength: 16384 }),
      ttlMs: Type.Optional(Type.Integer({ minimum: 500, maximum: 120000, description: "Default 20000" })) },
      { additionalProperties: false }),
    async execute(_call, args, signal) { return report(await invoke("draw", args, signal)); },
  });
  pi.registerTool({
    name: "canvas_remove", label: "Remove Annotation", description: "Remove a canvas annotation by id.",
    parameters: Type.Object({ id }, { additionalProperties: false }),
    async execute(_call, args, signal) { return report(await invoke("remove", args, signal)); },
  });
  for (const action of ["clear", "list"] as const) {
    pi.registerTool({
      name: "canvas_" + action, label: action === "clear" ? "Clear Desktop Canvas" : "List Annotations",
      description: action === "clear" ? "Erase this context's annotations and invalidate the frame." : "List active annotation IDs.",
      parameters: empty,
      async execute(_call, _args, signal) { return report(await invoke(action, {}, signal)); },
    });
  }
}
