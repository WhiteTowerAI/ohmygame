//! What installing and uninstalling do to the computer. The window (main.rs) only chooses and shows.
//!
//! The package goes whole into one folder: unpacked beside it first, then swapped in by renaming, so a failure
//! leaves what was there. The folder gets uninstall.exe; Windows' list of programs, the Start menu and (if asked) the
//! desktop get OhMyGame; the PATH gets its bin folder (`omg`). For you alone that is your Start menu and PATH, under
//! %LOCALAPPDATA%\Programs; for everyone, theirs, under Program Files.

use crate::payload::{self, Payload};
use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use std::{fs, io, thread};
use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, LPARAM, WPARAM};
use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::Threading::{
    CreateMutexW, GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject, INFINITE, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows::Win32::UI::Shell::{
    FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Profile, FOLDERID_ProgramFiles, FOLDERID_Programs, FOLDERID_PublicDesktop,
    FOLDERID_UserProgramFiles, IShellLinkW, IsUserAnAdmin, SHGetKnownFolderPath, ShellExecuteExW, ShellLink, KF_FLAG_CREATE, KNOWN_FOLDER_FLAG,
    SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::{SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, SW_SHOWNORMAL, WM_SETTINGCHANGE};
use winreg::enums::{RegType, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
use winreg::{RegKey, RegValue};

pub const NAME: &str = "OhMyGame";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OhMyGame";
const UNINSTALLER: &str = "uninstall.exe";
const DESKTOP_APP: &str = r"bin\omg-desktop.exe";
const NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    User,
    Machine,
}

#[derive(Clone, Serialize)]
pub struct Installed {
    pub dir: PathBuf,
    pub version: String,
    pub scope: Scope,
    pub desktop: bool,
    pub path: bool,
}

#[derive(Clone, serde::Deserialize)]
pub struct Options {
    pub dir: PathBuf,
    pub scope: Scope,
    pub desktop: bool,
    pub path: bool,
}

/// Why it stopped, for the window to say in its language.
#[derive(Serialize, Debug)]
#[serde(tag = "kind", content = "detail", rename_all = "camelCase")]
pub enum Failure {
    /// The folder has other things in it.
    NotEmpty(String),
    /// Something still holds the installed files.
    InUse(String),
    /// The Electron OhMyGame (its version) didn't uninstall.
    Electron(String),
    Io(String),
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Failure::Io(error.to_string())
    }
}

fn hive(scope: Scope) -> RegKey {
    RegKey::predef(if scope == Scope::Machine { HKEY_LOCAL_MACHINE } else { HKEY_CURRENT_USER })
}

/// The OhMyGame this computer has, yours before everyone's.
pub fn installed() -> Option<Installed> {
    [Scope::User, Scope::Machine].into_iter().find_map(|scope| {
        let key = hive(scope).open_subkey_with_flags(UNINSTALL_KEY, KEY_READ).ok()?;
        let dir: String = key.get_value("InstallLocation").ok()?;
        let flag = |name: &str| key.get_value::<u32, _>(name).map(|value| value != 0);
        Some(Installed {
            dir: PathBuf::from(dir),
            version: key.get_value("DisplayVersion").unwrap_or_default(),
            scope,
            desktop: flag("OmgDesktopShortcut").unwrap_or(false),
            path: flag("OmgPath").unwrap_or(true),
        })
    })
}

fn known_folder(id: &windows::core::GUID, flags: KNOWN_FOLDER_FLAG) -> PathBuf {
    unsafe {
        let path = SHGetKnownFolderPath(id, flags, None).expect("a known folder");
        let result = PathBuf::from(path.to_string().unwrap_or_default());
        CoTaskMemFree(Some(path.0 as _));
        result
    }
}

pub fn default_dir(scope: Scope) -> PathBuf {
    let base = if scope == Scope::Machine { &FOLDERID_ProgramFiles } else { &FOLDERID_UserProgramFiles };
    known_folder(base, KF_FLAG_CREATE).join(NAME)
}

fn programs(scope: Scope) -> PathBuf {
    known_folder(if scope == Scope::Machine { &FOLDERID_CommonPrograms } else { &FOLDERID_Programs }, KNOWN_FOLDER_FLAG(0))
}

fn desktop(scope: Scope) -> PathBuf {
    known_folder(if scope == Scope::Machine { &FOLDERID_PublicDesktop } else { &FOLDERID_Desktop }, KNOWN_FOLDER_FLAG(0))
}

/// ~\.ohmygame: settings, sign-in and the project list (the games themselves are where you made them).
pub fn data_dir() -> PathBuf {
    known_folder(&FOLDERID_Profile, KNOWN_FOLDER_FLAG(0)).join(".ohmygame")
}

pub fn elevated() -> bool {
    unsafe { IsUserAnAdmin().as_bool() }
}

/// A folder an OhMyGame package is in.
fn is_package(dir: &Path) -> bool {
    dir.join(r"lib\omg").is_dir()
}

/// Stops what runs from `dir`: the engine as `omg stop` asks, then whatever is left (the desktop app, a Node).
fn stop(dir: &Path) {
    let omg = dir.join(r"bin\omg.exe");
    if omg.is_file() {
        if let Ok(mut child) = Command::new(&omg).arg("stop").creation_flags(NO_WINDOW).spawn() {
            let until = Instant::now() + Duration::from_secs(10);
            while matches!(child.try_wait(), Ok(None)) && Instant::now() < until {
                thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
        }
    }
    each_process_in(dir, |process| unsafe {
        let _ = TerminateProcess(process, 1);
        WaitForSingleObject(process, 5000);
    });
}

/// Whether anything runs from `dir`: the desktop app, its engine, a terminal's omg.
pub fn running(dir: &Path) -> bool {
    let mut found = false;
    each_process_in(dir, |_| found = true);
    found
}

/// Whether the desktop app runs from `dir`.
pub fn app_running(dir: &Path) -> bool {
    let app = real(&dir.join(DESKTOP_APP));
    let mut found = false;
    each_process_in(dir, |process| unsafe {
        let mut buffer = [0u16; 1024];
        let mut length = buffer.len() as u32;
        if QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length).is_ok() {
            found |= same_dir(&real(Path::new(&String::from_utf16_lossy(&buffer[..length as usize]))).to_string_lossy(), &app);
        }
    });
    found
}

/// Waits up to `limit` for the process `pid` to end (at once if it already has).
pub fn wait_for(pid: u32, limit: Duration) {
    unsafe {
        if let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(process, limit.as_millis() as u32);
            let _ = CloseHandle(process);
        }
    }
}

