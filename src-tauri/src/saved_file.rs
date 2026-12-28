use std::path::{Path, PathBuf};

/// DROPFILES is packed: pFiles, POINT, fNC, fWide.
const DROPFILES_SIZE: usize = 20;
#[cfg(windows)]
const CF_HDROP: u32 = 15;

fn existing_file(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Nothing to use.".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_file() {
        return Err("That recording is gone.".into());
    }
    Ok(path)
}

fn clipboard_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy();
    text.strip_prefix(r"\\?\")
        .unwrap_or(&text)
        .to_string()
}

/// Build a CF_HDROP payload so Explorer and other apps paste the WAV as a file.
pub(crate) fn clipboard_hdrop_bytes(path: &str) -> Vec<u8> {
    let wide: Vec<u16> = path.encode_utf16().chain([0, 0]).collect();
    let mut out = vec![0u8; DROPFILES_SIZE + wide.len() * 2];
    out[0..4].copy_from_slice(&(DROPFILES_SIZE as u32).to_le_bytes());
    out[16..20].copy_from_slice(&1i32.to_le_bytes());
    for (i, unit) in wide.iter().enumerate() {
        let start = DROPFILES_SIZE + i * 2;
        out[start..start + 2].copy_from_slice(&unit.to_le_bytes());
    }
    out
}

fn copy_file_to_clipboard(path: &Path) -> Result<(), String> {
    let display = clipboard_path(path);
    #[cfg(windows)]
    {
        windows_copy_hdrop(&display)
    }
    #[cfg(not(windows))]
    {
        fallback_copy_path(&display)
    }
}

#[cfg(windows)]
fn windows_copy_hdrop(path: &str) -> Result<(), String> {
    use std::thread;
    use std::time::Duration;
    use windows::Win32::Foundation::{GlobalFree, HANDLE};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    let payload = clipboard_hdrop_bytes(path);
    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, payload.len())
            .map_err(|e| format!("Couldn't copy the recording. ({e})"))?;
        let ptr = GlobalLock(hmem);
        if ptr.is_null() {
            let _ = GlobalFree(Some(hmem));
            return Err("Couldn't copy the recording.".into());
        }
        std::ptr::copy_nonoverlapping(payload.as_ptr(), ptr as *mut u8, payload.len());
        let _ = GlobalUnlock(hmem);

        let mut opened = false;
        for _ in 0..8 {
            if OpenClipboard(None).is_ok() {
                opened = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        if !opened {
            let _ = GlobalFree(Some(hmem));
            return Err("Couldn't copy the recording.".into());
        }

        let result = (|| {
            EmptyClipboard().map_err(|e| format!("Couldn't copy the recording. ({e})"))?;
            SetClipboardData(CF_HDROP, Some(HANDLE(hmem.0)))
                .map_err(|e| format!("Couldn't copy the recording. ({e})"))?;
            Ok(())
        })();
        let _ = CloseClipboard();
        if result.is_err() {
            let _ = GlobalFree(Some(hmem));
        }
        result
    }
}

#[cfg(not(windows))]
fn fallback_copy_path(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "set the clipboard to POSIX file {}",
            serde_json::to_string(path).unwrap_or_else(|_| format!("\"{path}\""))
        );
        let status = std::process::Command::new("osascript")
            .args(["-e", &script])
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
        }
        return Err("Couldn't copy the recording.".into());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let uri = format!("file://{path}");
        let payload = format!("copy\n{uri}\n");
        if pipe_clipboard(&["xclip", "-selection", "clipboard", "-t", "x-special/gnome-copied-files"], payload.as_bytes())
            || pipe_clipboard(&["wl-copy", "--type", "x-special/gnome-copied-files"], payload.as_bytes())
            || pipe_clipboard(&["xclip", "-selection", "clipboard"], path.as_bytes())
        {
            return Ok(());
        }
        Err("Couldn't copy the recording.".into())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn pipe_clipboard(command: &[&str], bytes: &[u8]) -> bool {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let Some((bin, args)) = command.split_first() else {
        return false;
    };
    let Ok(mut child) = Command::new(bin)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        if stdin.write_all(bytes).is_err() {
            return false;
        }
    }
    child.wait().map(|status| status.success()).unwrap_or(false)
}

fn recycle_file(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        windows_recycle(path)
    }
    #[cfg(target_os = "macos")]
    {
        macos_recycle(path)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        linux_recycle(path)
    }
}

#[cfg(windows)]
fn windows_recycle(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
        SHFILEOPSTRUCTW,
    };

    let display = clipboard_path(path);
    let mut from: Vec<u16> = std::ffi::OsStr::new(&display).encode_wide().collect();
    from.push(0);
    from.push(0);

    let mut op = SHFILEOPSTRUCTW {
        hwnd: HWND::default(),
        wFunc: FO_DELETE,
        pFrom: PCWSTR(from.as_ptr()),
        pTo: PCWSTR::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI).0 as u16,
        fAnyOperationsAborted: false.into(),
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: PCWSTR::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.fAnyOperationsAborted.as_bool() {
        return Err("Couldn't move the recording to the Recycle Bin.".into());
    }
    if path.exists() {
        return Err("Couldn't move the recording to the Recycle Bin.".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_recycle(path: &Path) -> Result<(), String> {
    let display = clipboard_path(path);
    let script = format!(
        "tell application \"Finder\" to delete POSIX file {}",
        serde_json::to_string(&display).unwrap_or_else(|_| format!("\"{display}\""))
    );
    let status = std::process::Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() && !path.exists() {
        Ok(())
    } else {
        Err("Couldn't move the recording to the Trash.".into())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_recycle(path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("gio")
        .args(["trash", &path.to_string_lossy()])
        .status();
    if matches!(status, Ok(s) if s.success()) && !path.exists() {
        return Ok(());
    }
    Err("Couldn't move the recording to the trash.".into())
}

#[tauri::command]
pub async fn copy_saved(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = existing_file(&path)?;
        copy_file_to_clipboard(&file)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn recycle_saved(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = existing_file(&path)?;
        recycle_file(&file)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hdrop_payload_is_wide_and_double_null_terminated() {
        let bytes = clipboard_hdrop_bytes(r"C:\Users\me\Documents\Cue\take.wav");
        assert_eq!(
            u32::from_le_bytes(bytes[0..4].try_into().unwrap()),
            DROPFILES_SIZE as u32
        );
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        let wide: Vec<u16> = bytes[DROPFILES_SIZE..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        assert!(wide.ends_with(&[0, 0]));
        let decoded = String::from_utf16(&wide[..wide.len() - 2]).unwrap();
        assert_eq!(decoded, r"C:\Users\me\Documents\Cue\take.wav");
    }

    #[test]
    fn existing_file_rejects_empty_and_missing_paths() {
        assert!(existing_file("").is_err());
        assert!(existing_file("   ").is_err());
        assert!(existing_file("/definitely/missing/cue-take.wav").is_err());
    }
}
