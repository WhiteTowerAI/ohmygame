//! OhMyGame Next's desktop shell (H8): starts the engine through `omg`, shows the engine's web UI in a window, and
//! keeps an icon in the menu bar. Everything else belongs to the engine; the shell holds only what the OS gives.
//!
//! `omg` is found from `OMG_BIN`, the package this app sits in, `~/.local/bin` (where install.sh links it; apps
//! started from Finder don't get the shell's PATH), or the PATH. With `OMG_DESKTOP_SMOKE=1` the shell prints the
//! first page it finishes loading and quits: `bun run check:desktop` uses it. `OMG_DESKTOP_DEV_URL` opens the web UI's
//! dev server instead of the engine's page (see `sign_in_address`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const MAIN: &str = "main";
static WINDOWS: AtomicUsize = AtomicUsize::new(0);

fn smoke() -> bool {
    std::env::var("OMG_DESKTOP_SMOKE").is_ok_and(|value| value == "1")
}

/// The `omg` to run.
fn omg() -> PathBuf {
    if let Some(path) = std::env::var_os("OMG_BIN").filter(|value| !value.is_empty()) {
        return PathBuf::from(path);
    }
    let folder = std::env::current_exe().ok().and_then(|exe| std::fs::canonicalize(exe).ok()).and_then(|exe| exe.parent().map(Path::to_path_buf));
    // Inside a package: <package>/OhMyGame Next.app/Contents/MacOS/<this>, or <package>/bin/<this>.
    let beside = folder.iter().flat_map(|folder| [folder.join("../../../bin/omg"), folder.join("omg")]);
    let linked = std::env::var_os("HOME").map(|home| Path::new(&home).join(".local/bin/omg"));
    beside.chain(linked).find(|path| path.is_file()).unwrap_or_else(|| PathBuf::from("omg"))
}

fn run_omg(args: &[&str]) -> Result<serde_json::Value, String> {
    let output = Command::new(omg())
        .args(args)
        .arg("--json")
        .output()
        .map_err(|cause| format!("Could not run {}: {cause}", omg().display()))?;
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|_| String::from_utf8_lossy(&output.stderr).trim().to_owned())?;
    if value["ok"].as_bool() == Some(true) {
        Ok(value["result"]["data"].clone())
    } else {
        Err(value["error"]["message"].as_str().unwrap_or("The engine refused.").to_owned())
    }
}

/// A one-time address that signs a window in to the engine; `omg` starts the engine first if it isn't running.
/// For working on the page, `OMG_DESKTOP_DEV_URL` (the web UI's `bun run dev`, which passes /v1 to the engine) takes
/// the engine's place, so the window reloads as the page's files change.
fn sign_in_address() -> Result<Url, String> {
    let data = run_omg(&["open", "--no-browser"])?;
    let mut url: Url = data["url"].as_str().and_then(|url| url.parse().ok()).ok_or_else(|| "The engine gave no address.".to_owned())?;
    if let Some(dev) = std::env::var("OMG_DESKTOP_DEV_URL").ok().filter(|value| !value.is_empty()) {
        let dev: Url = dev.parse().map_err(|_| format!("OMG_DESKTOP_DEV_URL isn't an address: {dev}"))?;
        url.set_scheme(dev.scheme()).ok();
        url.set_host(dev.host_str()).map_err(|cause| cause.to_string())?;
        url.set_port(dev.port()).ok();
    }
    Ok(url)
}

fn open_in_browser(url: &str) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = Command::new(opener).arg(url).spawn();
}

/// `name` in `folder`, or with " 2", " 3"… before its extension when that is taken.
fn free_path(folder: &Path, name: &str) -> PathBuf {
    let (stem, extension) = match name.rfind('.') {
        Some(at) if at > 0 => (&name[..at], &name[at..]),
        _ => (name, ""),
    };
    (1..)
        .map(|number| folder.join(if number == 1 { name.to_owned() } else { format!("{stem} {number}{extension}") }))
        .find(|path| !path.exists())
        .expect("a free name")
}

fn reveal(path: &Path) {
    if cfg!(target_os = "macos") {
        let _ = Command::new("open").arg("-R").arg(path).spawn();
    } else if let Some(folder) = path.parent() {
        let _ = Command::new("xdg-open").arg(folder).spawn();
    }
}

/// On this computer: the game's preview and other local pages the engine serves.
fn loopback(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// Shows the main window, making it (and starting the engine) when there is none.
fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let app = app.clone();
    // Starting the engine can take a moment: not on the main thread.
    std::thread::spawn(move || {
        let address = sign_in_address();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(cause) = make_main(&handle, address) {
                eprintln!("Could not open the window: {cause}");
            }
        });
    });
}

fn make_main(app: &AppHandle, address: Result<Url, String>) -> tauri::Result<()> {
    let (url, engine) = match address {
        Ok(url) => (WebviewUrl::External(url.clone()), Some(url)),
        Err(error) => {
            let mut page = Url::parse("tauri://localhost/index.html").expect("a URL");
            page.query_pairs_mut().append_pair("error", &error);
            (WebviewUrl::App(format!("index.html?{}", page.query().unwrap_or_default()).into()), None)
        }
    };
    let window = page_window(app, MAIN, url, engine.clone())
        .title("OhMyGame")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 480.0)
        .build()?;
    // Closing hides it: the menu bar icon and the engine stay.
    let hidden = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = hidden.hide();
        }
    });
    Ok(())
}