/// Calls `act` with each process running a program from `dir`, other than this one. uninstall.exe waiting for its
/// elevated self to finish runs from the folder too, and is left out as well.
fn each_process_in(dir: &Path, mut act: impl FnMut(HANDLE)) {
    // As Windows names a program's file: a folder reached through a junction is named where it really is.
    let dir = &real(dir);
    let me = std::process::id();
    let own = std::env::current_exe().map(|exe| exe.to_string_lossy().to_lowercase()).unwrap_or_default();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return };
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            if entry.th32ProcessID != me {
                if let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, entry.th32ProcessID) {
                    let mut buffer = [0u16; 1024];
                    let mut length = buffer.len() as u32;
                    let named = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length).is_ok();
                    let image = PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize]));
                    if named && (inside(&image, dir) || inside(&real(&image), dir)) && image.to_string_lossy().to_lowercase() != own {
                        act(process);
                    }
                    let _ = CloseHandle(process);
                }
            }
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
}

/// Free bytes on the disk `dir` would be on: that of its nearest folder that exists.
pub fn free_space(dir: &Path) -> Option<u64> {
    let existing = dir.ancestors().find(|folder| folder.is_dir())?;
    let mut free = 0u64;
    unsafe { GetDiskFreeSpaceExW(&HSTRING::from(existing.as_os_str()), Some(&mut free), None, None).ok()? };
    Some(free)
}

/// Renames, trying again for a few seconds while something lets go of the files (an antivirus scan, an indexer).
fn rename_patiently(from: &Path, to: &Path) -> io::Result<()> {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        match fs::rename(from, to) {
            Err(error) if Instant::now() < until && error.kind() != io::ErrorKind::NotFound => thread::sleep(Duration::from_millis(200)),
            other => return other,
        }
    }
}

fn remove_patiently(dir: &Path) -> io::Result<()> {
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        match fs::remove_dir_all(dir) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(_) if Instant::now() < until => thread::sleep(Duration::from_millis(200)),
            other => return other,
        }
    }
}

