//! OhMyGame's installer for Windows, and its uninstaller (uninstall.exe, the same program without the package).
//!
//!   OhMyGame-<version>-win-x64-setup.exe [--silent] [--scope user|machine] [--dir <folder>] [--desktop 0|1] [--path 0|1]
//!   uninstall.exe [--silent] [--remove-data]
//!
//! With a window: ui/index.html in WebView2 (as the desktop app is drawn), which chooses; install.rs does it.
//! --silent does it without one, with the choices given or those of the install it upgrades (winget, updates).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod install;
mod payload;

use install::{Failure, Installed, Options, Scope};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Icon, Theme, WindowBuilder};
use windows::core::HSTRING;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONQUESTION, MB_OK, MB_YESNO};
use wry::{WebContext, WebViewBuilder};

const PAGE: &str = include_str!("../ui/index.html");
const FONT_500: &[u8] = include_bytes!("../../web/src/fonts/inter-500.woff2");
const FONT_600: &[u8] = include_bytes!("../../web/src/fonts/inter-600.woff2");

#[derive(Default)]
struct Args {
    uninstall: bool,
    silent: bool,
    remove_data: bool,
    /// Started by another installer (as an administrator, to install or uninstall for everyone): it has the turn.
    child: bool,
    /// Install straight away, with these choices.
    go: bool,
    scope: Option<Scope>,
    dir: Option<PathBuf>,
    desktop: Option<bool>,
    path: Option<bool>,
    /// Wait for this process to end first: the engine that started an in-app update (`omg update`).
    after: Option<u32>,
    /// Open the desktop app again afterwards if it was open, as an in-app update asks.
    restart_app: bool,
    no_elevation: bool,
}

fn parse(arguments: &[String]) -> Args {
    let mut args = Args::default();
    let mut rest = arguments.iter();
    let flag = |value: Option<&String>| value.map(|value| value != "0");
    while let Some(argument) = rest.next() {
        match argument.trim_start_matches('-').trim_start_matches('/').to_lowercase().as_str() {
            "uninstall" => args.uninstall = true,
            "silent" | "s" | "verysilent" => args.silent = true,
            "remove-data" => args.remove_data = true,
            "child" => args.child = true,
            "go" => args.go = true,
            "scope" => args.scope = rest.next().map(|scope| if scope == "machine" { Scope::Machine } else { Scope::User }),
            "allusers" => args.scope = Some(Scope::Machine),
            "currentuser" => args.scope = Some(Scope::User),
            // `D:\Games\OhMyGame\` is the same folder; a drive's root keeps its `\`.
            "dir" => args.dir = rest.next().map(|dir| PathBuf::from(if dir.ends_with(":\\") { dir.as_str() } else { dir.trim_end_matches('\\') })),
            "desktop" => args.desktop = flag(rest.next()),
            "path" => args.path = flag(rest.next()),
            "after" => args.after = rest.next().and_then(|pid| pid.parse().ok()),
            "restart-app" => args.restart_app = true,
            "no-elevation" => args.no_elevation = true,
            _ => {}
        }
    }
    args
}

/// The command line that installs `options` straight away, for this program started again as an administrator.
fn again(options: &Options, silent: bool) -> String {
    let dir = options.dir.to_string_lossy();
    let mut arguments = vec!["--child", "--go", "--scope", if options.scope == Scope::Machine { "machine" } else { "user" }, "--dir", &dir];
    arguments.extend(["--desktop", if options.desktop { "1" } else { "0" }, "--path", if options.path { "1" } else { "0" }]);
    if silent {
        arguments.push("--silent");
    }
    install::command_line(&arguments)
}

/// Windows Installer's exit codes, which winget reads: another install is running; the user cancelled.
const ALREADY_RUNNING: i32 = 1618;
const CANCELLED: i32 = 1602;
const CANCELLED_U32: u32 = CANCELLED as u32;

/// What the page is told when it opens.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    mode: &'static str,
    lang: &'static str,
    version: String,
    /// The package's size once installed, in MB.
    size: u64,
    installed: Option<Installed>,
    installs: Vec<Installed>,
    dirs: Dirs,
    elevated: bool,
    /// Install these straight away.
    go: Option<StartOptions>,
    data: String,
    /// Whether OhMyGame runs from the installed folder: updating closes it.
    running: bool,
    /// The version of the Electron OhMyGame still installed, if there is one.
    electron: Option<String>,
}

