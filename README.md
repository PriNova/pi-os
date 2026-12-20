# pi-os

An OS-level AI layer for Windows, with a draft native macOS port: press a global hotkey in **any** application,
type an instruction, and a [pi](https://github.com/earendil-works/pi) agent
already knows what you were looking at and has tools to act on it.

```
Notepad, Explorer, Excel, browser, anything
        |
   Ctrl+Alt+Space
        |
        v
+---------------------------+      HTTP/JSON       +---------------------------+
|  C# host (hidden WPF)     | -------------------> |  node-harness             |
|  - pins context BEFORE    |   POST /invoke       |  - pi SDK AgentSession    |
|    the popup shows        | <------------------- |  - desktop tools          |
|  - prompt overlay         |  POST /tools/{name}  |  - observe/act loops      |
|  - screenshots, UIA, input|                      |    via pi extensions      |
+---------------------------+                      +---------------------------+
```

The core split:

- **C# host** = stable native substrate: hotkey, context pinning, screenshots,
  UI Automation, input primitives.
- **node-harness** = the intelligence: a real pi session that reasons, picks
  tools, and re-observes after actions.
- Everything rapidly changing lives on the node side or in sidecars — the host
  stays small.

## macOS (draft port)

[`host-macos/`](host-macos/README.md) implements the same host/harness split with
Swift/AppKit, AX, ScreenCaptureKit and native input. **Control+Option+Command+Space**
opens a native bottom-centered Whisper bar; a persistent reader supports sequential
follow-ups. Appearance presets are independent of permissions and pinned authority.
The existing Windows host/input fixes remain intact.

See [build/use instructions](host-macos/README.md),
[architecture and simplification review](host-macos/ARCHITECTURE.md) and
[acceptance/remaining gates](host-macos/ACCEPTANCE.md). This is not full parity or a
notarized distribution. Isolated Mac tools, optional explicitly consented Brave CDP,
credential opt-in and deletion heuristics have deliberately bounded guarantees;
trusted global extensions are arbitrary code, not sandboxed.

## Repository layout

| Path | Purpose |
|------|---------|
| `host-dotnet/` | C# solution: `WindowsHarness.Host` (WPF background app) + `WindowsHarness.Contracts` (shared schema types) |
| `host-macos/` | Swift/AppKit native host, dependency-free Swift package, fixtures and packaging recipes (draft) |
| `node-harness/` | Node service: HTTP server on port 17832, pi SDK agent sessions, desktop tool wrappers |
| `shared/schemas/` | Canonical TypeScript types for the context snapshot (`desktop-context.ts`) |
| `shared/protocol/` | The localhost HTTP contract (`protocol.md`) — ports, endpoints, error model |

## Development

See [`DEVELOPMENT.md`](DEVELOPMENT.md) for prerequisites, build and test
commands, development workflows, environment variables, and instructions for
refreshing the installed application.

## Use it

1. Focus any desktop app (Notepad, Explorer, ...).
2. Press **Ctrl+Alt+Space**.
3. Type an instruction. On Windows, **Include screenshot** is on by default;
   switch it off to omit the initial image attachment. Press **Enter**. The overlay closes instantly and
   focus returns to your app.
4. The persistent reader shows the answer and accepts sequential follow-ups. Logs omit prompt/snapshot contents.

A pi session receives the context summary and, by default, a screenshot. The
Windows switch controls only the initial attachment: local capture stays enabled,
and later screenshot tools remain available for image-capable models. Each new
prompt starts with the switch on if the selected model supports image input.
Text-only models have the switch disabled. If model support cannot be determined
(including an unsaved automatic model choice), the switch stays off until an
image-capable model is selected in Settings. The active session model is checked
again before image attachments are sent.
On Windows, the default `cua-repl` backend (`@trycua/cua-driver`) observes and automates apps through a persistent TypeScript REPL (`cua_run_code`). On macOS—or on Windows when the legacy `host-dotnet` toggle is enabled—the agent uses `desktop_act` on the captured window to focus, click, type, press supported keys or shortcuts, and scroll. Safe action traces are written to
`logs\host.log`; typed content is never logged. Agent mode requires pi
authentication. On Windows, open **Settings → Accounts** to sign in with ChatGPT
or save an OpenRouter API key. The bundled SDK supplies the catalogue and login
flow. No global pi installation is needed. If the browser cannot reach localhost,
paste the full redirect URL into Accounts within five minutes. Credentials are
shared with pi on the same profile. Removing one affects both apps and leaves
environment variables such as `OPENROUTER_API_KEY` intact. Configured status
indicates credential presence, not verified account access.

### Choosing the model

Right-click the tray icon → **Settings…** to pick the agent model and its
reasoning effort. Settings also shows whether the selected model supports image
input, based on pi model metadata. Image-capable models have an **IMG** badge in
the model dropdown. The list shows models with configured authentication, and
effort options adapt to the selected model. The choice persists in
`%LOCALAPPDATA%\pi-os\settings.json`; every new hotkey invocation uses it
(a running task keeps its own model), both switches are logged to
`logs\host.log`.

### Computer use settings (Windows)

The same tray **Settings…** window configures Windows computer use (persisted in
`%LOCALAPPDATA%\pi-os\computer-use.json`; applies to each new invocation).
The **default backend** is **`cua-repl`**, backed in-process by
`@trycua/cua-driver` (`cua_get_api_reference`, `cua_run_code`, `cua_reset`) with
initial hotkey screenshot capture enabled.

| Setting | Default | Purpose |
|---------|---------|---------|
| **Use legacy pinned-window backend (host-dotnet)** | Off | Switches from `cua-repl` back to the legacy single-window C# host (`desktop_act`) and hides the CUA options below. |
| **Scope** | `Windows root (all apps & desktop)` | `Windows root` lets the agent discover and automate apps across the desktop; `Pinned window only` confines `cua-repl` to the single window active at `Ctrl+Alt+Space`. |
| **App consent** | `Allow normal apps (prompt on sensitive apps)` | Controls which apps `cua-repl` may access: **Allow normal apps** allows ordinary apps without prompting; **Ask per app (Prompt)** asks once per session for every app; **Allowlist only** permits only apps matching the allowlist below. |
| **Use foreground system input by default** | On | Sends foreground input (`SendInput`) so Chromium, Electron, WinUI3, and canvas apps (such as browsers, VS Code, or Blender) work out of the box. Turn off to default to background-only delivery (foreground calls return `SYSTEM_INPUT_DENIED`). |
| **Wait for user input gap before foreground input** | On | Waits for you to stop moving the mouse or typing before injecting foreground input (refuses with `USER_ACTIVE` if you stay active instead of fighting for focus). |

Regardless of **App consent**, automating `pi-os` itself (`WindowsHarness.Host`)
is **always blocked** (`POLICY_BLOCKED`), and sensitive/protected apps or
windows (password managers, credential/security dialogs, terminals, Explorer's
Run dialog) **always** require an explicit confirmation prompt (cached per
session).

#### Allowlist format

When **App consent** is set to **Allowlist only**, enter comma- or
newline-separated entries in the **Allowlist** field (duplicates are removed
automatically). Each entry can be:

- **Executable name** (case-insensitive): `notepad.exe`, `blender.exe`, `chrome.exe`
- **Full executable path** (case-insensitive, `\` or `/`): `C:\Program Files\Blender Foundation\Blender 4.3\blender.exe`
- **Display name** (exact, case-insensitive): `Notepad`, `Blender`
- **UWP / Store app AUMID** (exact, case-sensitive; optional `shell:appsFolder\` prefix is stripped): `Microsoft.WindowsCalculator_8wekyb3d8bbwe!App` (discover AUMIDs in PowerShell via `Get-StartApps`)

Non-listed normal apps are denied (`CONSENT_DENIED`). Sensitive/protected apps
still require confirmation even if listed, and `WindowsHarness.Host` remains
always blocked.

### Desktop Canvas (Windows)

With an image-capable model and desktop tools enabled, open the prompt or start
Realtime Voice over an application. Try “Draw an orange circle around the File
menu and label it. Don't click.” Keep that window in front. The annotations
are click-through and expire after 20 seconds by default. Use **Clear Desktop
Canvas** in the tray to dismiss them immediately.

`canvas_observe` clears the previous scene and returns a fresh pinned-window
image, frame ID and pixel viewBox. For 30 seconds, `canvas_draw` accepts
`{frameId, id, svg, ttlMs?}`. Reuse an ID to replace a drawing. Use
`canvas_list`, `canvas_remove` and `canvas_clear` to manage it. Observation
does not authorize computer input.

Supply SVG fragments without a root, for example
`<circle cx="80" cy="60" r="20" stroke="orange" stroke-width="4" fill="none"/>`.
Supported elements include groups, rectangles, circles, ellipses, lines,
polylines, polygons, paths and plain text. Use `marker-end="url(#arrow)"` on
stroked paths or lines. No CSS, transforms, scripts or external resources.
Drawings stay at fixed image coordinates. Changing focus, moving the target
or receiving a scroll notification clears them. Apps that redraw without a
notification can leave marks out of date until cleared or expired.

### Realtime Voice (Windows)

> **Experimental / use at your own risk:** Realtime Voice uses an unofficial ChatGPT/Codex backend endpoint with your ChatGPT OAuth session. `pi-os` is not affiliated with or endorsed by OpenAI. Using consumer OAuth outside official OpenAI clients may violate OpenAI's Terms of Use, stop working without notice, or put your account at risk.

`pi-os` supports live, two-way **Realtime Voice** on Windows using your existing **ChatGPT / Codex OAuth** subscription (**Settings → Accounts → Sign in with ChatGPT**) and WebRTC (`gpt-live-1-codex`, hosted inside a hidden WebView2 runtime with built-in echo cancellation):

- **Start / stop:** Press **`Ctrl+Alt+V`** (toggled in **Settings… → Realtime Voice**), click **Voice** in the `Ctrl+Alt+Space` prompt footer, or use the system tray menu (**Start / Stop Realtime Voice**).
- **Interactive voice mode:** Voice mode captures the active desktop context and initial screenshot (when the model supports images) and displays a compact, non-focus-stealing **Voice Pill** (`Listening` / live tool activity / `Muted`) with hover **Mute** and **Stop** controls. No text Reader or follow-up popup opens during or after voice mode.
- **During a task** the default voice prompt allows a brief acknowledgement, then keeps progress on the pill. You can interrupt or ask for an update. Pi sends the final answer or confirmed failure to voice. Thinking text and intermediate tool-use messages stay out of the voice stream. Custom prompts are preserved.
- **Settings:** Open tray **Settings… → Realtime Voice** to check Codex OAuth status, enable/disable the `Ctrl+Alt+V` global hotkey, pick from 25 supported V3 voices (default `cove`), edit the voice system prompt, or reset to defaults (persisted in `%LOCALAPPDATA%\pi-os\realtime-voice.json`).
- **Safety:** Locking Windows (`Win+L`) ends any active voice call automatically. Delegated desktop tasks still enforce `cua-repl` / `host-dotnet` app consent, sensitive-app confirmations, and `pi-os` self-blocking.
- **Diagnostics:** Filtered provider events and delegation decisions log to `%LOCALAPPDATA%\pi-os\logs\realtime-voice-provider-events.jsonl` (set `PI_OS_REALTIME_VOICE_EVENT_LOG=0` to disable, or set a custom path).

## Configuration

No environment variables are required for normal use. These optional settings
change user-visible behavior:

| Variable | Meaning |
|----------|---------|
| `PI_OS_HOTKEY` | Hotkey override, e.g. `Ctrl+Shift+F9` (default `Ctrl+Alt+Space`) |
| `PI_OS_INVOKE_TIMEOUT_MS` | Maximum time for each request in milliseconds (default `0`, no timeout; set a positive value to enable) |

Other `PI_OS_*` variables are development and test controls documented in
[`DEVELOPMENT.md`](DEVELOPMENT.md).

Artifacts live under `%LOCALAPPDATA%\pi-os\`: `logs\host.log`,
`captures\shot-*.png` (and `captures\cua-shot-*.png` when `PI_OS_CUA_SAVE_CAPTURES=1` is set for `cua-repl`),
`settings.json` (model + reasoning effort), and `computer-use.json` (Windows
computer-use backend settings).

## Reference files

| File | Read when |
|------|-----------|
| `shared/protocol/protocol.md` | You change any endpoint, port, or message shape |
| `shared/schemas/desktop-context.ts` | You touch the context snapshot shape (C# mirror must stay field-compatible) |
| `AGENTS.md` | You use a coding agent in this repository |

## Current capabilities

- Starts from one desktop shortcut and remains available in the system tray.
- Captures the active window, screenshot, focused UI element, and monitor
  information before showing the prompt.
- Uses a pi agent to inspect and interact with the captured window.
- Accepts multiline Windows prompts: Enter submits, Shift+Enter inserts a line
  break, and long text wraps and scrolls. The prompt grows upward while keeping
  its bottom anchored, unless the screen's top edge prevents it. The server allows
  up to 20,000 characters.
- Supports focusing, clicking, typing, key presses, keyboard shortcuts, and
  scrolling.
- Provides model and reasoning-effort settings from the tray menu.
- Supports cancellation, request timeouts, and live task status.
- Displays Windows replies as selectable Markdown with headings, lists, code,
  quotes, and tables. The clipboard keeps the original Markdown. HTML stays
  literal, images show alt text only, and web links open only on user activation.
- Uses `@trycua/cua-driver` (`cua-repl`) by default on Windows for UIA-tree,
  WGC-screenshot, and multi-app automation, with an optional toggle for the
  legacy pinned-window `host-dotnet` backend.
- Protects sensitive targets: elevated windows and `pi-os` itself are always
  blocked; protected apps (password managers, terminals, credential dialogs)
  require confirmation in `cua-repl` and are blocked in the legacy backend.

## License

pi-os is available under the [MIT License](LICENSE). Third-party dependencies
remain subject to their own licenses.
