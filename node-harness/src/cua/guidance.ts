import type { CuaCapabilities } from "./types.js";

/**
 * Concise (~550-650 chars) system prompt addendum injected via `before_agent_start`.
 * Detailed method signatures stay on-demand in `cua_get_api_reference`.
 */
export function buildCuaSystemPromptAddendum(capabilities: CuaCapabilities): string {
  const scopeLine =
    capabilities.scope === "root"
      ? "- Scope: `root` (full Windows desktop across applications; desktop-root queries and actions follow current consent/input policy)."
      : "- Scope: `pinned-window` (restricted to the pinned target window; cross-app and desktop-root actions are blocked).";

  return [
    "## Windows Desktop Automation (CUA REPL)",
    "",
    "You have a persistent TypeScript REPL for Windows UI automation.",
    "- Call `cua_get_api_reference` before your first `cua_run_code` call.",
    "- Run top-level `await` scripts with `cua_run_code`; top-level bindings (`app`, `win`, etc.) persist until `cua_reset`.",
    "- Use `inspect(...values)` to view text/screenshots; no `import()`/`require()` in the REPL, and avoid `bash` pixel-calibration loops.",
    scopeLine,
    "- Never delete files or bypass `POLICY_BLOCKED`, `SYSTEM_INPUT_DENIED`, `BACKGROUND_UNAVAILABLE`, `CONSENT_DENIED`, or `SCOPE_RESTRICTED` via `bash`/scripts; stop and inform the user.",
  ].join("\n");
}

/**
 * Full on-demand API reference returned by `cua_get_api_reference`.
 * Every method listed here maps 1-to-1 to the implemented RPC surface.
 */