/// A window on the engine. Its own pages and files open in more windows like it, signed in; anything else
/// (a game's preview, a shared link) goes to the browser.
fn page_window<'a>(app: &'a AppHandle, label: &str, url: WebviewUrl, engine: Option<Url>) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let navigation_engine = engine.clone();
    let retry = app.clone();
    let opener = app.clone();
    let builder = WebviewWindowBuilder::new(app, label, url)
        .on_navigation(move |url| {
            // The page's appearance (Settings), so the title bar matches it: omg-appearance:system|light|dark.
            if url.scheme() == "omg-appearance" {
                if smoke() {
                    println!("appearance {}", url.path());
                }
                retry.set_theme(match url.path() {
                    "light" => Some(Theme::Light),
                    "dark" => Some(Theme::Dark),
                    _ => None,
                });
                return false;
            }
            if url.scheme() == "retry" {
                if let Some(window) = retry.get_webview_window(MAIN) {
                    let _ = window.destroy();
                }
                show(&retry);
                return false;
            }
            // Every frame's navigations come here, not only the window's: the game's preview is a frame on another of
            // this computer's ports, and a plugin's panel a srcdoc frame. What is on this computer stays; anything
            // else (a link to a website) opens in the browser.
            match &navigation_engine {
                Some(engine) if !same_origin(url, engine) && !matches!(url.scheme(), "about" | "blob" | "data") && !loopback(url) => {
                    open_in_browser(url.as_str());
                    false
                }
                _ => true,
            }
        })
        .on_download(|_, event| {
            // A download (Export ZIP, Export web build) goes to Downloads under a name not taken yet, and the
            // finished file shows in Finder, as a browser does; WebKit saves nowhere without being told where.
            static SAVED: std::sync::Mutex<Vec<(Url, PathBuf)>> = std::sync::Mutex::new(Vec::new());
            match event {
                tauri::webview::DownloadEvent::Requested { url, destination } => {
                    let name = destination.file_name().map(|name| name.to_string_lossy().into_owned()).filter(|name| !name.is_empty()).unwrap_or_else(|| "download".to_owned());
                    let Some(folder) = std::env::var_os("HOME").map(|home| Path::new(&home).join("Downloads")) else {
                        return false;
                    };
                    *destination = free_path(&folder, &name);
                    if let Ok(mut saved) = SAVED.lock() {
                        saved.push((url, destination.clone()));
                    }
                    true
                }
                tauri::webview::DownloadEvent::Finished { url, success, .. } => {
                    let path = SAVED.lock().ok().and_then(|mut saved| saved.iter().position(|(each, _)| *each == url).map(|at| saved.remove(at).1));
                    if let (true, Some(path)) = (success, path) {
                        reveal(&path);
                    }
                    true
                }
                _ => true,
            }
        })
        .on_new_window(move |url, features| match &engine {
            Some(engine) if same_origin(&url, engine) => {
                let label = format!("page-{}", WINDOWS.fetch_add(1, Ordering::Relaxed));
                match page_window(&opener, &label, WebviewUrl::External(url.clone()), Some(engine.clone()))
                    .window_features(features)
                    .title("OhMyGame")
                    .build()
                {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(_) => NewWindowResponse::Deny,
                }
            }
            _ => {
                open_in_browser(url.as_str());
                NewWindowResponse::Deny
            }
        })
        .on_page_load(|window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                // The page tells the shell its appearance once it knows the shell is there (appearance.ts).
                let _ = window.eval("document.documentElement.dataset.shell = 'desktop'; dispatchEvent(new Event('omg-shell'));");
            }
            if smoke() && matches!(payload.event(), PageLoadEvent::Finished) {
                println!("loaded {}", payload.url());
                let app = window.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(500));
                    app.exit(0);
                });
            }
        });
    title_bar(builder)
}

/// On macOS, as OhMyGame's window: no title bar of its own; the page's top row (42px) is it, with the window's controls
/// over its left end, centred on the row as the sidebar toggle is. Electron's `trafficLightPosition: { x: 13, y: 13 }`
/// puts the buttons' top at 13; tao's y makes the buttons' strip y taller than a button and leaves each 6px up from its
/// foot (AppKit's 16px button at y 6), so its 19 puts their middle at 21, where Electron's 13 does. The page knows
/// before it draws (desktop-macos), and marks where it drags the window (data-tauri-drag-region, which
/// capabilities/main.json lets the engine's page ask for).
#[cfg(target_os = "macos")]
fn title_bar(builder: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>) -> WebviewWindowBuilder<'_, tauri::Wry, AppHandle> {
    builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(13.0, 19.0))
        .initialization_script(
            "(function mark() { if (document.documentElement) document.documentElement.classList.add('desktop-macos'); else document.addEventListener('readystatechange', mark, { once: true }); })();",
        )
}

#[cfg(not(target_os = "macos"))]
fn title_bar(builder: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>) -> WebviewWindowBuilder<'_, tauri::Wry, AppHandle> {
    builder
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open OhMyGame", true, None::<&str>)?;
    let browser = MenuItem::with_id(app, "browser", "Open in Browser", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit OhMyGame", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &browser, &PredefinedMenuItem::separator(app)?, &quit])?;
    TrayIconBuilder::with_id("ohmygame")
        .icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .tooltip("OhMyGame")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show(app),
            // `omg open` opens the default browser, signed in.
            "browser" => {
                std::thread::spawn(|| {
                    if let Err(cause) = run_omg(&["open"]) {
                        eprintln!("{cause}");
                    }
                });
            }
            // The engine keeps running for agents and phones; it stops itself when idle.
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            tray(app.handle())?;
            show(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the desktop shell could not start");
    app.run(|_app, _event| {
        // Clicking the Dock icon brings the window back.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = _event {
            show(_app);
        }
    });
}
