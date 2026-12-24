<p align="center">
  <img src="images/icon.png" alt="StepCast Logo" width="128" height="128" />
</p>

<h1 align="center">StepCast</h1>

**StepCast** is a forward-recording tutorial extension for VS Code. Write code naturally forward, capture clean checkpoints (and newly created files) across multiple files, reset the project cleanly before hitting record, and replay only the net diffs with smooth simulated typing, automatic tab switching, Explorer highlighting, and unchanged-line focus dimming.

---

## Core Workflow

1. **Create a Session** — Press `Ctrl+Alt+O` (`Cmd+Alt+O` on macOS) or click `StepCast` in the bottom-right status bar, then choose **Create New Session**. Recording starts automatically.
2. **Build Forward & Capture Steps** — Code normally across as many files as you like:
   - Newly created workspace files are automatically tracked (ignoring `.vscode/stepcast/`, `.git/`, and `node_modules/`).
   - Terminal commands run in VS Code's integrated terminal are automatically captured (via Shell Integration) and replayed live in a dedicated `StepCast` terminal with simulated typing and post-typing command highlighting.
   - Press **`Save Step`** (`Ctrl+Alt+C` / `Cmd+Alt+C`) whenever you reach a clean, explainable checkpoint.
   - Need to fix a typo in an earlier step? Navigate to that step, fix the code, and run **`StepCast: Update Current Step`** from the Command Palette.
3. **Reset for Video Take** — Press **`Reset to Start`** (`Ctrl+Alt+0` / `Cmd+Alt+0`). Existing files revert to their pre-session state, and session-created files are closed and removed cleanly without save prompts.
4. **Present / Record** — Start your screen recorder and press **`Next Step`** (`Ctrl+Shift+Numpad6` / `Cmd+Shift+Numpad6`) as you narrate. Press `Next Step` again mid-animation to snap immediately, `Prev Step` (`Ctrl+Shift+Numpad4`) to revert instantaneously, or `Toggle Auto-Play` (`Ctrl+Alt+P`) to step automatically.

Sessions are saved as formatted JSON files in `.vscode/stepcast/<session-name>.json` (falling back to VS Code `globalState` when no workspace folder is open).

---

## Commands & Keybindings

| Command | Title | Default Keybinding (Win/Linux / Mac) |
|---|---|---|
| `stepcast.selectSession` | StepCast: Select / Create Session | `Ctrl+Alt+O` / `Cmd+Alt+O` |
| `stepcast.toggleRecord` | StepCast: Start / Stop Recording | `Ctrl+Alt+R` / `Cmd+Alt+R` |
| `stepcast.saveStep` | StepCast: Save Step | `Ctrl+Alt+C` / `Cmd+Alt+C` |
| `stepcast.recordTerminalCommand` | StepCast: Record Terminal Command | *(Command Palette)* |
| `stepcast.updateStep` | StepCast: Update Current Step | *(Command Palette)* |
| `stepcast.nextStep` | StepCast: Next Step | `Ctrl+Shift+Numpad6` / `Cmd+Shift+Numpad6` |
| `stepcast.prevStep` | StepCast: Previous Step | `Ctrl+Shift+Numpad4` / `Cmd+Shift+Numpad4` |
| `stepcast.toggleAutoPlay` | StepCast: Toggle Auto-Play | `Ctrl+Alt+P` / `Cmd+Alt+P` |
| `stepcast.resetToStart` | StepCast: Reset to Start (New Take) | `Ctrl+Alt+0` / `Cmd+Alt+0` |
| `stepcast.clearFocus` | StepCast: Clear Focus Dimming | `Ctrl+Alt+Escape` / `Cmd+Alt+Escape` |

---

## Configuration Settings

| Setting | Type | Default | Description |
|---|---|---|---|
| `stepcast.playbackMode` | `"typing" \| "instant"` | `"typing"` | Animate diffs with simulated typing or apply instantly. |
| `stepcast.typingSpeedMs` | `number` | `12` | Milliseconds between typed characters/bursts. |
| `stepcast.autoPlayDelayMs` | `number` | `1000` | Pause in milliseconds between steps in Auto-Play mode. |
| `stepcast.autoRecordFileCreation` | `boolean` | `true` | Record a `createFile` step automatically when a new workspace file is created during recording. |
| `stepcast.autoRecordTerminalCommands` | `boolean` | `true` | Automatically record commands executed in VS Code's integrated terminal during recording. |
| `stepcast.highlightTerminalCommand` | `boolean` | `true` | Highlight the typed command in the StepCast terminal right before executing it. |
| `stepcast.commandHighlightPauseMs` | `number` | `450` | Pause (ms) after highlighting a terminal command before executing it. |
| `stepcast.showFileCreationToast` | `boolean` | `true` | Show a brief auto-dismissing progress toast when creating a file during playback. |
| `stepcast.fileHighlightDurationMs` | `number` | `2000` | Duration (ms) to highlight newly created files in the Explorer. |
| `stepcast.focusHighlight` | `boolean` | `true` | Dim unchanged lines during edit playback. |
| `stepcast.focusDimOpacity` | `string` | `"0.35"` | Opacity applied to unchanged lines when focus highlight is enabled. |
| `stepcast.focusHighlightDurationMs` | `number` | `3000` | How long (ms) unchanged lines stay dimmed after a step before revealing the full file (`0` disables auto-clear). |
| `stepcast.silentPlayback` | `boolean` | `true` | Suppress intrusive VS Code popups during playback and reset. |

---

## Development & Testing

### Install & Build

```bash
npm install
npm run compile
```

Run the diff engine unit tests:

```bash
npm test
```

### Test in Extension Development Host

1. Open this folder in VS Code.
2. Press **`F5`** (runs **Run StepCast Extension** from `.vscode/launch.json`, which executes `npm: compile` first).
3. In the Extension Development Host window, open any project folder and press `Ctrl+Alt+O` (`Cmd+Alt+O`) to start a StepCast session.

### Package Locally as a `.vsix`

```bash
npm run package
npx @vscode/vsce package
```

Then install the generated `.vsix` file via VS Code (`Extensions` view → `...` → **Install from VSIX...**) or:

```bash
code --install-extension stepcast-0.1.0.vsix
```
