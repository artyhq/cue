import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { applyTheme, type ThemeName } from "./theme";
import { isSfxEnabled, playSfx, setSfxEnabled } from "./sfx";
import cueIcon from "./cue-icon.png";
import DevToolkit from "./DevToolkit";

type AudioDevice = {
  id: string;
  name: string;
  isDefault: boolean;
};

type Channel = {
  id: string;
  kind: "mic" | "system" | "app" | string;
  enabled: boolean;
  name: string;
  exe: string;
};

type ComputerSound = "off" | "all" | "apps" | "mixed" | string;

type Preset = {
  id: string;
  name: string;
  channels: Channel[];
  inputDeviceId?: string | null;
  outputDeviceId?: string | null;
  computerSound?: ComputerSound;
};

type SettingsData = {
  theme: ThemeName;
  inputDeviceId: string;
  outputDeviceId: string;
  outputDir: string;
  defaultOutputDir: string;
  activePresetId: string;
  presets: Preset[];
  shortcut: string;
  indicator: string;
  launchAtLogin: boolean;
  wakeOnVoice: boolean;
  recordingFormat: string;
  onboarded: boolean;
  onboardingVersion: number;
};

type PlayingApp = {
  exe: string;
  name: string;
};

type TabId = "record" | "controls" | "general";

type DeletedSetup = {
  preset: Preset;
  index: number;
  activePresetId: string;
};

const TABS: { id: TabId; label: string }[] = [
  { id: "record", label: "Record" },
  { id: "controls", label: "Controls" },
  { id: "general", label: "General" },
];

const THEMES: { id: ThemeName; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

const SYSTEM_DEVICE = { id: "", name: "System default", isDefault: false };

const FORMATS: { id: string; label: string }[] = [
  { id: "wav", label: "WAV" },
  { id: "flac", label: "FLAC" },
  { id: "mp3", label: "MP3" },
];

const METER_BARS = 28;
const NAME_MAX = 24;
const UNDO_MS = 6000;

function prettyShortcut(value: string) {
  return value
    .split("+")
    .filter(Boolean)
    .map((part) => {
      const key = part.toLowerCase();
      if (key === "ctrl" || key === "control") return "Ctrl";
      if (key === "shift") return "Shift";
      if (key === "alt" || key === "option") return "Alt";
      if (key === "super" || key === "cmd" || key === "command" || key === "win") return "Win";
      if (key.length === 1) return key.toUpperCase();
      return part;
    });
}

function eventToShortcut(event: KeyboardEvent): string | null {
  if (event.repeat) return null;
  if (!(event.ctrlKey || event.altKey || event.metaKey)) return null;
  const mods: string[] = [];
  if (event.ctrlKey) mods.push("ctrl");
  if (event.metaKey) mods.push("super");
  if (event.altKey) mods.push("alt");
  if (event.shiftKey) mods.push("shift");

  const code = event.code;
  let key: string | null = null;
  if (code.startsWith("Key") && code.length === 4) key = code.slice(3).toLowerCase();
  else if (code.startsWith("Digit") && code.length === 6) key = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) key = code.toLowerCase();
  else {
    const extras: Record<string, string> = {
      Space: "space",
      Minus: "-",
      Equal: "=",
      BracketLeft: "[",
      BracketRight: "]",
      Semicolon: ";",
      Quote: "'",
      Comma: ",",
      Period: ".",
      Slash: "/",
      Backslash: "\\",
      Backquote: "`",
    };
    key = extras[code] ?? null;
  }
  if (!key) return null;
  return [...mods, key].join("+");
}

function deviceLabel(device: AudioDevice) {
  if (device.name === "Unavailable device") return "Unavailable device";
  return device.isDefault ? `${device.name} · Default` : device.name;
}

function withSelected(list: AudioDevice[], id: string) {
  if (!id || list.some((device) => device.id === id)) return list;
  return [...list, { id, name: "Unavailable device", isDefault: false }];
}

function deviceId(value: string | null | undefined) {
  return value ?? "";
}

function micOn(preset: Preset) {
  return preset.channels.some((channel) => channel.kind === "mic" && channel.enabled);
}

function appChannels(preset: Preset) {
  return preset.channels.filter((channel) => channel.kind === "app");
}

function appsEnabled(preset: Preset) {
  return appChannels(preset).some((channel) => channel.enabled);
}

