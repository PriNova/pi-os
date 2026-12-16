# pi-os Project Notes

## Command working directories

The repository root has no `package.json`. Run npm scripts from
`node-harness/`, or use `npm --prefix node-harness run <script>` from the root.

## Process safety

Never kill processes by image name (`taskkill /IM node.exe`, `pkill node`, and
similar). Shared runtimes also host unrelated tooling and live user sessions.

Kill only the specific PID this project started:

1. Resolve it: `netstat -ano | grep :<my-port>` — note the PID in the last column.
2. Verify it is not a known live-session process.
3. Kill exactly that PID: `taskkill //PID <pid> //F` (Git Bash: double slashes).

This rule exists because an image-wide `node.exe` kill destroyed a live agent
session on 2026-08-24.

## Stable install is a snapshot

`%LOCALAPPDATA%\pi-os\` (desktop shortcut target) only changes when someone
re-publishes. After implementation changes, run `refresh-install.ps1`
(repo root) — or the README recipe it wraps — and if that is not possible,
explicitly tell the user the installed copy is now stale. Never assume a
freshly built `bin/Debug` or repo state is what runs when the user presses
the hotkey.

## Desktop input invariants (read before touching the input path)

`docs/desktop-input-semantics.md` (tracked) is the binding contract for typed
text input: characters must arrive exactly as sent, `\n` must become a real
line break, keystrokes are paced (default 20 ms/char, `PI_OS_TYPE_INTERVAL_MS`),
and Windows down/up travel in one SendInput batch. Native Mac pairs are balanced
and consecutive, not an atomic OS transaction. Several of these were learned only through live
defects, so read that document and re-run its verification whenever you change
`ComputerUseService` or add a new platform host. Invariants are host-neutral;
mechanisms are Windows-specific — never push them into the shared node layer.

## CUA driver contract verification

Whenever changing `node-harness/src/cua/cuaDriverBackend.ts` or upgrading
`@trycua/cua-driver`, inspect the live tool schemas (`driver.listToolsJson()`)
and run the non-destructive real-driver contract test
(`node-harness/test/cuaDriverContract.test.ts`, included in `npm test`) rather
than relying only on mocked unit tests. Never combine structured `target` with
legacy `scope`/`pid`/`window_id` fields, and isolate persisted settings stores
(`ComputerUseSettings`, `AgentModelSettings`, `AgentResourceSettings`) in
`HarnessServer` tests so live `%LOCALAPPDATA%\pi-os\` config cannot leak into
test runs.

## macOS development and acceptance

Use stable `PI_OS_SIGN_IDENTITY` for installed updates; never silently allow an
ad-hoc/signing-identity change, edit TCC or disable OS protections. Verify an idle
owned executable/PID before replacing or stopping it. `host-macos/README.md` and
`host-macos/ACCEPTANCE.md` describe supported builds and remaining gates.

`npm test` preloads a no-live-provider guard and runs serially. Swift lifecycle
fixtures use the same guard. Do not bypass it or issue local-provider/catalog/
grounding calls while another process owns a local GPU reservation. Coordinate
live-model and visible-desktop fixtures separately; never stop resident models.
Use only dummy fields/counters, not real accounts, credentials or deletion.

Keep native identity/focus/occlusion, cancellation, budgets and uncertainty checks.
Changing appearance never renews or repins authority. Deletion heuristics and
trusted arbitrary extensions are not a filesystem sandbox. Do not claim full parity
from fixture success or change Windows input mechanics in a platform-port patch.

## Progress tracker commits

Do not create separate commits for `docs/progress-tracker.md` status updates.
Include tracker updates in the same commit as the related implementation work
(when applicable). A standalone tracker commit is only acceptable when no
implementation change exists in the same session.

## Versioning

Keep the base app version (`X.Y.Z`) aligned across:
- `node-harness/package.json` (and `node-harness/package-lock.json`)
- `host-dotnet/WindowsHarness.Host/WindowsHarness.Host.csproj` (`<Version>`)
- `host-macos/Resources/Info.plist` (`CFBundleShortVersionString`)

Only bump this base version when the user explicitly asks for a version bump.
Routine merges to `main` rely on `.github/workflows/release.yml` to append
`-build.<run_number>` for the release tag and Windows `pi-os.exe` file/product
version metadata automatically.