export function buildCuaApiReference(capabilities: CuaCapabilities): string {
  return `# Windows CUA REPL API Reference

## Active Session Capabilities
- Platform / Backend: \`${capabilities.platform}\` / \`${capabilities.backend}\`
- Scope: \`${capabilities.scope}\` (${capabilities.scope === "root" ? "full desktop across apps" : "restricted to pinned window"})
- Default input delivery mode: \`${capabilities.allowSystemInput ? "foreground" : "background"}\` (\`allowSystemInput: ${capabilities.allowSystemInput}\`)
- Input-gap guard (pauses/blocks foreground input while user is active): \`${capabilities.inputGapEnabled}\`
- WGC capture: \`${capabilities.supportsWgc}\` | Tree diff (\`showDiff\`): \`${capabilities.supportsShowDiff}\` | Background input: \`${capabilities.supportsBackgroundInput}\` | Desktop root: \`${capabilities.supportsDesktopRoot}\`
- Split held input (\`mouseDown\`/\`mouseUp\`/\`keyDown\`/\`keyUp\`): \`false\` (not supported)
- UIA pattern reflection: \`false\` (not supported)

## REPL Execution Model & Globals
- Top-level \`await\` and TypeScript type annotations are supported.
- Top-level \`const\`, \`let\`, \`var\`, destructuring, \`function\`, \`async function\`, and \`class\` bindings persist across \`cua_run_code\` calls until \`cua_reset\` or a script timeout.
- \`inspect(...values)\`: outputs strings/objects to text (up to 64 KB per call) and attaches \`CuaProgramImage\` screenshots as vision images (up to 8 images per call). \`console.log\`, \`console.warn\`, and \`console.error\` also append to text output.
- Available standard globals: \`setTimeout\`, \`clearTimeout\`, \`Promise\`, \`URL\`, \`Buffer\`, \`TextEncoder\`, \`TextDecoder\`, \`AbortController\`, \`structuredClone\`.
- No Node module imports (\`import()\`, \`require()\`, \`fs\`) inside \`cua_run_code\` (isolated VM). \`CuaProgramImage\` is an in-memory screenshot handle with \`width\` and \`height\`; call \`inspect(img)\` to view it.

## Global \`cua\` API

### Discovery & State
- \`cua.getCapabilities(): Promise<CuaCapabilities>\`
- \`cua.listApps(): Promise<CuaAppInfo[]>\`
  Returns \`{ id, displayName, isRunning, pid?, bundleId?, launchPath?, kind? }\`.
- \`cua.findApps(query?: string | null): Promise<CuaAppInfo[]>\`
  Case-insensitive filter across app names/IDs/paths (pass \`null\` or omit for all).
- \`cua.getState(): Promise<{ apps: CuaAppInfo[]; browsers: unknown[] }>\`
  Returns current scoped apps snapshot.
- \`cua.listWindows(filter?: { pid?: number; onScreenOnly?: boolean }): Promise<CuaWindowInfo[]>\`
  Returns \`{ windowId, pid, appName, title, bounds: { x, y, width, height }, isOnScreen, minimized }\`.
- \`cua.getScreenSize(): Promise<{ width: number; height: number }>\`
- \`cua.getDesktopState(options?: { includeScreenshot?: boolean }): Promise<CuaDesktopState>\`
  Returns \`{ screenWidth, screenHeight, windows, screenshot? }\`. Pass \`state.screenshot\` to \`inspect(state.screenshot)\` to view it.

### Desktop-Root Input (requires \`scope: "root"\` and \`allowSystemInput: true\`)
- \`cua.clickDesktop(x: number, y: number, options?: { mouseButton?: "left" | "right" | "middle"; clickCount?: number; modifiers?: ("ctrl" | "alt" | "shift" | "win")[] }): Promise<CuaActionResult>\`
- \`cua.pressKeyDesktop(key: string, options?: { modifiers?: ("ctrl" | "alt" | "shift" | "win")[] }): Promise<CuaActionResult>\`
- \`cua.hotkeyDesktop(keys: string[]): Promise<CuaActionResult>\`

### Application Handle (\`CuaApp\`)
- \`const app = await cua.getApp(selector: string): Promise<CuaApp>\`
  Resolves an app by \`id\`, display name, executable name, or path (may require consent; automatically launches the app if not running in \`root\` scope).
- Properties: \`app.appHandle: string\`, \`app.info: CuaAppInfo\`
- \`app.launch(): Promise<CuaActionResult>\`
- \`app.activate(): Promise<CuaActionResult>\` (requires \`allowSystemInput: true\`)
- \`app.getWindows(): Promise<CuaWindowInfo[]>\`
- \`app.getWindow(windowId: string): Promise<CuaWindow>\`

### Window Handle (\`CuaWindow\`)
- Properties: \`win.windowId: string\`, \`win.pid: number\`, \`win.appHandle: string\`
- \`win.activate(): Promise<CuaActionResult>\` (requires \`allowSystemInput: true\`)
- \`win.getAccessibilityTree(options?: { maxElements?: number; maxDepth?: number; query?: string; showDiff?: boolean; timeoutMs?: number }): Promise<string>\`
  Returns a Markdown UIA tree with element IDs. Pass \`showDiff: true\` on follow-up calls to return only changes since the previous snapshot on this window.
- \`win.getScreenshot(): Promise<CuaProgramImage>\`
  Captures the window as a PNG \`CuaProgramImage\`. Call \`inspect(img)\` to view it.
- \`win.invoke(elementId: string, options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Invokes a UIA control (e.g. Button, MenuItem, CheckBox) by element token (\`<snapshotId>:N\` or bare \`N\` from the latest \`getAccessibilityTree\`).
- \`win.setValue(elementId: string, value: string, options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Sets text/value on a UIA control (\`Edit\`, \`Slider\`, \`ComboBox\`) via UIA \`ValuePattern\` / \`RangeValuePattern\` using the session default delivery mode.
- \`win.invokeMenu(path: string[], options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Traverses and invokes a menu path such as \`["File", "Save"]\`.
- \`win.click(target: { elementId: string } | { x: number; y: number; captureId?: string } | [number, number] | string, options?: { mouseButton?: "left" | "right" | "middle"; clickCount?: number; modifiers?: ("ctrl" | "alt" | "shift" | "win")[]; useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Clicks an element token (or bare index \`N\`) or window-relative screenshot pixel coordinate matching \`win.getScreenshot()\` (\`img.width × img.height\`).
- \`win.mouseMove(target: { x: number; y: number } | [number, number], options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Moves the virtual agent cursor overlay at window-local screenshot coordinates without moving the real OS pointer or requiring \`allowSystemInput: true\`.
- \`win.drag(from: { x: number; y: number } | [number, number], to: { x: number; y: number } | [number, number], options?: { mouseButton?: "left" | "right" | "middle"; modifiers?: ("ctrl" | "alt" | "shift" | "win")[]; durationMs?: number; steps?: number; useSystemInput?: boolean }): Promise<CuaActionResult>\`
- \`win.scroll(options: { x?: number; y?: number; deltaLinesX?: number; deltaLinesY?: number; useSystemInput?: boolean }): Promise<CuaActionResult>\`
  Positive \`deltaLinesY\` scrolls up (reveals content above), negative scrolls down; positive \`deltaLinesX\` scrolls left, negative scrolls right.
- \`win.pressKey(key: string, options?: { modifiers?: ("ctrl" | "alt" | "shift" | "win")[]; useSystemInput?: boolean }): Promise<CuaActionResult>\`
- \`win.hotkey(keys: string[], options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
- \`win.typeText(text: string, options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`
- \`win.paste(text: string, options?: { useSystemInput?: boolean }): Promise<CuaActionResult>\`

## Windows Caveats & Error Handling
- **Default delivery mode**: ${
  capabilities.allowSystemInput
    ? "Foreground system input is **enabled and active by default** for all window actions (`click`, `drag`, `scroll`, `pressKey`, `hotkey`, `typeText`, `paste`, `invoke`, `setValue`, `invokeMenu`). (`win.mouseMove` moves only the virtual agent cursor overlay at window-local screenshot coordinates without moving the real OS pointer or requiring `allowSystemInput: true`.) You do not need to pass `{ useSystemInput: true }` on each call. Avoid forcing `{ useSystemInput: false }` on WinUI3/XAML modal dialogs (e.g. Paint's Edit colors), as background guards can hang XAML dialogs."
    : "Background delivery is **active by default** (`allowSystemInput: false`). All window actions default to background mode; foreground-only actions (`activate`, desktop-root input, or explicit `{ useSystemInput: true }`) fail with `SYSTEM_INPUT_DENIED`."
}
- **Coordinates**: Window \`click\`, \`drag\`, \`mouseMove\` (moves the virtual agent cursor overlay only, without moving the real OS pointer or requiring \`allowSystemInput: true\`), and \`scroll\` coordinates are in **window-local screenshot pixels** matching \`win.getScreenshot()\` (\`img.width × img.height\`).
- **\`showDiff: true\`**: On repeated checks of the same window, call \`win.getAccessibilityTree({ showDiff: true })\` to keep output compact and see exact state changes.
- **Work visually first, use UIA for controls**: Use \`win.click(elementId)\` / \`win.setValue(elementId, value)\` from \`getAccessibilityTree()\` for buttons, sliders, combo boxes, and dialog inputs rather than guessing pixel coordinates; use \`inspect(img)\` and screenshot coordinates for canvases and custom drawings. Avoid shelling out to \`bash\` or external scripts for pixel sampling or slider calibration loops.
- **\`BACKGROUND_UNAVAILABLE\`**: Some apps (e.g. Electron, Chromium, custom DirectX/WinUI3 canvases like MS Paint) reject background pointer/keyboard input. Only retry with \`{ useSystemInput: true }\` when \`allowSystemInput\` is \`true\`; otherwise **stop immediately** and ask the user to enable **"Use foreground system input by default"** in pi-os Settings. Never attempt to bypass this with \`bash\`, PowerShell, Python, or Win32 scripts.
- **\`SYSTEM_INPUT_DENIED\`**: Foreground input was requested while \`allowSystemInput\` is \`false\`. Use background UIA controls if supported; otherwise **stop immediately** and ask the user to enable **"Use foreground system input by default"** in pi-os Settings. Do not loop or fall back to \`bash\`/shell scripts to inject input.
- **\`USER_ACTIVE\` (input gap)**: When \`inputGapEnabled\` is \`true\`, foreground/system input refuses while the user is actively moving the mouse or typing. Pause briefly or inform the user instead of fighting for cursor/focus.
- **\`POLICY_BLOCKED\` / \`CONSENT_DENIED\` / \`SCOPE_RESTRICTED\`**: Interacting with \`pi-os\` itself (\`WindowsHarness.Host\`) is always blocked (\`POLICY_BLOCKED\`), and sensitive/protected apps or windows (password managers, credential/security dialogs, terminals, Explorer Run dialog) always require explicit user confirmation. Stop and report any refusal; never work around refusals through \`bash\` or another tool.
- **\`STALE_SNAPSHOT\` / \`WINDOW_NOT_FOUND\`**: Re-capture the accessibility tree or screenshot, or re-fetch the window via \`app.getWindows()\` / \`app.getWindow(windowId)\`.
- **No unimplemented methods**: Split held input (\`mouseDown\`/\`mouseUp\`/\`keyDown\`/\`keyUp\`) and UIA pattern reflection do not exist on this backend.

## Typical Workflow Example
\`\`\`ts
const app = await cua.getApp("Notepad");
const windows = await app.getWindows();
const win = await app.getWindow(windows[0].windowId);
const tree = await win.getAccessibilityTree({ maxElements: 120 });
inspect(tree);
\`\`\`
Then in a follow-up call (reusing \`win\`):
\`\`\`ts
await win.typeText("Hello from CUA REPL\\n");
inspect(await win.getAccessibilityTree({ showDiff: true }));
inspect(await win.getScreenshot());
\`\`\`
`;
}
