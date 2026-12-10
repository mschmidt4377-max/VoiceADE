//! Single entry point: shows the overlay docked bottom-right and runs the Node orchestrator, which in
//! turn starts the speech worker and attaches to (or launches) T3 Code. The orchestrator is killed with
//! its whole process tree when the app exits; it also exits by itself if its stdin closes.

use std::fs::{self, File};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::{Manager, PhysicalPosition, RunEvent};

const MARGIN: i32 = 16;

struct Orchestrator {
    port: u16,
    child: Mutex<Option<Child>>,
}

#[tauri::command]
fn orchestrator_url(state: tauri::State<Orchestrator>) -> String {
    format!("ws://127.0.0.1:{}", state.port)
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .expect("no free loopback port")
}

/// The repo root holds `src-orchestrator/` and `speech-worker/`. Order: T3VS_ROOT, then the folders above
/// the running exe (so a packaged copy inside the repo finds it), then the path this build was made from.
fn repo_root() -> PathBuf {
    let has_orchestrator = |dir: &Path| dir.join("src-orchestrator").join("index.ts").is_file();
    if let Some(root) = std::env::var_os("T3VS_ROOT") {
        return PathBuf::from(root);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(found) = exe.ancestors().skip(1).find(|dir| has_orchestrator(dir)) {
            return found.to_path_buf();
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

/// A release build has no console, so the orchestrator's output goes to `logs/orchestrator.log` in the repo.
/// The last run's log is kept as `orchestrator.previous.log`.
fn open_log(root: &Path) -> Option<(File, File)> {
    let dir = root.join("logs");
    fs::create_dir_all(&dir).ok()?;
    let current = dir.join("orchestrator.log");
    let _ = fs::rename(&current, dir.join("orchestrator.previous.log"));
    let out = File::create(current).ok()?;
    let err = out.try_clone().ok()?;
    Some((out, err))
}

fn spawn_orchestrator(port: u16) -> std::io::Result<Child> {
    let root = repo_root();
    let node = std::env::var("T3VS_NODE").unwrap_or_else(|_| "node".into());
    let (out, err) = match open_log(&root) {
        Some((out, err)) => (Stdio::from(out), Stdio::from(err)),
        None => (Stdio::null(), Stdio::null()),
    };
    let mut command = Command::new(node);
    command
        .arg(root.join("src-orchestrator").join("index.ts"))
        .args(["--port", &port.to_string(), "--exit-with-stdin"])
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(out)
        .stderr(err);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn()
}

/// True when another copy of the app already runs. A second copy would start a second speech worker
/// and fight over the hotkey. The mutex lives until this process exits.
#[cfg(windows)]
fn another_instance_running() -> bool {
    use windows::core::w;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    unsafe {
        match CreateMutexW(None, false, w!("Local\\dev.t3voice.sidecar.single-instance")) {
            Ok(_handle) => GetLastError() == ERROR_ALREADY_EXISTS,
            Err(_) => false,
        }
    }
}

/// Closing stdin asks the orchestrator to shut down cleanly (revoke its T3 token, stop the speech worker).
/// Force-kill the tree only if it is still running after the grace period.
fn stop_orchestrator(child: &mut Child) {
    drop(child.stdin.take());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
    while std::time::Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    kill_tree(child);
}

fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// WebView2 would show its own Block/Allow prompt for the mic, which does not fit the small overlay window.
/// Grant microphone access to this window's own page; every other permission keeps the default.
#[cfg(windows)]
fn allow_microphone(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW};
    use webview2_com::PermissionRequestedEventHandler;
    window.with_webview(|webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
            }
            Ok(())
        }));
        let mut token = 0;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    })
}

fn dock_bottom_right(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else { return Ok(()) };
    let area = monitor.work_area();
    let size = window.outer_size()?;
    let x = area.position.x + area.size.width as i32 - size.width as i32 - MARGIN;
    let y = area.position.y + area.size.height as i32 - size.height as i32 - MARGIN;
    window.set_position(PhysicalPosition::new(x, y))
}

pub fn run() {
    #[cfg(windows)]
    if another_instance_running() {
        return;
    }
    let port = free_port();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![orchestrator_url])
        .setup(move |app| {
            let child = spawn_orchestrator(port).map_err(|e| format!("failed to start the orchestrator (is Node 23.6+ on PATH?): {e}"))?;
            app.manage(Orchestrator { port, child: Mutex::new(Some(child)) });
            let window = app.get_webview_window("main").expect("main window");
            #[cfg(windows)]
            allow_microphone(&window)?;
            dock_bottom_right(&window)?;
            window.show()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building t3-voice-sidecar");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = handle.try_state::<Orchestrator>() {
                if let Some(mut child) = state.child.lock().unwrap().take() {
                    stop_orchestrator(&mut child);
                }
            }
        }
    });
}