#[derive(Serialize)]
struct Dirs {
    user: PathBuf,
    machine: PathBuf,
}

#[derive(Serialize)]
struct StartOptions {
    dir: PathBuf,
    scope: Scope,
    desktop: bool,
    path: bool,
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase")]
enum Ask {
    Ready,
    Drag,
    Minimize,
    Close,
    Browse { dir: PathBuf },
    Install(Options),
    Uninstall { #[serde(rename = "removeData")] remove_data: bool },
    Launch { dir: PathBuf },
    Space { dir: PathBuf },
}

enum Do {
    Ask(Ask),
    Eval(String),
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let args = parse(&arguments);
    let exe = std::env::current_exe().expect("this program's path");
    let payload = match payload::read(&exe) {
        Ok(payload) => payload,
        Err(error) => return fail(args.silent, &error.to_string()),
    };
    // A second double-click while one runs: that one carries on, this one goes.
    let _turn = match install::take_turn() {
        Some(turn) => Some(turn),
        None if args.child => None,
        None => std::process::exit(ALREADY_RUNNING),
    };
    let uninstalling = args.uninstall || payload.is_none();
    let installs = match [Scope::User, Scope::Machine].into_iter().map(install::installed).collect::<io::Result<Vec<_>>>() {
        Ok(installs) => installs.into_iter().flatten().collect::<Vec<_>>(),
        Err(error) => return fail(args.silent, &error.to_string()),
    };
    let target = if payload.is_none() { exe.parent() } else { args.dir.as_deref() };
    let installed = select_install(&installs, args.scope, target, uninstalling || args.after.is_some());
    if args.after.is_some() && installed.is_none() {
        return fail(args.silent, "The installation to update is no longer registered at that location.");
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }

    if uninstalling {
        let Some(installed) = installed.clone() else {
            return fail(args.silent, if install::chinese() { "请在 Windows 设置中选择要卸载的 OhMyGame。" } else { "Select the OhMyGame installation to remove in Windows Settings." });
        };
        if args.silent {
            let result = uninstall_selected(&installed, args.remove_data, |_, _| {});
            install::forget_self();
            return exit(result);
        }
    }

