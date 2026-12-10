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
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_INVALID_PARAMETER, HANDLE, LPARAM, WAIT_OBJECT_0, WPARAM};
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
const SHORTCUT: &str = "OhMyGame (Engine).lnk";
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
    /// The installer already manages an installation that would overlap or be orphaned.
    ExistingInstall(String),
    Cancelled,
    /// Something still holds the installed files.
    InUse(String),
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

/// The registration for one scope. A missing key is the only uninstalled state.
pub fn installed(scope: Scope) -> io::Result<Option<Installed>> {
    let key = match hive(scope).open_subkey_with_flags(UNINSTALL_KEY, KEY_READ) {
        Ok(key) => key,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let dir: String = key.get_value("InstallLocation")?;
    let flag = |name: &str| key.get_value::<u32, _>(name).map(|value| value != 0);
    Ok(Some(Installed {
        dir: PathBuf::from(dir),
        version: key.get_value("DisplayVersion").unwrap_or_default(),
        scope,
        desktop: flag("OmgDesktopShortcut").unwrap_or(false),
        path: flag("OmgPath").unwrap_or(true),
    }))
}

pub fn matches_dir(one: &Path, other: &Path) -> bool {
    same_dir(&real(one).to_string_lossy(), &real(other))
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
    let base = known_folder(base, KF_FLAG_CREATE);
    let dir = base.join(NAME);
    // Electron used this folder too. Keep the old app usable during migration.
    if dir.is_dir() && !is_package(&dir) && fs::read_dir(&dir).map_or(true, |mut files| files.next().is_some()) {
        return base.join("OhMyGame Engine");
    }
    dir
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
    if !elevated() && omg.is_file() {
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

/// Waits for the engine to release its files. Access errors and timeouts leave the install alone.
pub fn wait_for(pid: u32, limit: Duration) -> bool {
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(process) => {
                let stopped = WaitForSingleObject(process, limit.as_millis() as u32) == WAIT_OBJECT_0;
                let _ = CloseHandle(process);
                stopped
            }
            Err(error) => error.code() == windows::core::HRESULT::from_win32(ERROR_INVALID_PARAMETER.0),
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
    let current = optional(key.get_raw_value("Path"))?;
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
    broadcast_environment();
    Ok(())
}

fn broadcast_environment() {
    let environment = HSTRING::from("Environment");
    unsafe {
        SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, WPARAM(0), LPARAM(environment.as_ptr() as isize), SMTO_ABORTIFHUNG, 2000, None);
    }
}

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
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

// compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Moves the old script install off the user's PATH.
fn retire_script_path(options: &Options) {
    if elevated() || options.scope != Scope::User || !options.path {
        return;
    }
    let Some(local) = std::env::var_os("LOCALAPPDATA") else { return };
    let old = PathBuf::from(local).join("omg");
    if is_package(&old) && !matches_dir(&old, &options.dir) {
        let _ = set_path(Scope::User, &old.join("bin"), false);
    }
}

// compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Tells users when an Electron install is still present.
const ELECTRON_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\02bcc9af-3963-57aa-9c5c-41dea4f96551";

pub fn electron_version() -> Option<String> {
    [Scope::User, Scope::Machine].into_iter().find_map(|scope| {
        let key = hive(scope).open_subkey_with_flags(ELECTRON_KEY, KEY_READ).ok()?;
        key.get_value("DisplayVersion").ok()
    })
}

/// Where a failed activation can put the Windows entries back.
struct Registration {
    links: [(PathBuf, Option<Vec<u8>>); 2],
    path: Option<RegValue<'static>>,
    values: Option<Vec<(String, RegValue<'static>)>>,
}

impl Registration {
    fn read(scope: Scope) -> io::Result<Self> {
        let start = programs(scope).join(SHORTCUT);
        let desktop = desktop(scope).join(SHORTCUT);
        let values = optional(hive(scope).open_subkey(UNINSTALL_KEY))?
            .map(|key| key.enum_values().collect::<io::Result<_>>())
            .transpose()?;
        Ok(Self {
            links: [(start.clone(), optional(fs::read(start))?), (desktop.clone(), optional(fs::read(desktop))?)],
            path: optional(environment(scope)?.get_raw_value("Path"))?,
            values,
        })
    }

    fn apply(&self, options: &Options, version: &str) -> Result<(), Failure> {
        let app = options.dir.join(DESKTOP_APP);
        for (index, (link, _)) in self.links.iter().enumerate() {
            if index == 0 || options.desktop {
                shortcut(link, &app).map_err(|error| Failure::Io(error.message()))?;
            } else {
                optional(fs::remove_file(link))?;
            }
        }
        set_path(options.scope, &options.dir.join("bin"), options.path)?;
        register(options, version)?;
        Ok(())
    }

    fn restore(self, scope: Scope) -> io::Result<()> {
        let restore_values = || -> io::Result<()> {
            let registry = hive(scope);
            optional(registry.delete_subkey_all(UNINSTALL_KEY))?;
            if let Some(values) = self.values {
                let (key, _) = registry.create_subkey(UNINSTALL_KEY)?;
                for (name, value) in values {
                    key.set_raw_value(name, &value)?;
                }
            }
            Ok(())
        };
        let restore_path = || -> io::Result<()> {
            let key = environment(scope)?;
            if let Some(value) = self.path {
                key.set_raw_value("Path", &value)?;
            } else {
                optional(key.delete_value("Path"))?;
            }
            broadcast_environment();
            Ok(())
        };
        let mut result = restore_values().and(restore_path());
        for (link, bytes) in self.links {
            let restored = match bytes {
                Some(bytes) => fs::write(link, bytes),
                None => optional(fs::remove_file(link)).map(|_| ()),
            };
            result = result.and(restored);
        }
        result
    }
}

fn other_scope(scope: Scope) -> Scope {
    match scope {
        Scope::User => Scope::Machine,
        Scope::Machine => Scope::User,
    }
}

fn overlap(one: &Path, other: &Path) -> bool {
    let (one, other) = (real(one), real(other));
    same_dir(&one.to_string_lossy(), &other) || inside(&one, &other) || inside(&other, &one)
}

/// Conflicting registrations and unknown contents must be resolved before we move any files.
pub fn validate_target(options: &Options) -> Result<(), Failure> {
    let dir = &options.dir;
    if !dir.is_absolute() || dir.file_name().is_none() {
        return Err(Failure::Io(format!("{} is not an install folder", dir.display())));
    }
    let current = installed(options.scope)?;
    if let Some(current) = &current {
        if !matches_dir(&current.dir, dir) {
            return Err(Failure::ExistingInstall(current.dir.display().to_string()));
        }
    }
    if installed(other_scope(options.scope))?.is_some_and(|current| overlap(&current.dir, dir)) {
        return Err(Failure::ExistingInstall(dir.display().to_string()));
    }
    if dir.exists() && (current.is_none() || !is_package(dir)) && fs::read_dir(dir)?.next().is_some() {
        return Err(Failure::NotEmpty(dir.display().to_string()));
    }
    Ok(())
}

/// Each swap owns a private same-volume directory. A failed rollback keeps the backup for recovery.
fn activate(dir: &Path, work: tempfile::TempDir, integrate: impl FnOnce() -> Result<(), Failure>) -> Result<(), Failure> {
    let backup = work.path().join("previous");
    let staged = work.path().join("package");
    let had_install = dir.exists();
    if had_install {
        stop(dir);
        rename_patiently(dir, &backup).map_err(|error| Failure::InUse(error.to_string()))?;
    }
    let mut swapped = false;
    let result = rename_patiently(&staged, dir).map_err(Failure::from).and_then(|()| {
        swapped = true;
        integrate()
    });
    if let Err(failure) = result {
        let restore = (|| {
            if swapped {
                rename_patiently(dir, &staged)?;
            }
            if had_install {
                rename_patiently(&backup, dir)?;
            }
            Ok::<_, io::Error>(())
        })();
        return match restore {
            Ok(()) => Err(failure),
            Err(error) => Err(Failure::Io(format!("{failure:?}. Could not restore the previous installation: {error}. Files are in {}.", work.keep().display()))),
        };
    }
    Ok(())
}

/// Installs, or upgrades in place. Stage the entire package before changing the current installation.
pub fn install(exe: &Path, payload: &Payload, options: &Options, mut progress: impl FnMut(&str, f64) + Send + Clone + 'static) -> Result<(), Failure> {
    let options = &Options { dir: real(&options.dir), ..options.clone() };
    let dir = &options.dir;
    progress("prepare", 0.0);
    validate_target(options)?;
    let parent = dir.parent().expect("validated install directory");
    fs::create_dir_all(parent)?;
    let work = tempfile::Builder::new().prefix(".ohmygame-setup-").tempdir_in(parent)?;
    let staged = work.path().join("package");
    fs::create_dir(&staged)?;

    let mut unpacking = progress.clone();
    payload::unpack(exe, payload, &staged, move |done| unpacking("unpack", 0.02 + done * 0.88))?;
    let version = fs::read_to_string(staged.join(r"lib\omg\VERSION"))?;
    if version.trim() != payload.meta.version || !staged.join(DESKTOP_APP).is_file() || !staged.join(r"bin\omg.exe").is_file() {
        return Err(Failure::Io("The installer package is incomplete.".into()));
    }
    payload::write_program(exe, payload, &staged.join(UNINSTALLER))?;
    let registration = Registration::read(options.scope)?;

    validate_target(options)?;
    progress("swap", 0.91);
    activate(dir, work, || {
        progress("shortcuts", 0.95);
        if let Err(failure) = registration.apply(options, &payload.meta.version) {
            return match registration.restore(options.scope) {
                Ok(()) => Err(failure),
                Err(error) => Err(Failure::Io(format!("{failure:?}. Could not restore Windows registration: {error}"))),
            };
        }
        Ok(())
    })?;
    retire_script_path(options);
    progress("done", 1.0);
    Ok(())
}

/// Uninstalls what `installed` says, and ~\.ohmygame too if asked. Games are never touched.
pub fn uninstall(installed: &Installed, remove_data: bool, mut progress: impl FnMut(&str, f64)) -> Result<(), Failure> {
    progress("prepare", 0.0);
    if self::installed(other_scope(installed.scope))?.is_some_and(|current| overlap(&current.dir, &installed.dir)) {
        return Err(Failure::ExistingInstall(installed.dir.display().to_string()));
    }
    progress("remove", 0.3);
    if is_package(&installed.dir) {
        stop(&installed.dir);
        move_self_out(&installed.dir)?;
        remove_patiently(&installed.dir).map_err(|error| Failure::InUse(error.to_string()))?;
    }
    optional(fs::remove_file(programs(installed.scope).join(SHORTCUT)))?;
    optional(fs::remove_file(desktop(installed.scope).join(SHORTCUT)))?;
    set_path(installed.scope, &installed.dir.join("bin"), false)?;
    optional(hive(installed.scope).delete_subkey_all(UNINSTALL_KEY))?;
    if remove_data {
        progress("data", 0.8);
        remove_user_data()?;
    }
    progress("done", 1.0);
    Ok(())
}

pub fn remove_user_data() -> Result<(), Failure> {
    remove_patiently(&data_dir())?;
    Ok(())
}

/// Opens the desktop app, as you and not as the administrator this may be running as.
pub fn launch(dir: &Path) {
    let app = dir.join(DESKTOP_APP);
    let _ = if elevated() {
        use windows::Win32::UI::Shell::FOLDERID_Windows;
        let windows = known_folder(&FOLDERID_Windows, KNOWN_FOLDER_FLAG(0));
        Command::new(windows.join("explorer.exe")).current_dir(windows).arg(&app).spawn()
    } else {
        Command::new(&app).current_dir(dir).spawn()
    };
}

/// Where uninstall.exe went when it moved out of the folder it was deleting.
static MOVED: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Windows won't delete a running program but will rename it: uninstall.exe moves beside the folder (the same disk)
/// so the folder can go, and `forget_self` deletes it once it has exited. Running it from there, rather than from a
/// copy in the temp folder, keeps its exit code the uninstall's, as winget needs.
fn move_self_out(dir: &Path) -> io::Result<()> {
    let exe = std::env::current_exe()?;
    if inside(&real(&exe), &real(dir)) {
        let work = tempfile::Builder::new().prefix(".ohmygame-uninstall-").tempdir_in(dir.parent().expect("registered install directory"))?;
        fs::rename(exe, work.path().join(UNINSTALLER))?;
        *MOVED.lock().unwrap() = Some(work.keep());
    }
    Ok(())
}

/// Deletes uninstall.exe, moved by `move_self_out`, a moment after this process has exited.
pub fn forget_self() {
    if let Some(moved) = MOVED.lock().unwrap().take() {
        use windows::Win32::UI::Shell::FOLDERID_System;
        let system = known_folder(&FOLDERID_System, KNOWN_FOLDER_FLAG(0));
        let _ = Command::new(system.join("cmd.exe"))
            .current_dir(&system)
            .env("OHMYGAME_UNINSTALL_WORK", moved)
            .raw_arg(r#"/d /v:off /c ".\ping.exe -n 3 127.0.0.1 >nul & del /q "%OHMYGAME_UNINSTALL_WORK%\uninstall.exe" & rd "%OHMYGAME_UNINSTALL_WORK%""#)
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
pub fn run_elevated(arguments: &str, wait: bool, started: impl FnOnce()) -> Option<u32> {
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
        if info.hProcess.is_invalid() {
            return None;
        }
        started();
        let mut code = 0;
        let result = if wait {
            WaitForSingleObject(info.hProcess, INFINITE);
            GetExitCodeProcess(info.hProcess, &mut code).ok().map(|()| code)
        } else {
            Some(0)
        };
        let _ = CloseHandle(info.hProcess);
        result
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
    fn activation_restores_the_previous_files_and_preserves_sibling_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join(NAME);
        fs::create_dir(&root).unwrap();
        fs::write(root.join("version"), "old").unwrap();
        for name in ["OhMyGame.installing", "OhMyGame.old"] {
            let sibling = dir.path().join(name);
            fs::create_dir(&sibling).unwrap();
            fs::write(sibling.join("keep"), "someone else's files").unwrap();
        }

        for should_fail in [true, false] {
            let work = tempfile::tempdir_in(dir.path()).unwrap();
            let staged = work.path().join("package");
            fs::create_dir(&staged).unwrap();
            fs::write(staged.join("version"), "new").unwrap();
            let result = activate(&root, work, || {
                assert_eq!(fs::read_to_string(root.join("version")).unwrap(), "new");
                if should_fail {
                    Err(Failure::Io("registration failed".into()))
                } else {
                    Ok(())
                }
            });
            assert_eq!(result.is_err(), should_fail);
            assert_eq!(fs::read_to_string(root.join("version")).unwrap(), if should_fail { "old" } else { "new" });
        }
        for name in ["OhMyGame.installing", "OhMyGame.old"] {
            assert_eq!(fs::read_to_string(dir.path().join(name).join("keep")).unwrap(), "someone else's files");
        }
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