fn sibling(dir: &Path, suffix: &str) -> PathBuf {
    let mut name = dir.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    dir.with_file_name(name)
}

fn shortcut(link: &Path, target: &Path) -> windows::core::Result<()> {
    unsafe {
        let shell: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        shell.SetPath(&HSTRING::from(target.as_os_str()))?;
        shell.SetWorkingDirectory(&HSTRING::from(target.parent().unwrap_or(target).as_os_str()))?;
        shell.SetDescription(&HSTRING::from(NAME))?;
        shell.cast::<IPersistFile>()?.Save(&HSTRING::from(link.as_os_str()), true)
    }
}

fn environment(scope: Scope) -> io::Result<RegKey> {
    let (path, _) = if scope == Scope::Machine {
        hive(scope).create_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")?
    } else {
        hive(scope).create_subkey("Environment")?
    };
    Ok(path)
}

fn same_dir(one: &str, other: &Path) -> bool {
    one.trim().trim_end_matches('\\').eq_ignore_ascii_case(other.to_string_lossy().trim_end_matches('\\'))
}

/// Puts `bin` on the PATH (last) or takes it off, keeping the rest as it is, %VARIABLES% and all.
fn set_path(scope: Scope, bin: &Path, add: bool) -> io::Result<()> {
    let key = environment(scope)?;
    let current = key.get_raw_value("Path").ok();
    let text = current
        .as_ref()
        .map(|value| String::from_utf16_lossy(&value.bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect::<Vec<_>>()))
        .unwrap_or_default();
    let text = text.trim_end_matches('\0');
    let mut parts: Vec<&str> = text.split(';').filter(|part| !part.is_empty()).collect();
    let before = parts.len();
    parts.retain(|part| !same_dir(part, bin));
    let bin = bin.to_string_lossy();
    if add {
        parts.push(&bin);
    } else if parts.len() == before {
        return Ok(());
    }
    let bytes = parts.join(";").encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
    key.set_raw_value("Path", &RegValue { bytes, vtype: current.map_or(RegType::REG_EXPAND_SZ, |value| value.vtype) })?;
    let environment = HSTRING::from("Environment");
    unsafe {
        SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, WPARAM(0), LPARAM(environment.as_ptr() as isize), SMTO_ABORTIFHUNG, 2000, None);
    }
    Ok(())
}

fn folder_size(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => folder_size(&entry.path()),
            _ => entry.metadata().map_or(0, |meta| meta.len()),
        })
        .sum()
}

fn register(options: &Options, version: &str) -> io::Result<()> {
    let (key, _) = hive(options.scope).create_subkey(UNINSTALL_KEY)?;
    let dir = options.dir.to_string_lossy();
    let uninstaller = options.dir.join(UNINSTALLER);
    key.set_value("DisplayName", &NAME)?;
    key.set_value("DisplayVersion", &version)?;
    key.set_value("Publisher", &"WhiteTowerAI")?;
    key.set_value("URLInfoAbout", &"https://ohmygame.ai")?;
    key.set_value("HelpLink", &"https://github.com/WhiteTowerAI/ohmygame/issues")?;
    key.set_value("DisplayIcon", &format!("{},0", options.dir.join(DESKTOP_APP).display()))?;
    key.set_value("InstallLocation", &dir.as_ref())?;
    key.set_value("UninstallString", &format!("\"{}\"", uninstaller.display()))?;
    key.set_value("QuietUninstallString", &format!("\"{}\" --silent", uninstaller.display()))?;
    key.set_value("EstimatedSize", &((folder_size(&options.dir) / 1024) as u32))?;
    key.set_value("NoModify", &1u32)?;
    key.set_value("NoRepair", &1u32)?;
    key.set_value("OmgDesktopShortcut", &(options.desktop as u32))?;
    key.set_value("OmgPath", &(options.path as u32))?;
    Ok(())
}

/// install.ps1's install, which this one replaces: its folder, its PATH entry and its Start menu shortcut.
// compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Moves installs from install.ps1, which releases no longer offer.
fn retire_script_install(options: &Options) {
    let Some(local) = std::env::var_os("LOCALAPPDATA") else { return };
    let old = PathBuf::from(local).join("omg");
    if !is_package(&old) || same_dir(&old.to_string_lossy(), &options.dir) {
        return;
    }
    stop(&old);
    let _ = set_path(Scope::User, &old.join("bin"), false);
    if options.scope == Scope::Machine {
        let _ = fs::remove_file(programs(Scope::User).join(format!("{NAME}.lnk")));
    }
    let _ = fs::remove_dir_all(&old);
}