    let start = start(&args, payload.as_ref(), installed.clone(), installs, uninstalling);
    if args.silent {
        let payload = payload.expect("a package to install");
        let options = start.go.map(|go| Options { dir: go.dir, scope: go.scope, desktop: go.desktop, path: go.path }).expect("options");
        if let Err(failure) = install::validate_target(&options) {
            return exit(Err(failure));
        }
        if options.scope == Scope::Machine && !install::elevated() {
            if args.no_elevation {
                return finish(Some(CANCELLED as u32));
            }
            let mut command = again(&options, true);
            if let Some(pid) = args.after {
                command.push_str(&format!(" --after {pid}"));
            }
            if args.restart_app {
                command.push_str(" --restart-app");
            }
            let status = install::run_elevated(&command, true, || {
                if args.after.is_some() {
                    announce_ready();
                }
            });
            if args.after.is_some() && args.restart_app {
                if let Some(code) = status.filter(|code| *code != 0) {
                    return update_failed(true, Failure::Io(format!("The installer exited with code {code}.")));
                }
            }
            return finish(status);
        }
        if let Some(pid) = args.after {
            if !args.child {
                announce_ready();
            }
            if !install::wait_for(pid, std::time::Duration::from_secs(60)) {
                return update_failed(args.restart_app && !args.child, Failure::InUse("The engine didn't stop before the update timed out.".into()));
            }
        }
        let reopen = args.restart_app && install::app_running(&options.dir);
        let result = install::install(&exe, &payload, &options, |_, _| {});
        if reopen {
            install::launch(&options.dir);
        }
        return match result {
            Ok(()) => ExitCode::SUCCESS,
            Err(failure) => update_failed(args.after.is_some() && args.restart_app && !args.child, failure),
        };
    }
    window(exe, payload.map(Arc::new), installed, start)
}

fn uninstall_selected(installed: &Installed, remove_data: bool, progress: impl FnMut(&str, f64)) -> Result<(), Failure> {
    if installed.scope == Scope::Machine && !install::elevated() {
        let dir = installed.dir.to_string_lossy();
        let arguments = install::command_line(&["--uninstall", "--child", "--scope", "machine", "--dir", &dir, "--silent"]);
        match install::run_elevated(&arguments, true, || {}) {
            Some(0) => {
                if remove_data {
                    install::remove_user_data()?;
                }
                Ok(())
            }
            Some(CANCELLED_U32) | None => Err(Failure::Cancelled),
            Some(code) => Err(Failure::Io(format!("The uninstaller exited with code {code}."))),
        }
    } else {
        install::uninstall(installed, remove_data, progress)
    }
}

fn select_install(installs: &[Installed], scope: Option<Scope>, target: Option<&Path>, exact: bool) -> Option<Installed> {
    let mut eligible = installs.iter().filter(|entry| scope.is_none_or(|scope| entry.scope == scope) && target.is_none_or(|dir| install::matches_dir(&entry.dir, dir)));
    eligible.next().filter(|_| !(exact || target.is_some()) || eligible.next().is_none()).cloned()
}

/// The engine stops only after the installer is ready to wait for it.
fn announce_ready() {
    let mut output = io::stdout().lock();
    let _ = writeln!(output, "READY").and_then(|()| output.flush());
}

fn update_failed(interactive: bool, failure: Failure) -> ExitCode {
    if interactive {
        let message = if install::chinese() { "OhMyGame 更新失败" } else { "OhMyGame couldn't finish updating" };
        return fail(false, &format!("{message}\n\n{failure:?}"));
    }
    exit(Err(failure))
}

/// Ends with the exit code of the copy started as an administrator, or "cancelled" if the prompt was refused.
fn finish(code: Option<u32>) -> ExitCode {
    std::process::exit(code.map_or(CANCELLED, |code| code as i32))
}

/// The choices to start with: those given, else the installed ones, else the defaults.
fn start(args: &Args, payload: Option<&payload::Payload>, installed: Option<Installed>, installs: Vec<Installed>, uninstalling: bool) -> Start {
    let scope = args.scope.or(installed.as_ref().map(|installed| installed.scope)).unwrap_or(Scope::User);
    let previous = installed.as_ref().filter(|installed| installed.scope == scope);
    let dir = args.dir.clone().or(previous.map(|installed| installed.dir.clone())).unwrap_or_else(|| install::default_dir(scope));
    let go = (args.go || args.silent).then(|| StartOptions {
        dir,
        scope,
        desktop: args.desktop.or(previous.map(|installed| installed.desktop)).unwrap_or(false),
        path: args.path.or(previous.map(|installed| installed.path)).unwrap_or(true),
    });
    let running = installed.as_ref().is_some_and(|installed| install::running(&installed.dir));
    Start {
        running,
        electron: install::electron_version(),
        mode: if uninstalling { "uninstall" } else { "install" },
        lang: if install::chinese() { "zh-CN" } else { "en" },
        version: payload.map(|payload| payload.meta.version.clone()).unwrap_or_default(),
        size: payload.map_or(0, |payload| payload.meta.size.div_ceil(1024 * 1024)),
        installed,
        installs,
        dirs: Dirs { user: install::default_dir(Scope::User), machine: install::default_dir(Scope::Machine) },
        elevated: install::elevated(),
        go,
        data: install::data_dir().display().to_string(),
    }
}

fn exit(result: Result<(), Failure>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure::Cancelled) => finish(None),
        Err(failure) => {
            eprintln!("{failure:?}");
            ExitCode::FAILURE
        }
    }
}

/// Says what went wrong: in a message box, or (silent, where nobody is there to close one) on stderr.
fn fail(silent: bool, message: &str) -> ExitCode {
    if silent {
        eprintln!("{message}");
    } else {
        unsafe {
            MessageBoxW(None, &HSTRING::from(message), &HSTRING::from(install::NAME), MB_OK | MB_ICONERROR);
        }
    }
    ExitCode::FAILURE
}

