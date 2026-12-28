# Cue

Cue is a quiet desktop audio recorder. It lives in the system tray. A global shortcut (or a tray click) starts and stops a take. Recordings are mixed to stereo and saved as WAV, FLAC, or MP3. WAV is the default.

The product copy in `src-tauri/tauri.conf.json` describes it this way: Cue lives in the tray. Press a shortcut to record your voice, computer sound, or both.

The current build, packaging, and several capture paths are Windows-oriented. Contributions that bring Cue to macOS and Linux are welcome.

## Features

- Tray app with idle, recording, and error icons. The tray menu has **Record / Stop**, a **Setups** submenu of saved preset names with the active setup checked, **Open recordings folder**, **Settings**, and **Quit**.
- Always-on-top recording overlay (the pill) with a live waveform, timer, preset name, and optional start/save/cancel sounds.
- Pill or tray-only recording indicator.
- Global shortcut. The default is `Ctrl+Shift+R`.
- Capture presets. Each setup stores its own microphone, output device, and computer-sound choice:
  - microphone
  - computer sound (loopback from that setup’s output device)
  - a specific app’s audio (Windows)
- Settings uses a custom title bar with Record, Controls, and General tabs. My voice and Computer sound each have a device picker and a live meter. A missing saved device or app stays selected and is shown as unavailable.
- First-run onboarding for the shortcut, optional voice commands, recordings folder, and launch at login.
- Optional **Wake on Voice**: say “cue start recording” or “cue stop recording”. The first enable downloads the [Vosk](https://alphacephei.com/vosk/) small English model (`vosk-model-small-en-us-0.15`).
- System, light, and dark themes.
- Launch at login.
- After a save, **O** opens the folder, **P** plays the file, **C** copies the recording onto the clipboard as a file, and **Delete** moves the take to the Recycle Bin. **Esc** cancels a take or dismisses the overlay.
- Settings can save new takes as WAV, FLAC, or MP3. WAV stays the default: 48 kHz, 16-bit, stereo. FLAC is lossless. MP3 is 192 kbps for sharing.
- **Restore defaults** in Settings asks for confirmation, rewrites `settings.json` to first-run values, restores `Ctrl+Shift+R`, and turns recording sounds back on. Onboarding stays completed.
- Default save location is the user’s Documents folder plus `Cue`. Files are named `YYYY-MM-DD-HHMMSS-<preset>.wav`, `.flac`, or `.mp3`, matching the format selected in Settings.

Settings are stored as `settings.json` in the config directory of `directories::ProjectDirs::from("app", "Cue", "cue")`. The chosen format is the `recordingFormat` field (`wav`, `flac`, or `mp3`). A missing field means WAV. The downloaded voice model is stored under that project’s data directory.

## Requirements

Cue is a Tauri 2 app. Install the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS, then:

| Tool | Notes from this repo |
| --- | --- |
| **Node.js and npm** | Vite 7 in `package-lock.json` requires Node `^20.19.0` or `>=22.12.0`. Use a Node release in that range. |
| **Rust** | `src-tauri/Cargo.toml` uses edition 2021 and Tauri 2. The lockfile pulls crates that need Cargo’s `edition2024` support, which stabilized in Rust 1.85. Use stable `rustup` at 1.85 or newer. On Windows, use the MSVC toolchain. |
| **Windows C++ toolchain** | `scripts/run-tauri.cjs` looks up Visual Studio (or Build Tools) with `Microsoft.VisualStudio.Component.VC.Tools.x86.x64` and loads `VsDevCmd.bat` for x64 so the MSVC compiler and Windows SDK are available. |
| **WebView2** | Required by Tauri on Windows. The NSIS installer can download the WebView2 bootstrapper (`webviewInstallMode`: `downloadBootstrapper`). |
| **Vosk native libraries** | Windows x64 libraries ship in `src-tauri/vosk-bin/vosk-win64-0.3.45/` (`libvosk.dll`, `libvosk.lib`, and MinGW runtime DLLs). `src-tauri/build.rs` adds that folder to the linker search path and copies the DLLs next to the compiled binary. The Rust `vosk` crate is a required dependency. Native Vosk libraries in this tree are the Windows x64 build. |

VS Code users can install the recommended extensions in `.vscode/extensions.json`: `tauri-apps.tauri-vscode` and `rust-lang.rust-analyzer`.

## Install

Clone the repository and install JavaScript dependencies from the lockfile:

```bash
git clone https://github.com/artyhq/cue.git
cd cue
npm install
```

`npm ci` also works and uses `package-lock.json` exactly.

## Development

Start the desktop app (Vite + Tauri):

```bash
npm run tauri -- dev
```

That runs `scripts/run-tauri.cjs`, which forwards to the local `@tauri-apps/cli`. Tauri then runs `beforeDevCommand` (`npm run dev`). Vite listens on **port 1420** with `strictPort: true`. If Cue's Vite server is already running on that port, `npm run dev` reuses it.

The frontend reads the current window label and Tauri APIs as soon as it loads (`src/main.tsx`). Use the Tauri window for a real session. `npm run dev` starts only the Vite server.

On first launch, Cue opens the onboarding window when `onboardingVersion` is below `1`. After that, the app stays in the tray.

In development, the Settings window also mounts **Dev Tools** (`src/DevToolkit.tsx`). That panel renders only when `import.meta.env.DEV` is true. It can emit mock recording events, open onboarding, and restore first-run Settings through the same `restore_defaults` command as **Restore defaults**.

### Useful scripts

| Command | What it does |
| --- | --- |
| `npm install` | Install frontend and Tauri CLI dependencies. |
| `npm run tauri -- dev` | Run the desktop app with hot reload. |
| `npm run dev` | Start Vite on port 1420, or reuse it if Cue is already serving there. Tauri calls this during `tauri dev`. |
| `npm run build` | Typecheck with `tsc`, then build the frontend into `dist/`. |
| `npm run preview` | Serve the production frontend with Vite. The UI expects the Tauri runtime. |
| `npm run tauri -- <args>` | Pass any Tauri CLI arguments through `scripts/run-tauri.cjs`. |
| `npm run tauri:build` | Build a release app and an NSIS installer (`build --bundles nsis`). |

`npm run tauri:build` also adds `--features custom-protocol` when you run a `build` through `scripts/run-tauri.cjs` without `--features`. The default Cargo feature already includes `custom-protocol`.

## Build

Produce the Windows installer:

```bash
npm run tauri:build
```

`beforeBuildCommand` runs `npm run build`. Bundling is active, the only configured target is `nsis`, and the installer is per-user (`installMode`: `currentUser`). Vosk DLLs from `vosk-bin/vosk-win64-0.3.45/` are bundled as resources.

Tauri writes build output under `src-tauri/target/`. Frontend output goes to `dist/`. Both are gitignored, along with `release/`. The NSIS installer is written into Tauri’s bundle output under `src-tauri/target/`.

## Project layout

```
cue/
  index.html              Frontend entry
  package.json            npm scripts and JS dependencies
  vite.config.ts          Vite server on port 1420 for Tauri
  scripts/run-tauri.cjs   Tauri CLI wrapper (Windows MSVC env, build features)
  src/                    React UI
    App.tsx               Recording overlay (pill)
    Settings.tsx          Settings window
    Onboarding.tsx        First-run flow
    DevToolkit.tsx        Dev-only Settings panel
    theme.ts, theme.css, palette.ts
    sfx/                  Overlay sounds (`uisfx`)
  src-tauri/              Rust / Tauri backend
    tauri.conf.json       Windows, bundle, and Vosk resource config
    Cargo.toml
    build.rs              Link and copy Windows Vosk DLLs
    vosk-bin/vosk-win64-0.3.45/
    src/main.rs           Process entry
    src/lib.rs            App setup, tray, shortcut, commands
    src/audio.rs          Capture, mix, and save
    src/encode.rs         WAV, FLAC, and MP3 encoding
    src/saved_file.rs     Copy and Recycle Bin actions for a saved take
    src/dsp.rs            Resampling and mix constants
    src/win_capture.rs    Windows per-app loopback
    src/settings.rs       Settings, paths, theme, autostart
    src/tray.rs           Tray icons
    src/vosk_recognizer.rs  Wake-on-voice listener and model download
    capabilities/         Tauri permission sets
    icons/                App and tray icons
  LICENSE                 MIT
```

`temp/cue-palette.html` is a standalone color-system page. It is outside the app build.

## Platform notes

- **Windows is the supported development and packaging target today.** Bundle targets, the `tauri:build` script, Vosk binaries, per-app capture, and several overlay window calls are written for Windows.
- Per-app capture uses WASAPI process loopback in `src-tauri/src/win_capture.rs`. On other targets, `list_playing_apps` returns an empty list, and starting an app channel returns `App capture is only available on Windows.`
- Computer-sound capture opens an input stream on the selected **output** device (`src-tauri/src/audio.rs`). That path is host-dependent loopback.
- Opening the recordings folder uses Explorer on Windows, `open` on macOS, and `xdg-open` on other Unix systems.
- Settings and onboarding still label autostart as **Start with Windows**.
- The capability file `src-tauri/capabilities/desktop.json` lists macOS, Windows, and Linux as permission metadata. Packaging and several capture features remain Windows-specific.
- On Windows, `scripts/run-tauri.cjs` clears `CC`, `CXX`, `HOST_CC`, and `HOST_CXX` so a user-level Clang setting does not bypass the MSVC environment.
- Besides the Windows toolchain setup, the frontend build reads `TAURI_DEV_HOST` in `vite.config.ts` (Vite host and HMR when Tauri sets it).

## Using Cue

1. Launch the app. It sits in the tray.
2. Press the shortcut or left-click the tray icon. The pill appears, then capture starts.
3. Press the shortcut again, or click the pill, to stop and save. Hover the pill and choose Cancel, or press **Esc**, to discard. After a save, **O**, **P**, **C**, and **Delete** work from the pill.
4. Right-click the tray icon to open the recordings folder, choose a setup, or open **Settings** to change sources, devices, shortcut, theme, format, folder, and voice commands.
5. Grant microphone access if Windows asks the first time you record.

Wake on Voice keeps the default microphone open and uses more battery. The model download needs network access to `https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip`.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Artem Tymchyshyn.
Vosk native files under `src-tauri/vosk-bin/` carry their own Apache 2.0 headers from Alpha Cephei.