/// The Electron builds of OhMyGame (0.0.0-beta.5.14 and before), which electron-builder installed into the folder
/// this one defaults to and registered under the key its appId names.
// compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Uninstalls the Electron builds this one replaces.
const ELECTRON_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\02bcc9af-3963-57aa-9c5c-41dea4f96551";

pub struct Electron {
    pub version: String,
    scope: Scope,
    uninstaller: PathBuf,
    arguments: Vec<String>,
}

/// The Electron OhMyGame this setup will uninstall first: yours, or everyone's when it runs as an administrator.
pub fn electron() -> Option<Electron> {
    let scopes = if elevated() { vec![Scope::User, Scope::Machine] } else { vec![Scope::User] };
    scopes.into_iter().find_map(|scope| {
        let key = hive(scope).open_subkey_with_flags(ELECTRON_KEY, KEY_READ).ok()?;
        // "C:\...\Uninstall OhMyGame.exe" /currentuser /S
        let quiet: String = key.get_value("QuietUninstallString").ok()?;
        let (uninstaller, arguments) = match quiet.strip_prefix('"') {
            Some(rest) => rest.split_once('"')?,
            None => quiet.split_once(' ').unwrap_or((&quiet, "")),
        };
        Some(Electron {
            version: key.get_value("DisplayVersion").unwrap_or_default(),
            scope,
            uninstaller: PathBuf::from(uninstaller),
            arguments: arguments.split_whitespace().map(String::from).collect(),
        })
    })
}

/// Uninstalls the Electron OhMyGame, quietly with its own uninstaller, keeping its data as that does.
fn retire_electron() -> Result<(), Failure> {
    let Some(old) = electron() else { return Ok(()) };
    if let Some(dir) = old.uninstaller.parent() {
        each_process_in(dir, |process| unsafe {
            let _ = TerminateProcess(process, 1);
            WaitForSingleObject(process, 5000);
        });
    }
    let _ = Command::new(&old.uninstaller).args(&old.arguments).status();
    // NSIS's uninstaller runs a copy of itself from %TEMP% and returns at once: it's done when its key is gone.
    let until = Instant::now() + Duration::from_secs(120);
    while hive(old.scope).open_subkey(ELECTRON_KEY).is_ok() {
        if Instant::now() > until {
            return Err(Failure::Electron(old.version));
        }
        thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

/// Installs, or upgrades in place. `progress` hears the step and how far along it is, 0 to 1.
pub fn install(exe: &Path, payload: &Payload, options: &Options, mut progress: impl FnMut(&str, f64) + Send + Clone + 'static) -> Result<(), Failure> {
    // Registered, linked and put on the PATH where it really is, so a junction's other name can't hide it later.
    let options = &Options { dir: real(&options.dir), ..options.clone() };
    let dir = &options.dir;
    progress("prepare", 0.0);
    // A folder, not a drive's root: the new copy is unpacked beside it, and the old one moved beside it.
    if !dir.is_absolute() || dir.file_name().is_none() {
        return Err(Failure::Io(format!("{} is not a folder OhMyGame can be installed in", dir.display())));
    }
    retire_electron()?;
    if dir.exists() && !is_package(dir) && fs::read_dir(dir)?.next().is_some() {
        return Err(Failure::NotEmpty(dir.display().to_string()));
    }
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)?;
    }
    let staging = sibling(dir, ".installing");
    let old = sibling(dir, ".old");
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&old);
    fs::create_dir_all(&staging)?;

    let mut unpacking = progress.clone();
    payload::unpack(exe, payload, &staging, move |done| unpacking("unpack", 0.02 + done * 0.88))?;

    progress("swap", 0.91);
    if dir.exists() {
        stop(dir);
        rename_patiently(dir, &old).map_err(|error| Failure::InUse(error.to_string()))?;
    }
    if let Err(error) = rename_patiently(&staging, dir) {
        let _ = fs::rename(&old, dir);
        return Err(error.into());
    }
    let _ = fs::remove_dir_all(&old);
    payload::write_program(exe, payload, &dir.join(UNINSTALLER))?;

    progress("shortcuts", 0.95);
    let app = dir.join(DESKTOP_APP);
    let link = format!("{NAME}.lnk");
    shortcut(&programs(options.scope).join(&link), &app).map_err(|error| Failure::Io(error.message()))?;
    let on_desktop = desktop(options.scope).join(&link);
    if options.desktop {
        shortcut(&on_desktop, &app).map_err(|error| Failure::Io(error.message()))?;
    } else {
        let _ = fs::remove_file(on_desktop);
    }
    set_path(options.scope, &dir.join("bin"), options.path)?;
    register(options, &payload.meta.version)?;
    retire_script_install(options);
    progress("done", 1.0);
    Ok(())
}