/// Without WebView2 (some trimmed Windows 10, Windows Sandbox) there is no page to draw, so this asks and answers in
/// message boxes instead: install with the remembered or default choices, or uninstall. The omg command and
/// the uninstaller work without WebView2; the desktop app needs it, so the end says where to get it.
fn plain(exe: &Path, payload: Option<&payload::Payload>, installed: Option<Installed>, start: Start) -> ExitCode {
    let zh = start.lang == "zh-CN";
    let ask = |text: &str| unsafe { MessageBoxW(None, &HSTRING::from(text), &HSTRING::from(install::NAME), MB_YESNO | MB_ICONQUESTION) == IDYES };
    let tell = |text: &str| unsafe {
        MessageBoxW(None, &HSTRING::from(text), &HSTRING::from(install::NAME), MB_OK | MB_ICONINFORMATION);
    };
    let failed = |failure: &Failure| {
        let detail = match failure {
            Failure::NotEmpty(dir) if zh => format!("{dir} 里已有其他文件，请选择一个空文件夹。"),
            Failure::NotEmpty(dir) => format!("{dir} has other files in it. Choose an empty folder."),
            Failure::InUse(_) if zh => "OhMyGame 的文件正在使用中。请关闭 OhMyGame 和运行 omg 的终端后重试。".into(),
            Failure::InUse(_) => "OhMyGame's files are in use. Close OhMyGame and any terminal running omg, then try again.".into(),
            Failure::ExistingInstall(dir) if zh => format!("已有安装使用 {dir}。请在 Windows 设置中卸载该版本后再更改安装位置。"),
            Failure::ExistingInstall(dir) => format!("An installation already uses {dir}. Uninstall it in Windows Settings before changing its location."),
            Failure::Cancelled if zh => "已取消管理员授权。".into(),
            Failure::Cancelled => "Administrator approval was cancelled.".into(),
            Failure::Io(detail) => detail.clone(),
        };
        fail(false, &detail)
    };

    if start.mode == "uninstall" {
        let installed = installed.expect("an install to remove");
        let question = if zh { "要卸载 OhMyGame 吗？你的游戏和设置会保留。" } else { "Uninstall OhMyGame? Your games and settings are kept." };
        if !ask(question) {
            std::process::exit(CANCELLED);
        }
        let result = uninstall_selected(&installed, false, |_, _| {});
        install::forget_self();
        return match result {
            Ok(()) => {
                tell(if zh { "OhMyGame 已卸载。" } else { "OhMyGame was uninstalled." });
                ExitCode::SUCCESS
            }
            Err(failure) => failed(&failure),
        };
    }

    let payload = payload.expect("a package to install");
    let options = match start.go {
        Some(go) => Options { dir: go.dir, scope: go.scope, desktop: go.desktop, path: go.path },
        None => Options {
            dir: installed.as_ref().map_or_else(|| install::default_dir(Scope::User), |installed| installed.dir.clone()),
            scope: installed.as_ref().map_or(Scope::User, |installed| installed.scope),
            desktop: installed.as_ref().is_some_and(|installed| installed.desktop),
            path: installed.as_ref().is_none_or(|installed| installed.path),
        },
    };
    let dir = options.dir.display();
    let question = match (zh, installed.is_some()) {
        (true, false) => format!("要把 OhMyGame {} 安装到\n{dir}\n吗？", start.version),
        (true, true) => format!("要把 {dir} 中的 OhMyGame 更新到 {} 吗？", start.version),
        (false, false) => format!("Install OhMyGame {} in\n{dir}?", start.version),
        (false, true) => format!("Update OhMyGame in {dir} to {}?", start.version),
    };
    if !ask(&question) {
        std::process::exit(CANCELLED);
    }
    let result = if let Err(failure) = install::validate_target(&options) {
        Err(failure)
    } else if options.scope == Scope::Machine && !install::elevated() {
        match install::run_elevated(&again(&options, true), true, || {}) {
            Some(0) => Ok(()),
            Some(_) => Err(Failure::Io(if zh { "安装没有完成。".into() } else { "The install didn't finish.".into() })),
            None => std::process::exit(CANCELLED),
        }
    } else {
        install::install(exe, payload, &options, |_, _| {})
    };
    match result {
        Ok(()) => {
            tell(if zh {
                "OhMyGame 已安装，在新的终端中输入 omg 即可使用。\n\nOhMyGame 桌面应用需要 Microsoft Edge WebView2，可从这里安装：\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703"
            } else {
                "OhMyGame is installed. Type omg in a new terminal to use it.\n\nThe OhMyGame desktop app needs Microsoft Edge WebView2. Get it here:\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703"
            });
            ExitCode::SUCCESS
        }
        Err(failure) => failed(&failure),
    }
}