function computerSoundOf(preset: Preset): ComputerSound {
  const mode = (preset.computerSound ?? "").trim().toLowerCase();
  if (mode === "off" || mode === "all" || mode === "apps" || mode === "mixed") return mode;
  const systemOn = preset.channels.some((channel) => channel.kind === "system" && channel.enabled);
  if (systemOn && appsEnabled(preset)) return "mixed";
  if (systemOn) return "all";
  if (appsEnabled(preset) || (appChannels(preset).length > 0 && mode === "apps")) return "apps";
  return "off";
}

function computerOn(preset: Preset) {
  return computerSoundOf(preset) !== "off";
}

function recordBlockReason(preset: Preset) {
  const mode = computerSoundOf(preset);
  if (mode === "apps" && !appsEnabled(preset)) {
    return "Add an app, or choose Everything.";
  }
  const computer =
    mode === "all" ||
    (mode === "apps" && appsEnabled(preset)) ||
    (mode === "mixed" &&
      (preset.channels.some((channel) => channel.kind === "system" && channel.enabled) ||
        appsEnabled(preset)));
  if (!micOn(preset) && !computer) return "Turn on at least one source to record.";
  return null;
}

function recordParts(preset: Preset) {
  const parts: string[] = [];
  if (micOn(preset)) parts.push("your voice");
  const mode = computerSoundOf(preset);
  const apps = appChannels(preset)
    .filter((channel) => channel.enabled)
    .map((channel) => channel.name || channel.exe);
  if (mode === "all") parts.push("all computer sound");
  else if (mode === "apps" && apps.length) parts.push(apps.join(", "));
  else if (mode === "mixed") {
    parts.push("all computer sound");
    if (apps.length) parts.push(apps.join(", "));
  }
  return parts;
}

function activePreset(settings: SettingsData): Preset {
  return (
    settings.presets.find((preset) => preset.id === settings.activePresetId) ??
    settings.presets[0]
  );
}

function copyPreset(preset: Preset): Preset {
  return {
    ...preset,
    channels: preset.channels.map((channel) => ({ ...channel })),
    inputDeviceId: deviceId(preset.inputDeviceId),
    outputDeviceId: deviceId(preset.outputDeviceId),
    computerSound: computerSoundOf(preset),
  };
}

function Meter({ level }: { level: number }) {
  const lit = Math.round(Math.min(1, Math.max(0, level) * 2.4) * METER_BARS);
  return (
    <div className="meter" aria-hidden="true">
      {Array.from({ length: METER_BARS }, (_, index) => (
        <i
          key={index}
          className={index < lit ? (index > 21 ? "lit hot" : "lit") : undefined}
        />
      ))}
    </div>
  );
}

function KeyCaps({ shortcut }: { shortcut: string }) {
  return (
    <span className="keys">
      {prettyShortcut(shortcut).map((part, index) => (
        <kbd key={`${part}-${index}`}>{part}</kbd>
      ))}
    </span>
  );
}