/// Uninstalls what `installed` says, and ~\.ohmygame too if asked. Games are never touched.
pub fn uninstall(installed: &Installed, remove_data: bool, mut progress: impl FnMut(&str, f64)) -> Result<(), Failure> {
    progress("prepare", 0.0);
    stop(&installed.dir);
    progress("remove", 0.3);
    let link = format!("{NAME}.lnk");
    let _ = fs::remove_file(programs(installed.scope).join(&link));
    let _ = fs::remove_file(desktop(installed.scope).join(&link));
    set_path(installed.scope, &installed.dir.join("bin"), false)?;
    if is_package(&installed.dir) {
        move_self_out(&installed.dir);
        remove_patiently(&installed.dir).map_err(|error| Failure::InUse(error.to_string()))?;
    }
    for leftover in [".installing", ".old"] {
        let _ = fs::remove_dir_all(sibling(&installed.dir, leftover));
    }
    let _ = hive(installed.scope).delete_subkey_all(UNINSTALL_KEY);
    if remove_data {
        progress("data", 0.8);
        let _ = remove_patiently(&data_dir());
    }
    progress("done", 1.0);
    Ok(())
}

/// Opens the desktop app, as you and not as the administrator this may be running as.
pub fn launch(dir: &Path) {
    let app = dir.join(DESKTOP_APP);
    let _ = if elevated() { Command::new("explorer.exe").arg(&app).spawn() } else { Command::new(&app).current_dir(dir).spawn() };
}

/// Where uninstall.exe went when it moved out of the folder it was deleting.
static MOVED: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Windows won't delete a running program but will rename it: uninstall.exe moves beside the folder (the same disk)
/// so the folder can go, and `forget_self` deletes it once it has exited. Running it from there, rather than from a
/// copy in the temp folder, keeps its exit code the uninstall's, as winget needs.
fn move_self_out(dir: &Path) {
    let Ok(exe) = std::env::current_exe() else { return };
    if !inside(&real(&exe), &real(dir)) {
        return;
    }
    let moved = sibling(dir, &format!(".uninstall-{}.exe", std::process::id()));
    if fs::rename(&exe, &moved).is_ok() {
        *MOVED.lock().unwrap() = Some(moved);
    }
}

/// Deletes uninstall.exe, moved by `move_self_out`, a moment after this process has exited.
pub fn forget_self() {
    if let Some(moved) = MOVED.lock().unwrap().take() {
        let _ = Command::new("cmd.exe")
            .raw_arg(format!("/c ping -n 3 127.0.0.1 >nul & del /f /q \"{}\"", moved.display()))
            .creation_flags(NO_WINDOW)
            .spawn();
    }
}

/// `path` as Windows finally opens it, through junctions and links, without the `\\?\` that canonicalizing adds. The
/// part that isn't there yet (a folder to install in) keeps its own spelling after the part that is.
pub fn real(path: &Path) -> PathBuf {
    if let Ok(found) = fs::canonicalize(path) {
        return plain(found);
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) if parent != path => real(parent).join(name),
        _ => path.to_path_buf(),
    }
}

fn plain(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

/// Whether `path` is in `dir`, as Windows compares paths: without regard to case.
fn inside(path: &Path, dir: &Path) -> bool {
    let dir = format!("{}\\", dir.to_string_lossy().trim_end_matches('\\').to_lowercase());
    path.to_string_lossy().to_lowercase().starts_with(&dir)
}

/// One installer at a time: a second double-click finds the first one's turn taken. None then.
pub fn take_turn() -> Option<HANDLE> {
    unsafe {
        // Created by an elevated installer, the mutex refuses this one access: that is taken too.
        let turn = CreateMutexW(None, false, &HSTRING::from(r"Local\OhMyGame.Setup")).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(turn);
            return None;
        }
        Some(turn)
    }
}