fn browse(hwnd: HWND, current: &Path) -> Option<PathBuf> {
    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
        dialog.SetOptions(dialog.GetOptions().ok()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM).ok()?;
        if let Some(existing) = current.ancestors().find(|folder| folder.is_dir()) {
            if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(existing.as_os_str()), None) {
                let _ = dialog.SetFolder(&item);
            }
        }
        dialog.Show(Some(hwnd)).ok()?;
        let name = dialog.GetResult().ok()?.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let chosen = PathBuf::from(name.to_string().ok()?);
        CoTaskMemFree(Some(name.0 as _));
        // A folder for OhMyGame inside the one chosen, unless it is one already.
        let named = chosen.file_name().is_some_and(|name| name.eq_ignore_ascii_case(install::NAME)) || chosen.join(r"lib\omg").is_dir();
        Some(if named { chosen } else { chosen.join(install::NAME) })
    }
}

fn backdrop(theme: Theme) -> (u8, u8, u8, u8) {
    match theme {
        Theme::Light => (250, 250, 250, 255),
        _ => (20, 20, 20, 255),
    }
}

fn json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".into())
}

fn window(exe: PathBuf, payload: Option<Arc<payload::Payload>>, installed: Option<Installed>, start: Start) -> ExitCode {
    let event_loop = EventLoopBuilder::<Do>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title(match (start.mode, start.lang) {
            ("uninstall", "zh-CN") => "OhMyGame 卸载程序",
            ("uninstall", _) => "Uninstall OhMyGame",
            (_, "zh-CN") => "OhMyGame 安装程序",
            _ => "OhMyGame Setup",
        })
        .with_inner_size(LogicalSize::new(480.0, 340.0))
        .with_resizable(false)
        .with_maximizable(false)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_visible(false)
        .with_window_icon(Icon::from_resource(1, None).ok())
        .build(&event_loop)
        .expect("a window");
    if let Some(monitor) = window.current_monitor() {
        let (screen, size) = (monitor.size(), window.outer_size());
        let origin = monitor.position();
        window.set_outer_position(PhysicalPosition::new(origin.x + (screen.width as i32 - size.width as i32) / 2, origin.y + (screen.height as i32 - size.height as i32) / 2));
    }
    let hwnd = HWND(window.hwnd() as _);
    unsafe {
        let round = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &round as *const _ as _, size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32);
    }

    // Give each window its own WebView2 profile, including the elevated copy.
    let profile = match tempfile::Builder::new().prefix("ohmygame-setup-webview-").tempdir() {
        Ok(profile) => profile,
        Err(_) => return plain(&exe, payload.as_deref(), installed, start),
    };
    let mut context = WebContext::new(Some(profile.path().to_path_buf()));
    let asks = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_background_color(backdrop(window.theme()))
        .with_devtools(cfg!(debug_assertions))
        .with_initialization_script(format!("window.SETUP = {};", json(&start)))
        .with_custom_protocol("setup".into(), |_, request| {
            let (body, kind): (Cow<'static, [u8]>, &str) = match request.uri().path() {
                "/inter-500.woff2" => (FONT_500.into(), "font/woff2"),
                "/inter-600.woff2" => (FONT_600.into(), "font/woff2"),
                _ => (PAGE.as_bytes().into(), "text/html; charset=utf-8"),
            };
            http::Response::builder().header("Content-Type", kind).body(body).unwrap()
        })
        .with_ipc_handler(move |request| {
            if let Ok(ask) = serde_json::from_str::<Ask>(request.body()) {
                let _ = asks.send_event(Do::Ask(ask));
            }
        })
        .with_url("setup://localhost/")
        .build(&window);
    let webview = match webview {
        Ok(webview) => webview,
        Err(_) => {
            drop(window);
            return plain(&exe, payload.as_deref(), installed, start);
        }
    };

    let busy = Arc::new(AtomicBool::new(false));
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let quit = |flow: &mut ControlFlow| {
            install::forget_self();
            let _ = std::fs::remove_dir_all(profile.path());
            *flow = ControlFlow::Exit;
        };
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } if !busy.load(Ordering::SeqCst) => quit(flow),
            Event::WindowEvent { event: WindowEvent::ThemeChanged(theme), .. } => {
                let _ = webview.set_background_color(backdrop(theme));
            }
            Event::UserEvent(Do::Eval(script)) => {
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(Do::Ask(ask)) => match ask {
                Ask::Ready => {
                    window.set_visible(true);
                    window.set_focus();
                }
                Ask::Drag => {
                    let _ = window.drag_window();
                }
                Ask::Minimize => window.set_minimized(true),
                Ask::Close if !busy.load(Ordering::SeqCst) => quit(flow),
                Ask::Close => {}
                Ask::Browse { dir } => {
                    if let Some(chosen) = browse(hwnd, &dir) {
                        let _ = webview.evaluate_script(&format!("setup.browsed({})", json(&chosen)));
                    }
                }
                Ask::Install(options) => {
                    if let Err(failure) = install::validate_target(&options) {
                        let _ = webview.evaluate_script(&format!("setup.finished({})", json(&failure)));
                        return;
                    }
                    if options.scope == Scope::Machine && !install::elevated() {
                        if install::run_elevated(&again(&options, false), false, || {}).is_some() {
                            quit(flow);
                        } else {
                            let _ = webview.evaluate_script("setup.refused()");
                        }
                        return;
                    }
                    let Some(payload) = payload.clone() else { return };
                    let (exe, proxy, busy) = (exe.clone(), proxy.clone(), busy.clone());
                    busy.store(true, Ordering::SeqCst);
                    std::thread::spawn(move || {
                        unsafe {
                            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                        }
                        let report = progress(&proxy);
                        let result = install::install(&exe, &payload, &options, report);
                        busy.store(false, Ordering::SeqCst);
                        let _ = proxy.send_event(Do::Eval(format!("setup.finished({})", json(&result.err()))));
                    });
                }
                Ask::Uninstall { remove_data } => {
                    let Some(installed) = installed.clone() else { return };
                    let (proxy, busy) = (proxy.clone(), busy.clone());
                    busy.store(true, Ordering::SeqCst);
                    std::thread::spawn(move || {
                        let result = uninstall_selected(&installed, remove_data, progress(&proxy));
                        busy.store(false, Ordering::SeqCst);
                        let _ = proxy.send_event(Do::Eval(format!("setup.finished({})", json(&result.err()))));
                    });
                }
                Ask::Space { dir } => {
                    let _ = webview.evaluate_script(&format!("setup.space({}, {})", json(&dir), json(&install::free_space(&dir))));
                }
                Ask::Launch { dir } => {
                    install::launch(&dir);
                    quit(flow);
                }
            },
            _ => {}
        }
    });
}

fn progress(proxy: &EventLoopProxy<Do>) -> impl FnMut(&str, f64) + Send + Clone + 'static {
    let proxy = proxy.clone();
    move |step: &str, done: f64| {
        let _ = proxy.send_event(Do::Eval(format!("setup.progress({}, {done:.4})", json(&step))));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selecting_an_installation_uses_its_own_directory_and_scope() {
        let record = |scope, dir| Installed { scope, dir: PathBuf::from(dir), version: "1".into(), desktop: scope == Scope::Machine, path: true };
        let installs = [record(Scope::User, r"C:\Tools\OhMyGame User"), record(Scope::Machine, r"C:\Tools\OhMyGame Machine")];
        assert!(select_install(&installs, None, None, true).is_none());
        let target = Path::new(r"c:\tools\ohmygame machine");
        let machine = select_install(&installs, None, Some(target), true).unwrap();
        assert!(machine.scope == Scope::Machine && machine.desktop);
        assert!(select_install(&installs, Some(Scope::User), Some(target), true).is_none());
        assert!(select_install(&installs, None, Some(Path::new(r"C:\Other")), true).is_none());
    }
}