export default function Settings() {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [tab, setTab] = useState<TabId>("record");
  const [inputs, setInputs] = useState<AudioDevice[]>([SYSTEM_DEVICE]);
  const [outputs, setOutputs] = useState<AudioDevice[]>([SYSTEM_DEVICE]);
  const [micPeak, setMicPeak] = useState(0);
  const [computerPeak, setComputerPeak] = useState(0);
  const [apps, setApps] = useState<PlayingApp[]>([]);
  const [pickingApp, setPickingApp] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [soundOn, setSoundOn] = useState(true);
  const [listening, setListening] = useState(false);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [undo, setUndo] = useState<DeletedSetup | null>(null);
  const bodyRef = useRef<HTMLElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameDone = useRef(false);
  const undoTimer = useRef<number | null>(null);

  const persist = useCallback(async (next: SettingsData) => {
    applyTheme(next.theme);
    try {
      const saved = await invoke<SettingsData>("update_settings", { settings: next });
      setShortcutError(null);
      setSettings(saved);
      return saved;
    } catch (error) {
      setShortcutError(String(error));
      throw error;
    }
  }, []);

  const refreshMonitor = useCallback(async () => {
    await invoke("start_input_monitor");
  }, []);

  const loadApps = useCallback(async () => {
    try {
      setApps(await invoke<PlayingApp[]>("list_playing_apps"));
    } catch {
      setApps([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unlistens: UnlistenFn[] = [];

    const boot = async () => {
      const [loaded, inputList, outputList] = await Promise.all([
        invoke<SettingsData>("get_settings"),
        invoke<AudioDevice[]>("list_audio_devices", { kind: "input" }),
        invoke<AudioDevice[]>("list_audio_devices", { kind: "output" }),
      ]);
      if (cancelled) return;
      applyTheme(loaded.theme);
      setSoundOn(isSfxEnabled());
      setSettings(loaded);
      const preset = activePreset(loaded);
      setInputs(withSelected([SYSTEM_DEVICE, ...inputList], deviceId(preset.inputDeviceId)));
      setOutputs(withSelected([SYSTEM_DEVICE, ...outputList], deviceId(preset.outputDeviceId)));
      await invoke("start_input_monitor");
      await loadApps();
    };

    void boot();

    listen<{ mic: number; computer: number }>("cue://monitor-levels", (event) => {
      setMicPeak(event.payload.mic);
      setComputerPeak(event.payload.computer);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistens.push(fn);
    });

    listen<SettingsData>("cue://settings-changed", (event) => {
      setSettings(event.payload);
      applyTheme(event.payload.theme);
      void getCurrentWebviewWindow()
        .isVisible()
        .then((visible) => {
          if (visible) return refreshMonitor();
        })
        .catch(() => {});
    }).then((fn) => {
      if (cancelled) fn();
      else unlistens.push(fn);
    });

    listen<boolean>("cue://sfx-enabled", (event) => {
      setSfxEnabled(event.payload);
      setSoundOn(event.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistens.push(fn);
    });

    return () => {
      cancelled = true;
      unlistens.forEach((fn) => fn());
      void invoke("stop_input_monitor");
    };
  }, [loadApps, refreshMonitor]);

  useEffect(() => {
    if (!listening) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setListening(false);
        return;
      }
      if (["Control", "Shift", "Alt", "Meta"].includes(event.key)) return;
      const next = eventToShortcut(event);
      if (!next || !settings) return;
      setListening(false);
      void persist({ ...settings, shortcut: next }).catch(() => {});
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, persist, settings]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (renamingId) {
      renameDone.current = false;
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renamingId]);

  useEffect(() => {
    return () => {
      if (undoTimer.current) window.clearTimeout(undoTimer.current);
    };
  }, []);

  if (!settings) {
    return <div className="settings-shell" />;
  }

  const preset = activePreset(settings);
  const folder = settings.outputDir || settings.defaultOutputDir;
  const customFolder = settings.outputDir.length > 0;
  const mode = computerSoundOf(preset);
  const blockReason = recordBlockReason(preset);
  const parts = recordParts(preset);
  const ready = !blockReason && parts.length > 0;
  const selectedMic = deviceId(preset.inputDeviceId);
  const selectedOut = deviceId(preset.outputDeviceId);
  const micDevices = withSelected(inputs, selectedMic);
  const outDevices = withSelected(outputs, selectedOut);
  const windowsApps = /Win/i.test(navigator.userAgent);

  const patch = (partial: Partial<SettingsData>) => {
    void persist({ ...settings, ...partial }).then(() => refreshMonitor());
  };

  const updatePreset = (nextPreset: Preset) => {
    const presets = settings.presets.map((item) =>
      item.id === nextPreset.id ? copyPreset(nextPreset) : item,
    );
    patch({ presets });
  };

  const selectTab = (next: TabId) => {
    setTab(next);
    bodyRef.current?.scrollTo({ top: 0 });
  };

  const startRename = (id = preset.id) => {
    const target = settings.presets.find((item) => item.id === id) ?? preset;
    setMenuOpen(false);
    setRenamingId(target.id);
    setRenameValue(target.name);
  };

  const finishRename = (save: boolean) => {
    if (!renamingId || renameDone.current) return;
    renameDone.current = true;
    const target = settings.presets.find((item) => item.id === renamingId);
    const nextName = renameValue.trim().slice(0, NAME_MAX);
    setRenamingId(null);
    if (!save || !target || !nextName || nextName === target.name) return;
    updatePreset({ ...target, name: nextName });
  };

  const addPreset = () => {
    const n = settings.presets.length + 1;
    const created: Preset = {
      id: `preset-${Date.now()}`,
      name: `Setup ${n}`.slice(0, NAME_MAX),
      channels: [
        { id: "mic", kind: "mic", enabled: true, name: "My voice", exe: "" },
        { id: "system", kind: "system", enabled: false, name: "Computer sound", exe: "" },
      ],
      inputDeviceId: selectedMic,
      outputDeviceId: selectedOut,
      computerSound: "off",
    };
    patch({ presets: [...settings.presets, created], activePresetId: created.id });
    setRenamingId(created.id);
    setRenameValue(created.name);
  };

  const duplicatePreset = () => {
    const copy = copyPreset(preset);
    copy.id = `preset-${Date.now()}`;
    copy.name = `${preset.name} copy`;
    const index = settings.presets.findIndex((item) => item.id === preset.id);
    const presets = [...settings.presets];
    presets.splice(index + 1, 0, copy);
    patch({ presets, activePresetId: copy.id });
  };

  const scheduleUndoClear = () => {
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    undoTimer.current = window.setTimeout(() => setUndo(null), UNDO_MS);
  };

  const deletePreset = () => {
    if (settings.presets.length <= 1) return;
    const index = settings.presets.findIndex((item) => item.id === preset.id);
    const presets = settings.presets.filter((item) => item.id !== preset.id);
    const activePresetId = presets[Math.max(0, index - 1)]?.id ?? presets[0].id;
    setUndo({
      preset: copyPreset(preset),
      index,
      activePresetId: preset.id,
    });
    scheduleUndoClear();
    patch({ presets, activePresetId });
  };

  const undoDelete = () => {
    if (!undo) return;
    const presets = [...settings.presets];
    presets.splice(Math.min(undo.index, presets.length), 0, undo.preset);
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    setUndo(null);
    patch({ presets, activePresetId: undo.activePresetId });
  };

  const setMicEnabled = (enabled: boolean) => {
    updatePreset({
      ...preset,
      channels: preset.channels.map((channel) =>
        channel.kind === "mic" ? { ...channel, enabled } : channel,
      ),
    });
  };

  const setComputerEnabled = (enabled: boolean) => {
    if (!enabled) {
      updatePreset({ ...preset, computerSound: "off" });
      return;
    }
    const restoreApps = appChannels(preset).some((channel) => channel.enabled);
    updatePreset({ ...preset, computerSound: restoreApps ? "apps" : "all" });
  };

  const setComputerMode = (next: "all" | "apps") => {
    updatePreset({ ...preset, computerSound: next });
    if (next === "apps") void loadApps();
  };

  const removeApp = (id: string) => {
    updatePreset({
      ...preset,
      channels: preset.channels.filter((channel) => channel.id !== id),
    });
  };

  const addApp = (app: PlayingApp) => {
    const id = `app:${app.exe.toLowerCase()}`;
    if (preset.channels.some((channel) => channel.id === id)) {
      setPickingApp(false);
      return;
    }
    updatePreset({
      ...preset,
      computerSound: "apps",
      channels: [
        ...preset.channels,
        { id, kind: "app", enabled: true, name: app.name, exe: app.exe },
      ],
    });
    setPickingApp(false);
  };

  const onPickFolder = async () => {
    const picked = await invoke<string | null>("pick_output_dir");
    if (picked) patch({ outputDir: picked });
  };

  const closeSettings = async () => {
    await invoke("stop_input_monitor");
    await getCurrentWebviewWindow().hide();
  };

  const restoreDefaults = async () => {
    const ok = window.confirm(
      "Restore defaults? This resets setups, devices, shortcut, folder, and other Settings. Recording sounds turn back on.",
    );
    if (!ok) return;
    try {
      const saved = await invoke<SettingsData>("restore_defaults");
      setSfxEnabled(true);
      setSoundOn(true);
      setShortcutError(null);
      setListening(false);
      setUndo(null);
      setSettings(saved);
      applyTheme(saved.theme);
      await refreshMonitor();
    } catch (error) {
      setShortcutError(String(error));
    }
  };

  const previewSounds = () => {
    if (!soundOn) return;
    void (async () => {
      await playSfx("recordStart");
      await playSfx("recordStop");
    })();
  };

  const listedApps = appChannels(preset);
  const addableApps = apps.filter(
    (app) => !listedApps.some((channel) => channel.exe.toLowerCase() === app.exe.toLowerCase()),
  );

  return (
    <div className="settings-shell">
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <img src={cueIcon} alt="" width={18} height={18} draggable={false} />
          <span>Cue</span>
        </div>
        <nav
          className="tabs"
          role="tablist"
          aria-label="Settings sections"
          onKeyDown={(event) => {
            const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!delta) return;
            event.preventDefault();
            const index = TABS.findIndex((item) => item.id === tab);
            const next = TABS[(index + delta + TABS.length) % TABS.length];
            selectTab(next.id);
            document.getElementById(`tab-${next.id}`)?.focus();
          }}
        >
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`tab-${item.id}`}
              aria-controls={item.id}
              aria-selected={tab === item.id}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => selectTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <button type="button" className="close" aria-label="Close" onClick={() => void closeSettings()}>
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      </header>

      <main className="settings-body" ref={bodyRef}>
        {tab === "record" && (
          <div role="tabpanel" id="record" aria-labelledby="tab-record">
            <div className="presetbar">
              <div className="presets" aria-label="Setups">
                {settings.presets.map((item) =>
                  renamingId === item.id ? (
                    <input
                      key={item.id}
                      ref={renameRef}
                      className="rename"
                      value={renameValue}
                      maxLength={NAME_MAX}
                      aria-label="Setup name"
                      onChange={(event) => setRenameValue(event.target.value)}
                      onBlur={() => finishRename(true)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") finishRename(true);
                        if (event.key === "Escape") finishRename(false);
                      }}
                    />
                  ) : (
                    <button
                      key={item.id}
                      type="button"
                      className="chip"
                      aria-pressed={item.id === preset.id}
                      onClick={() => patch({ activePresetId: item.id })}
                      onDoubleClick={() => {
                        if (item.id !== preset.id) patch({ activePresetId: item.id });
                        startRename(item.id);
                      }}
                    >
                      {item.name}
                    </button>
                  ),
                )}
                <button type="button" className="chip" onClick={addPreset}>
                  + New
                </button>
              </div>
              <div className="menuwrap">
                <button
                  type="button"
                  className="more"
                  aria-label="Setup options"
                  aria-expanded={menuOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    setMenuOpen((open) => !open);
                  }}
                >
                  ⋯
                </button>
                {menuOpen && (
                  <div className="menu" onClick={(event) => event.stopPropagation()}>
                    <button type="button" onClick={() => startRename()}>
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        duplicatePreset();
                      }}
                    >
                      Duplicate
                    </button>
                    <button
                      type="button"
                      disabled={settings.presets.length <= 1}
                      onClick={() => {
                        setMenuOpen(false);
                        deletePreset();
                      }}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="source">
              <label className="row">
                <input
                  type="checkbox"
                  className="switch"
                  checked={micOn(preset)}
                  onChange={(event) => setMicEnabled(event.target.checked)}
                />
                <span className="text">
                  <strong>My voice</strong>
                  <small>Your microphone</small>
                </span>
              </label>
              {micOn(preset) && (
                <div className="source-body">
                  <select
                    aria-label="Microphone"
                    value={selectedMic}
                    onChange={(event) =>
                      updatePreset({ ...preset, inputDeviceId: event.target.value })
                    }
                  >
                    {micDevices.map((device) => (
                      <option key={device.id || "system"} value={device.id}>
                        {device.id === "" ? "System default microphone" : deviceLabel(device)}
                      </option>
                    ))}
                  </select>
                  {selectedMic && !inputs.some((device) => device.id === selectedMic) && (
                    <p className="hint">This microphone is unavailable. The saved choice is kept.</p>
                  )}
                  <Meter level={micPeak} />
                </div>
              )}
            </div>

            <div className="source">
              <label className="row">
                <input
                  type="checkbox"
                  className="switch"
                  checked={computerOn(preset)}
                  onChange={(event) => setComputerEnabled(event.target.checked)}
                />
                <span className="text">
                  <strong>Computer sound</strong>
                  <small>Calls, videos, music</small>
                </span>
              </label>
              {computerOn(preset) && (
                <div className="source-body">
                  <div className="seg" role="group" aria-label="Which sound">
                    <button
                      type="button"
                      aria-pressed={mode === "all"}
                      onClick={() => setComputerMode("all")}
                    >
                      Everything
                    </button>
                    <button
                      type="button"
                      aria-pressed={mode === "apps"}
                      onClick={() => setComputerMode("apps")}
                    >
                      Only some apps
                    </button>
                  </div>
                  {mode === "mixed" && (
                    <p className="hint">
                      This setup records all computer sound and the listed apps. Choose Everything
                      or Only some apps.
                    </p>
                  )}
                  <select
                    aria-label="Capture sound from"
                    value={selectedOut}
                    onChange={(event) =>
                      updatePreset({ ...preset, outputDeviceId: event.target.value })
                    }
                  >
                    {outDevices.map((device) => (
                      <option key={device.id || "system"} value={device.id}>
                        {device.id === "" ? "From system default output" : deviceLabel(device)}
                      </option>
                    ))}
                  </select>
                  {selectedOut && !outputs.some((device) => device.id === selectedOut) && (
                    <p className="hint">This output device is unavailable. The saved choice is kept.</p>
                  )}
                  {(mode === "apps" || mode === "mixed") && (
                    <div className="apps">
                      {listedApps.map((channel) => {
                        const playing = apps.some(
                          (app) => app.exe.toLowerCase() === channel.exe.toLowerCase(),
                        );
                        return (
                          <div key={channel.id} className="app">
                            <span>
                              {channel.name || channel.exe}
                              {!playing && <em>Unavailable</em>}
                            </span>
                            <button
                              type="button"
                              aria-label={`Remove ${channel.name || channel.exe}`}
                              onClick={() => removeApp(channel.id)}
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                      {pickingApp ? (
                        <div className="app-picker">
                          <div className="picker-head">
                            <span>Apps playing sound</span>
                            <button type="button" className="text-btn" onClick={() => void loadApps()}>
                              Refresh
                            </button>
                          </div>
                          {!windowsApps && (
                            <p className="hint">App capture is only available on Windows.</p>
                          )}
                          {windowsApps && addableApps.length === 0 ? (
                            <p className="hint">
                              Play something in a browser, a call, or a music app, then tap Refresh.
                            </p>
                          ) : (
                            addableApps.map((app) => (
                              <button
                                key={app.exe}
                                type="button"
                                className="app-row"
                                onClick={() => addApp(app)}
                              >
                                <strong>{app.name}</strong>
                                <span>Add</span>
                              </button>
                            ))
                          )}
                          <button
                            type="button"
                            className="text-btn"
                            onClick={() => setPickingApp(false)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="add-app"
                          onClick={() => {
                            setPickingApp(true);
                            void loadApps();
                          }}
                        >
                          + Add an app
                        </button>
                      )}
                    </div>
                  )}
                  <Meter level={computerPeak} />
                </div>
              )}
            </div>

            {blockReason && (
              <p className="alert" role="alert">
                {blockReason}
              </p>
            )}
          </div>
        )}

        {tab === "controls" && (
          <div role="tabpanel" id="controls" aria-labelledby="tab-controls">
            <section>
              <h2>Start and stop</h2>
              <div className="group">
                <div className="row">
                  <span className="text">
                    <strong>Keyboard shortcut</strong>
                    <KeyCaps shortcut={settings.shortcut} />
                    <small>
                      {listening
                        ? "Press the new keys. Include Ctrl, Alt, or Win."
                        : "Works from any app."}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setShortcutError(null);
                      setListening((on) => !on);
                    }}
                  >
                    {listening ? "Cancel" : "Change"}
                  </button>
                </div>
                {shortcutError && <p className="hint danger-text shortcut-error">{shortcutError}</p>}
                <label className="row">
                  <span className="text">
                    <strong>Voice commands</strong>
                    <small>Start and stop hands-free</small>
                  </span>
                  <input
                    type="checkbox"
                    className="switch"
                    checked={settings.wakeOnVoice}
                    onChange={() => patch({ wakeOnVoice: !settings.wakeOnVoice })}
                  />
                </label>
                {settings.wakeOnVoice && (
                  <div className="extra">
                    <div className="say">
                      <span>“Cue, start recording”</span>
                      <span className="hint">starts</span>
                    </div>
                    <div className="say">
                      <span>“Cue, stop recording”</span>
                      <span className="hint">stops</span>
                    </div>
                    <p className="hint">
                      The first use downloads a voice model of about 50 MB. Listening uses the
                      default microphone, which uses more battery.
                    </p>
                  </div>
                )}
              </div>
            </section>
            <section>
              <h2>While recording, show</h2>
              <div className="choices">
                <button
                  type="button"
                  className="choice"
                  aria-pressed={settings.indicator === "pill"}
                  onClick={() => patch({ indicator: "pill" })}
                >
                  <div className="art">
                    <span className="pill-art">
                      <span className="dot" />
                      00:12
                    </span>
                  </div>
                  <strong>Floating pill</strong>
                  <small>A small timer on screen</small>
                </button>
                <button
                  type="button"
                  className="choice"
                  aria-pressed={settings.indicator === "tray"}
                  onClick={() => patch({ indicator: "tray" })}
                >
                  <div className="art">
                    <div className="taskbar">
                      <span className="dot" />
                    </div>
                  </div>
                  <strong>Tray icon only</strong>
                  <small>A red dot in the tray</small>
                </button>
              </div>
            </section>
            <section>
              <div className="group">
                <div className="row">
                  <label className="text" htmlFor="snd">
                    <strong>Recording sounds</strong>
                    <small>Hear when recording starts and saves</small>
                  </label>
                  <button
                    type="button"
                    className="btn"
                    disabled={!soundOn}
                    onClick={previewSounds}
                  >
                    Preview
                  </button>
                  <input
                    id="snd"
                    type="checkbox"
                    className="switch"
                    checked={soundOn}
                    onChange={() => {
                      const next = !soundOn;
                      setSoundOn(next);
                      setSfxEnabled(next);
                      void emit("cue://sfx-enabled", next);
                    }}
                  />
                </div>
              </div>
            </section>
          </div>
        )}

        {tab === "general" && (
          <div role="tabpanel" id="general" aria-labelledby="tab-general">
            <section>
              <h2>Saved recordings</h2>
              <div className="group">
                <div className="field">
                  <span>Folder</span>
                  <p className="path">{folder}</p>
                  <div className="actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void invoke("open_output_dir")}
                    >
                      Open folder
                    </button>
                    <button type="button" className="btn" onClick={() => void onPickFolder()}>
                      Change folder
                    </button>
                    {customFolder && (
                      <button type="button" className="btn" onClick={() => patch({ outputDir: "" })}>
                        Use default
                      </button>
                    )}
                  </div>
                </div>
                <div className="field">
                  <span>Format</span>
                  <div className="seg" role="radiogroup" aria-label="Recording format">
                    {FORMATS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={settings.recordingFormat === item.id}
                        aria-pressed={settings.recordingFormat === item.id}
                        onClick={() => patch({ recordingFormat: item.id })}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <p className="hint">
                    {settings.recordingFormat === "flac"
                      ? "Lossless, smaller than WAV"
                      : settings.recordingFormat === "mp3"
                        ? "Compressed, easier to share"
                        : "Uncompressed 48 kHz stereo. The default"}
                  </p>
                </div>
              </div>
            </section>
            <section>
              <h2>App</h2>
              <div className="group">
                <label className="row">
                  <span className="text">
                    <strong>Start with Windows</strong>
                    <small>Cue waits in the tray after you sign in</small>
                  </span>
                  <input
                    type="checkbox"
                    className="switch"
                    checked={settings.launchAtLogin}
                    onChange={() => patch({ launchAtLogin: !settings.launchAtLogin })}
                  />
                </label>
                <div className="field">
                  <span>Appearance</span>
                  <div className="seg" role="radiogroup" aria-label="Appearance">
                    {THEMES.map((theme) => (
                      <button
                        key={theme.id}
                        type="button"
                        role="radio"
                        aria-checked={settings.theme === theme.id}
                        aria-pressed={settings.theme === theme.id}
                        onClick={() => patch({ theme: theme.id })}
                      >
                        {theme.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
            <section>
              <button type="button" className="btn restore" onClick={() => void restoreDefaults()}>
                Restore defaults
              </button>
              <p className="hint">
                Resets setups, devices, shortcut, folder, and other Settings to first-run values.
              </p>
            </section>
          </div>
        )}
        <DevToolkit />
      </main>

      <footer className={ready ? "settings-foot" : "settings-foot off"}>
        <span className="dot" />
        <p>
          <strong>{ready ? `${preset.name} is ready` : `${preset.name} can’t record yet`}</strong>
          <span className="hint">
            {ready
              ? `Records ${parts.join(" and ")}`
              : blockReason ?? "Check the sources on the Record tab"}
          </span>
        </p>
        <KeyCaps shortcut={settings.shortcut} />
      </footer>

      {undo && (
        <div className="toast" role="status">
          <span>Deleted {undo.preset.name}</span>
          <button type="button" onClick={undoDelete}>
            Undo
          </button>
        </div>
      )}
    </div>
  );
}