/// Starts this program again as an administrator with `arguments`. With `wait`, gives its exit code once it has
/// finished; without, 0 once it has started. None if it couldn't start: the prompt was refused.
pub fn run_elevated(arguments: &str, wait: bool) -> Option<u32> {
    let exe = HSTRING::from(std::env::current_exe().ok()?.as_os_str());
    let (verb, parameters) = (HSTRING::from("runas"), HSTRING::from(arguments));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(exe.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    unsafe {
        ShellExecuteExW(&mut info).ok()?;
        let mut code = 0;
        if !info.hProcess.is_invalid() {
            if wait {
                WaitForSingleObject(info.hProcess, INFINITE);
                let _ = GetExitCodeProcess(info.hProcess, &mut code);
            }
            let _ = CloseHandle(info.hProcess);
        }
        Some(code)
    }
}

/// `arguments` as one command line, quoted as Windows programs read it back (a folder can end in `\`).
pub fn command_line<S: AsRef<str>>(arguments: &[S]) -> String {
    let quote = |argument: &str| {
        if !argument.is_empty() && !argument.contains([' ', '\t', '"']) {
            return argument.to_string();
        }
        let mut quoted = String::from("\"");
        let mut slashes = 0;
        for c in argument.chars() {
            match c {
                '\\' => slashes += 1,
                '"' => {
                    quoted.push_str(&"\\".repeat(slashes * 2 + 1));
                    slashes = 0;
                }
                _ => {
                    quoted.push_str(&"\\".repeat(slashes));
                    slashes = 0;
                }
            }
            if c != '\\' {
                quoted.push(c);
            }
        }
        quoted.push_str(&"\\".repeat(slashes * 2));
        quoted.push('"');
        quoted
    };
    arguments.iter().map(|argument| quote(argument.as_ref())).collect::<Vec<_>>().join(" ")
}

/// Whether Windows says this user reads Chinese.
pub fn chinese() -> bool {
    let language = unsafe { windows::Win32::Globalization::GetUserDefaultUILanguage() };
    language & 0x3ff == 0x04
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_arguments_as_windows_reads_them() {
        assert_eq!(command_line(&["--go", "--dir", r"C:\Program Files\OhMyGame"]), r#"--go --dir "C:\Program Files\OhMyGame""#);
        // A trailing `\` inside quotes is doubled, or it would escape the closing quote.
        assert_eq!(command_line(&[r"D:\My Games\"]), r#""D:\My Games\\""#);
        assert_eq!(command_line(&[r#"say "hi""#, ""]), r#""say \"hi\"" """#);
    }

    #[test]
    fn compares_folders_without_case() {
        let dir = Path::new(r"C:\Users\Me\AppData\Local\Programs\OhMyGame");
        assert!(inside(Path::new(r"c:\users\me\appdata\local\programs\ohmygame\uninstall.exe"), dir));
        assert!(!inside(Path::new(r"C:\Users\Me\AppData\Local\Programs\OhMyGame2\uninstall.exe"), dir));
    }

    #[test]
    fn matches_path_entries_loosely() {
        let bin = Path::new(r"C:\OhMyGame\bin");
        assert!(same_dir(r" c:\ohmygame\BIN\ ", bin));
        assert!(!same_dir(r"C:\OhMyGame", bin));
    }

    #[test]
    fn real_paths_follow_junctions_and_keep_what_isnt_there_yet() {
        assert_eq!(plain(PathBuf::from(r"\\?\C:\Programs\OhMyGame")), Path::new(r"C:\Programs\OhMyGame"));
        assert_eq!(plain(PathBuf::from(r"\\?\UNC\server\share\OhMyGame")), Path::new(r"\\server\share\OhMyGame"));
        let temp = std::env::temp_dir().join(format!("omg-setup-real-{}", std::process::id()));
        let target = temp.join("target");
        let link = temp.join("link");
        fs::create_dir_all(&target).unwrap();
        let made = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(&target).creation_flags(NO_WINDOW).output().unwrap();
        assert!(made.status.success());
        let target = real(&target);
        assert_eq!(real(&link), target);
        assert_eq!(real(&link.join(r"new\OhMyGame")), target.join(r"new\OhMyGame"));
        let _ = fs::remove_dir(&link);
        let _ = fs::remove_dir_all(&temp);
    }
}
