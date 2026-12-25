<p align="center">
  <img src="images/icon.png" alt="StepCast Logo" width="128" height="128" />
</p>

<h1 align="center">StepCast</h1>

**StepCast** is a forward-recording tutorial extension for VS Code built specifically for YouTube coding tutorials. Write code naturally forward, capture clean checkpoints, file creations/renames/deletes, spotlights, and terminal commands across multiple files, reset your directory to a spotless baseline before hitting record, and replay net diffs with natural simulated typing, Explorer highlighting, unchanged-line dimming + active line glow, Studio Mode, and auto-generated YouTube chapters.

---

## Core Workflow

1. **Open the StepCast Sidebar** — Click the **StepCast** icon in the left Activity Bar (you can also drag it to VS Code's right-hand Secondary Side Bar):
   - **Controls & Settings** gives you live playback/recording buttons plus sliders, presets, toggles, and inputs for every StepCast setting (typing speed, delay between steps, file opening policy, Explorer highlights, clean-room reset, focus/glow, Studio Mode, and terminal replay).
   - **Step Timeline** lets you visually inspect, reorder, rename, merge, insert after, jump to, or chapter-tag any step.
2. **Create or Import a Session** — Click **Sessions…** in the sidebar or press `Ctrl+Alt+O` (`Cmd+Alt+O` on macOS):
   - **Create New Session** automatically snapshots your workspace directory baseline (`baselineFiles` / `baselineDirs`) and starts recording.
   - **Import Session from Git Commits** converts any range of Git commits into a ready-to-replay session (with optional automatic YouTube chapters).
3. **Build Forward & Capture Steps** — Code naturally across as many files as you like:
   - **Full File & Folder Lifecycle:** New files (created via Explorer *or* terminal/external tools), folders, renames, and deletions are recorded automatically.
   - **Save Step (`Ctrl+Alt+C`):** Capture clean code checkpoints whenever a logical chunk is ready.
   - **Spotlight / Explain (`Ctrl+Alt+H`):** Select any lines to record a pure presentation step that centers and highlights that block while dimming everything else.
   - **Terminal Commands:** Commands run in VS Code's integrated terminal are captured via Shell Integration (or manually via `StepCast: Record Terminal Command`, with optional per-step clear).
4. **Clean-Room Reset for a Fresh Take (`Ctrl+Alt+0`)** — Resets every initial file to its exact starting state, deletes session-created *and* untracked/generated files (respecting `.git`, `node_modules`, `.vscode/stepcast`, and `stepcast.resetExcludeGlobs`), prunes empty newly created folders, and closes stray tabs.
5. **Present / Record** — Toggle **YouTube Studio Mode** (`Ctrl+Alt+S`) to hide minimap, breadcrumbs, IntelliSense popups, and diff gutters, then press **`Next Step`** (`Ctrl+Shift+Numpad6`):
   - **Smart File Creation & Opening:** Newly created files are revealed and highlighted in the Explorer sidebar with a green badge + parent propagation. By default (`stepcast.openCreatedFile: "smart"`), StepCast only opens the file if it carries code or is edited/spotlighted in the very next step — preventing jarring blank-tab flashes.
   - **Natural Typing + Active Glow:** Diffs type with organic rhythm while suppressing autocomplete popups, dimming unchanged lines, and applying a soft glow + accent bar to active lines.
   - **Auto-Toggle Terminal:** Stepping back to code automatically collapses the bottom terminal panel; stepping into a terminal command opens it again with a clean customizable prompt.
   - **Export YouTube Chapters:** Run `StepCast: Export YouTube Chapters` after your take to copy ready-to-paste `00:00` timestamps straight to your clipboard.

Sessions are saved as formatted JSON files in `.vscode/stepcast/<session-name>.json` (falling back to VS Code `globalState` when no workspace folder is open).

---

## Commands & Keybindings

| Command | Title | Default Keybinding (Win/Linux / Mac) |
|---|---|---|
| `stepcast.selectSession` | StepCast: Select / Create Session | `Ctrl+Alt+O` / `Cmd+Alt+O` |
| `stepcast.toggleRecord` | StepCast: Start / Stop Recording | `Ctrl+Alt+R` / `Cmd+Alt+R` |
| `stepcast.saveStep` | StepCast: Save Step | `Ctrl+Alt+C` / `Cmd+Alt+C` |
| `stepcast.recordSpotlight` | StepCast: Record Spotlight / Explain Step | `Ctrl+Alt+H` / `Cmd+Alt+H` |
| `stepcast.toggleStudioMode` | StepCast: Toggle YouTube Studio Mode | `Ctrl+Alt+S` / `Cmd+Alt+S` |
| `stepcast.nextStep` | StepCast: Next Step | `Ctrl+Shift+Numpad6` / `Cmd+Shift+Numpad6` |
| `stepcast.prevStep` | StepCast: Previous Step | `Ctrl+Shift+Numpad4` / `Cmd+Shift+Numpad4` |
| `stepcast.toggleAutoPlay` | StepCast: Toggle Auto-Play | `Ctrl+Alt+P` / `Cmd+Alt+P` |
| `stepcast.resetToStart` | StepCast: Reset to Start (New Take) | `Ctrl+Alt+0` / `Cmd+Alt+0` |
| `stepcast.clearFocus` | StepCast: Clear Focus Dimming | `Ctrl+Alt+Escape` / `Cmd+Alt+Escape` |
| `stepcast.recordCloseTab` | StepCast: Record Close Active Tab | *(Command Palette)* |
| `stepcast.recordTerminalCommand` | StepCast: Record Terminal Command | *(Command Palette)* |
| `stepcast.captureBaseline` | StepCast: Capture Clean Directory Baseline | *(Command Palette / Timeline)* |
| `stepcast.markChapter` | StepCast: Mark Step as YouTube Chapter | *(Command Palette / Timeline)* |
| `stepcast.startTakeTimer` | StepCast: Start / Reset Chapter Take Timer | *(Command Palette)* |
| `stepcast.exportChapters` | StepCast: Export YouTube Chapters | *(Command Palette / Timeline)* |
| `stepcast.importFromGit` | StepCast: Import Session from Git Commits | *(Command Palette / Timeline)* |
| `stepcast.updateStep` | StepCast: Update Current Step | *(Command Palette)* |

---

## Key Configuration Settings

| Setting | Default | Description |
|---|---|---|
| `stepcast.openCreatedFile` | `"smart"` | `"smart"` (open created file only if it has code or is changed/spotlighted next), `"always"`, or `"never"`. |
| `stepcast.cleanUntrackedOnReset` | `true` | Delete untracked/generated files and newly created empty folders on Reset to Start. |
| `stepcast.resetExcludeGlobs` | `[".env", ".env.*", "*.vsix"]` | Patterns never deleted during clean-room reset. |
| `stepcast.resetUseTrash` | `false` | Move deleted files to OS trash instead of deleting permanently. |
| `stepcast.closeStrayTabsOnReset` | `true` | Close open editor tabs not in the baseline on reset. |
| `stepcast.fileHighlightBadge` | `"+"` | 1–2 char Explorer badge on newly created files/folders (propagates to parent folders). |
| `stepcast.fileHighlightHoldMs` | `1100` | How long (ms) to hold Explorer focus on newly created files before opening them. |
| `stepcast.fileHighlightDurationMs` | `2500` | How long (ms) the Explorer highlight decoration stays visible. |
| `stepcast.lineDelayMs` | `120` | Wait time (ms) between two lines when Playback Mode is `typing` (`0` uses the default typing beat). |
| `stepcast.naturalTypingCadence` | `true` | Organic typing rhythm (subtle jitter, pauses on newlines/braces, faster imports). |
| `stepcast.focusLineGlow` | `true` | Soft background tint + left accent bar on active/changed/spotlighted lines. |
| `stepcast.suppressIntellisenseDuringTyping` | `true` | Temporarily suppress autocomplete/parameter/hover popups while typing playback runs. |
| `stepcast.autoStudioModeOnPlayback` | `false` | Automatically enable YouTube Studio Mode on playback start. |
| `stepcast.studioFontSize` | `0` | Optional font size override while Studio Mode is active (`0` = unchanged). |
| `stepcast.autoToggleTerminal` | `true` | Automatically hide bottom terminal panel when stepping back to code steps. |
| `stepcast.terminalPromptTemplate` | `"➜ {dir} "` | Clean prompt template (`{dir}` / `{cwd}`) that hides OS usernames and local paths. |
| `stepcast.clearTerminalBeforeCommand` | `false` | Clear the StepCast terminal before every terminal command step. |
| `stepcast.maxOpenTabs` | `0` | Maximum open editor tabs kept during playback (`0` = unlimited). |

---

## Development & Testing

```bash
npm install
npm test
npm run compile
```

### Package Locally as a `.vsix`

```bash
npm run package
npx @vscode/vsce package
```
