//! The self-contained macOS app owns its bundled CLI: on startup it quietly keeps `~/.local/bin/{omg,ohmygame}`
//! linked (and repoints any existing OhMyGame links in `/usr/local/bin` when writable), and when asked from the
//! menu or Settings › External agents it links into `/usr/local/bin` (on macOS's default PATH without editing shell
//! dotfiles) and can relaunch itself from its own volume after an engine-driven update replaces the bundle.
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const SYSTEM_BIN_DIR: &str = "/usr/local/bin";
const CLI_NAMES: [&str; 2] = ["omg", "ohmygame"];

static RESTART: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Relaunches the updated bundle at the exact path this process came from (including external APFS volumes).
/// Returns `true` when a relaunch was scheduled (so callers skip exit-time engine stops).
pub fn restart_on_exit(app: &AppHandle) -> bool {
    let Some(exe) = RESTART.lock().expect("restart lock").take() else {
        return false;
    };
    tauri_plugin_single_instance::destroy(app);
    // Relaunch the exact bundle that changed, in its own process group, with the current environment
    // (including an explicit OMG_HOME), dropping LaunchServices `-psn_*` args and inherited stdio.
    let args = std::env::args_os().skip(1).filter(|arg| !arg.to_string_lossy().starts_with("-psn_"));
    if let Err(err) = Command::new(exe)
        .args(args)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        eprintln!("Could not reopen OhMyGame: {err}");
    }
    true
}

/// Schedules a clean relaunch of the current bundle executable and exits this shell so `restart_on_exit` spawns it.
pub fn schedule_relaunch(app: &AppHandle) -> Result<(), String> {
    let exe = bundled_cli()
        .map(|cli| cli.with_file_name("ohmygame-desktop"))
        .or_else(|| std::env::current_exe().ok())
        .filter(|path| path.is_file())
        .ok_or_else(|| "Could not find OhMyGame to reopen.".to_owned())?;
    *RESTART.lock().expect("restart lock") = Some(exe);
    app.exit(0);
    Ok(())
}

/// The `omg` executable bundled inside `OhMyGame.app/Contents/MacOS/omg`, when running from a self-contained app.
pub fn bundled_cli() -> Option<PathBuf> {
    let exe = fs::canonicalize(std::env::current_exe().ok()?).ok()?;
    let bin = exe.parent()?;
    if bin.ends_with("Contents/MacOS") {
        let cli = bin.join("omg");
        if cli.is_file() {
            return Some(cli);
        }
    }
    None
}

fn same_real_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(left), Ok(right)) => left == right,
        _ => a == b,
    }
}

/// Whether a mismatched running engine is an idle `.app`-bundled engine that can be safely stopped
/// so launching this `.app` starts its own bundled engine cleanly.
/// `tauri_plugin_single_instance` ensures no other `OhMyGame.app` desktop shell is running on the same `OMG_HOME`,
/// so any running `.app` engine here is a lingering background daemon (from an upgraded, moved, or earlier bundle).
fn can_auto_stop_engine(status: &serde_json::Value, bundled_node: &Path, bundled_version: &str) -> bool {
    if status["jobsRunning"].as_u64() != Some(0) || status["processesRunning"].as_u64().unwrap_or(0) != 0 {
        return false;
    }
    let Some(runtime) = status["desktopRuntime"].as_str().filter(|path| !path.is_empty()) else {
        return false;
    };
    let same_bundle = same_real_path(Path::new(runtime), bundled_node);
    let version_differs = status["engineVersion"].as_str().is_some_and(|running| running != bundled_version);
    !same_bundle || version_differs
}

fn conflict_message(status: &serde_json::Value, zh: bool) -> String {
    let jobs = status["jobsRunning"].as_u64().unwrap_or(0);
    let procs = status["processesRunning"].as_u64().unwrap_or(0);
    let has_bundle = status["desktopRuntime"].as_str().is_some_and(|path| !path.is_empty());
    if jobs > 0 || procs > 0 {
        if zh {
            "另一个 OhMyGame 引擎正在此数据目录执行任务。可等待任务完成后重试，或直接停止旧引擎并启动当前应用。"
        } else {
            "Another OhMyGame engine still has active work running in this data folder. Wait for it to finish and try again, or stop it to launch this app."
        }
    } else if !has_bundle {
        if zh {
            "另一个 OhMyGame 引擎（如命令行或开发版实例）正在使用此数据目录。可直接停止它并启动当前应用，或在另一端停止后重试。"
        } else {
            "Another OhMyGame engine (such as a CLI or dev instance) is using this data folder. Stop it to launch this app, or stop it there and try again."
        }
    } else if zh {
        "另一个 OhMyGame 引擎正在使用此数据目录，且未能自动停止。请点击下方按钮停止旧引擎并启动，或稍后重试。"
    } else {
        "Another OhMyGame engine is using this data folder and could not be stopped automatically. Stop it to launch this app, or try again."
    }
    .to_owned()
}

/// Ensures this bundle doesn't silently attach to an engine from another `.app`, version, or checkout on the same `OMG_HOME`.
pub fn check_engine() -> Result<(), super::StartupError> {
    // Respect explicit developer/test overrides (`OMG_BIN`).
    if std::env::var_os("OMG_BIN").is_some_and(|value| !value.is_empty()) {
        return Ok(());
    }
    let Some(cli) = bundled_cli() else {
        return Ok(());
    };
    // Fast cold-start path: when neither endpoint nor lock file exists, no other engine can be running,
    // so let the upcoming `omg open --no-browser` start this bundle's engine in a single CLI invocation.
    let lock_exists = if let Some(home) = super::window_state::omg_home() {
        let endpoint = home.join("run/endpoint.json").is_file();
        let lock = home.join("run/engine.lock").exists();
        if !endpoint && !lock {
            return Ok(());
        }
        lock
    } else {
        true
    };
    // Probe without auto-starting first; if a lock exists (mid-boot peer), fall back to `status` so we still check it.
    let status = match super::run_omg(&["status", "--no-start"]) {
        Ok(status) => status,
        Err(_) if !lock_exists => return Ok(()),
        Err(_) => super::run_omg(&["status"]).map_err(super::StartupError::other)?,
    };
    let resources = cli
        .parent()
        .and_then(|macos| macos.parent())
        .map(|contents| contents.join("Resources/omg"))
        .ok_or_else(|| super::StartupError::other("Could not locate OhMyGame's bundled version."))?;
    let node = resources.join("node");
    let version_path = resources.join("VERSION");
    let version = fs::read_to_string(version_path).map_err(|err| super::StartupError::other(err.to_string()))?;
    let bundled_version = version.trim();
    if status["desktopRuntime"]
        .as_str()
        .is_some_and(|runtime| same_real_path(Path::new(runtime), &node))
        && status["engineVersion"].as_str() == Some(bundled_version)
    {
        return Ok(());
    }
    if can_auto_stop_engine(&status, &node, bundled_version)
        && (super::stop_engine_for_maintenance() || super::run_omg(&["status", "--no-start"]).is_err())
    {
        return Ok(());
    }
    Err(super::StartupError::engine_conflict(conflict_message(&status, super::preferred_chinese())))
}

/// True when `cli` lives inside a transient macOS mount that disappears after eject or relaunch:
/// Gatekeeper AppTranslocation or a mounted OhMyGame DMG (with its `Applications` drop symlink).
/// Writable external APFS volumes (e.g. `/Volumes/MySSD/OhMyGame.app`) return false.
pub fn is_transient_app_path(cli: &Path) -> bool {
    is_transient_app_path_in(cli, Path::new("/Volumes"))
}

fn is_transient_app_path_in(cli: &Path, volumes_root: &Path) -> bool {
    if cli.components().any(|component| component.as_os_str() == "AppTranslocation") {
        return true;
    }
    let Some(bundle_parent) = cli
        .parent() // MacOS
        .and_then(|macos| macos.parent()) // Contents
        .and_then(|contents| contents.parent()) // OhMyGame.app
        .and_then(|app| app.parent())
    else {
        return false;
    };
    bundle_parent.starts_with(volumes_root)
        && fs::symlink_metadata(bundle_parent.join("Applications")).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// True when a resolved symlink target clearly belongs to an OhMyGame installation (safe to repoint).
fn is_ohmygame_link(resolved: &Path) -> bool {
    resolved.ends_with("OhMyGame.app/Contents/MacOS/omg") || resolved.ends_with("omg/bin/omg")
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct InstallCliOutcome {
    pub linked: Vec<&'static str>,
    pub skipped: Vec<&'static str>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct LinkPlan {
    already_linked: Vec<&'static str>,
    to_link: Vec<&'static str>,
    skipped: Vec<&'static str>,
}

/// Classifies `omg` and `ohmygame` in `bin_dir` without mutating the filesystem.
fn plan_cli_links(bin_dir: &Path, cli: &Path) -> Result<LinkPlan, std::io::Error> {
    let mut plan = LinkPlan::default();
    for name in CLI_NAMES {
        let link = bin_dir.join(name);
        match fs::symlink_metadata(&link) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&link)?;
                let resolved = if target.is_absolute() { target } else { bin_dir.join(&target) };
                if same_real_path(&resolved, cli) {
                    plan.already_linked.push(name);
                } else if is_ohmygame_link(&resolved) {
                    plan.to_link.push(name);
                } else {
                    plan.skipped.push(name);
                }
            }
            Ok(_) => {
                // Regular file or directory owned by someone else: leave it alone.
                plan.skipped.push(name);
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                plan.to_link.push(name);
            }
            Err(err) => return Err(err),
        }
    }
    Ok(plan)
}

/// Applies `plan.to_link` into `bin_dir`, replacing any existing symlinks that `plan_cli_links` approved.
fn apply_link_plan(bin_dir: &Path, cli: &Path, plan: &LinkPlan) -> Result<InstallCliOutcome, std::io::Error> {
    if !plan.to_link.is_empty() {
        fs::create_dir_all(bin_dir)?;
    }
    let mut linked = plan.already_linked.clone();
    for &name in &plan.to_link {
        let link = bin_dir.join(name);
        if fs::symlink_metadata(&link).is_ok() {
            fs::remove_file(&link)?;
        }
        symlink(cli, &link)?;
        linked.push(name);
    }
    Ok(InstallCliOutcome { linked, skipped: plan.skipped.clone() })
}

/// Links both `omg` and `ohmygame` in `bin_dir` to `cli`, replacing stale OhMyGame symlinks without touching unrelated
/// commands (`docs/decisions.md`).
pub fn install_cli_links(bin_dir: &Path, cli: &Path) -> Result<InstallCliOutcome, std::io::Error> {
    let plan = plan_cli_links(bin_dir, cli)?;
    apply_link_plan(bin_dir, cli, &plan)
}

/// Repoints any *existing* OhMyGame symlinks in `bin_dir` without creating new links or touching foreign commands.
/// Used on startup to keep previously installed `/usr/local/bin` links fresh if the app moved and `/usr/local/bin` is writable.
fn repoint_existing_cli_links(bin_dir: &Path, cli: &Path) -> Result<Vec<&'static str>, std::io::Error> {
    let plan = plan_cli_links(bin_dir, cli)?;
    let mut updated = Vec::new();
    for name in plan.to_link {
        let link = bin_dir.join(name);
        if fs::symlink_metadata(&link).is_err() {
            continue;
        }
        fs::remove_file(&link)?;
        symlink(cli, &link)?;
        updated.push(name);
    }
    Ok(updated)
}

/// Silently ensures `~/.local/bin/{omg,ohmygame}` points at this `.app` on launch (zero prompts, zero dotfile edits),
/// and refreshes any writable existing OhMyGame links in `/usr/local/bin`. Skipped for smoke/test/custom-home runs and
/// transient DMG or AppTranslocation mounts.
pub fn auto_link_cli(app: &AppHandle) {
    if super::smoke()
        || super::own_home().is_some()
        || std::env::var_os("OMG_BIN").is_some_and(|value| !value.is_empty())
    {
        return;
    }
    let Some(cli) = bundled_cli() else { return };
    if is_transient_app_path(&cli) {
        return;
    }
    if let Ok(home) = app.path().home_dir() {
        let _ = install_cli_links(&home.join(".local/bin"), &cli);
    }
    let _ = repoint_existing_cli_links(Path::new(SYSTEM_BIN_DIR), &cli);
}

fn shell_quote(value: &str) -> Result<String, String> {
    if value.chars().any(|ch| ch == '\0' || ch == '\r' || ch == '\n') {
        return Err("CLI path contains unsupported control characters.".to_owned());
    }
    Ok(format!("'{}'", value.replace('\'', r"'\''")))
}

fn escape_applescript_string(value: &str) -> String {
    value.replace('\\', r"\\").replace('"', r#"\""#)
}

/// Builds a minimal POSIX shell snippet that links only allowlisted CLI aliases (`omg`, `ohmygame`) into `bin_dir`,
/// refusing to overwrite any existing non-symlink file as defense in depth.
fn build_privileged_link_script(bin_dir: &Path, cli: &Path, names: &[&str]) -> Result<String, String> {
    let dir_str = bin_dir.to_str().ok_or_else(|| "Target bin path is not valid UTF-8.".to_owned())?;
    let cli_str = cli.to_str().ok_or_else(|| "OhMyGame CLI path is not valid UTF-8.".to_owned())?;
    let quoted_dir = shell_quote(dir_str)?;
    let quoted_cli = shell_quote(cli_str)?;
    let mut parts = vec![format!("mkdir -p {quoted_dir}")];
    for &name in names {
        if !CLI_NAMES.contains(&name) {
            return Err(format!("Unsupported CLI alias: {name}"));
        }
        let dst = bin_dir.join(name);
        let dst_str = dst.to_str().ok_or_else(|| "Target link path is not valid UTF-8.".to_owned())?;
        let quoted_dst = shell_quote(dst_str)?;
        parts.push(format!("([ ! -e {quoted_dst} ] || [ -L {quoted_dst} ]) && ln -sfn {quoted_cli} {quoted_dst}"));
    }
    Ok(parts.join(" && "))
}

enum PrivilegedError {
    Cancelled,
    Failed(String),
}

fn run_privileged_shell(script: &str) -> Result<(), PrivilegedError> {
    let escaped = escape_applescript_string(script);
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", &format!(r#"do shell script "{escaped}" with administrator privileges"#)])
        .output()
        .map_err(|err| PrivilegedError::Failed(err.to_string()))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let lower = stderr.to_lowercase();
    if stderr.contains("-128") || lower.contains("user canceled") || lower.contains("user cancelled") {
        return Err(PrivilegedError::Cancelled);
    }
    Err(PrivilegedError::Failed(if stderr.is_empty() { "Administrator authorization failed.".to_owned() } else { stderr }))
}

struct InstallCliReport {
    status: &'static str,
    message: String,
}

fn outcome_report(linked: &[&'static str], skipped: &[&'static str], zh: bool) -> InstallCliReport {
    let (status, message) = if skipped.is_empty() {
        let msg = if zh {
            "已在 /usr/local/bin 安装 omg 和 ohmygame，现在可以直接在终端使用。"
        } else {
            "Installed omg and ohmygame in /usr/local/bin. You can run omg in any terminal now."
        };
        ("installed", msg.to_owned())
    } else if linked.is_empty() {
        let msg = if zh {
            format!("未修改 /usr/local/bin：{} 已被其他程序占用。", skipped.join("、"))
        } else {
            format!("No links were changed in /usr/local/bin; existing command(s) belong to another tool: {}.", skipped.join(", "))
        };
        ("skipped", msg)
    } else {
        let msg = if zh {
            format!("已在 /usr/local/bin 更新命令行链接，保留了其他程序占用的：{}。", skipped.join("、"))
        } else {
            format!("Updated /usr/local/bin links; left unrelated command(s) untouched: {}.", skipped.join(", "))
        };
        ("partial", msg)
    };
    InstallCliReport { status, message }
}

fn notify_cli_changed(app: &AppHandle) {
    for (label, webview) in app.webviews() {
        if label == super::MAIN || label.starts_with("page-") {
            let _ = webview.eval("dispatchEvent(new Event('omg-cli-changed'))");
        }
    }
}

/// Links `omg` and `ohmygame` into `/usr/local/bin` (on macOS's default PATH without modifying shell dotfiles),
/// prompting for macOS administrator privileges only when `/usr/local/bin` is not directly writable.
fn install_cli_system(app: &AppHandle, zh: bool) -> Result<InstallCliReport, String> {
    let Some(cli) = bundled_cli() else {
        return Err(if zh { "当前不是打包后的 macOS 应用，无法安装内置 omg 命令。" } else { "Not running from a packaged OhMyGame.app bundle." }.to_owned());
    };
    if is_transient_app_path(&cli) {
        return Ok(InstallCliReport {
            status: "transient",
            message: if zh {
                "请先将 OhMyGame.app 拖到「应用程序」文件夹（或可写外置盘）再安装 omg 命令。"
            } else {
                "Move OhMyGame.app to Applications (or a writable drive) before installing the omg command."
            }
            .to_owned(),
        });
    }
    // Keep ~/.local/bin in sync so an older symlink there never shadows /usr/local/bin, and so users who cancel
    // elevation still have ~/.local/bin ready if they add it to PATH.
    if let Ok(home) = app.path().home_dir() {
        let _ = install_cli_links(&home.join(".local/bin"), &cli);
    }
    let system_bin = Path::new(SYSTEM_BIN_DIR);
    let plan = plan_cli_links(system_bin, &cli).map_err(|err| err.to_string())?;
    let report = if plan.to_link.is_empty() {
        outcome_report(&plan.already_linked, &plan.skipped, zh)
    } else {
        match apply_link_plan(system_bin, &cli, &plan) {
            Ok(outcome) => outcome_report(&outcome.linked, &outcome.skipped, zh),
            Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                let script = build_privileged_link_script(system_bin, &cli, &plan.to_link)?;
                match run_privileged_shell(&script) {
                    Ok(()) => {
                        let mut linked = plan.already_linked;
                        linked.extend(plan.to_link);
                        outcome_report(&linked, &plan.skipped, zh)
                    }
                    Err(PrivilegedError::Cancelled) => InstallCliReport {
                        status: "cancelled",
                        message: if zh {
                            "已取消授权。你可以重试，或在终端手动创建链接。"
                        } else {
                            "Authorization cancelled. You can retry or link omg manually in a terminal."
                        }
                        .to_owned(),
                    },
                    Err(PrivilegedError::Failed(detail)) => {
                        return Err(if zh {
                            format!("无法安装 omg 到 /usr/local/bin。\n{detail}")
                        } else {
                            format!("Could not install omg in /usr/local/bin.\n{detail}")
                        });
                    }
                }
            }
            Err(err) => {
                return Err(if zh {
                    format!("无法安装 omg 到 /usr/local/bin。\n{err}")
                } else {
                    format!("Could not install omg in /usr/local/bin.\n{err}")
                });
            }
        }
    };
    Ok(report)
}

/// Triggered from the macOS menu bar (`OhMyGame → Install omg Command…`). Runs off the main thread so the
/// macOS authorization prompt never stalls the UI, then shows a native alert on the main thread.
pub fn install_cli(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let zh = super::chinese();
        let message = match install_cli_system(&app, zh) {
            Ok(report) if report.status == "cancelled" => return,
            Ok(report) => {
                if matches!(report.status, "installed" | "partial") {
                    notify_cli_changed(&app);
                }
                report.message
            }
            Err(err) => err,
        };
        let _ = app.run_on_main_thread(move || super::webkit::alert_message("OhMyGame", &message));
    });
}

/// Tauri command invoked from Settings › External agents to install `omg` into `/usr/local/bin`.
pub fn install_cli_command(app: &AppHandle) -> Result<serde_json::Value, String> {
    let report = install_cli_system(app, super::preferred_chinese())?;
    Ok(serde_json::json!({
        "status": report.status,
        "message": report.message,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("omg-mac-install-{tag}-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn install_cli_links_creates_both_aliases_replaces_stale_and_leaves_unrelated() {
        let root = temp_dir("links");
        let bin = root.join("bin");
        let app_cli = root.join("OhMyGame.app/Contents/MacOS/omg");
        fs::create_dir_all(app_cli.parent().unwrap()).unwrap();
        fs::write(&app_cli, "#!/bin/sh\n").unwrap();

        // Fresh install links both omg and ohmygame.
        let fresh = install_cli_links(&bin, &app_cli).unwrap();
        assert_eq!(fresh, InstallCliOutcome { linked: vec!["omg", "ohmygame"], skipped: vec![] });
        assert_eq!(fs::read_link(bin.join("omg")).unwrap(), app_cli);
        assert_eq!(fs::read_link(bin.join("ohmygame")).unwrap(), app_cli);

        // Re-running is idempotent, including through a relative symlink to the same CLI.
        let again = install_cli_links(&bin, &app_cli).unwrap();
        assert_eq!(again, InstallCliOutcome { linked: vec!["omg", "ohmygame"], skipped: vec![] });
        fs::remove_file(bin.join("omg")).unwrap();
        symlink(Path::new("../OhMyGame.app/Contents/MacOS/omg"), bin.join("omg")).unwrap();
        let relative = install_cli_links(&bin, &app_cli).unwrap();
        assert_eq!(relative, InstallCliOutcome { linked: vec!["omg", "ohmygame"], skipped: vec![] });
        assert_eq!(fs::read_link(bin.join("omg")).unwrap(), Path::new("../OhMyGame.app/Contents/MacOS/omg"));

        // Older install.sh symlink or previous OhMyGame.app symlink is replaced cleanly without EEXIST.
        let old_cli = root.join("share/omg/bin/omg");
        fs::create_dir_all(old_cli.parent().unwrap()).unwrap();
        fs::write(&old_cli, "#!/bin/sh\n").unwrap();
        fs::remove_file(bin.join("omg")).unwrap();
        fs::remove_file(bin.join("ohmygame")).unwrap();
        symlink(&old_cli, bin.join("omg")).unwrap();
        symlink(root.join("Moved/OhMyGame.app/Contents/MacOS/omg"), bin.join("ohmygame")).unwrap();
        let replaced = install_cli_links(&bin, &app_cli).unwrap();
        assert_eq!(replaced, InstallCliOutcome { linked: vec!["omg", "ohmygame"], skipped: vec![] });
        assert_eq!(fs::read_link(bin.join("omg")).unwrap(), app_cli);
        assert_eq!(fs::read_link(bin.join("ohmygame")).unwrap(), app_cli);

        // An unrelated regular file or relative symlink to another tool is never overwritten.
        fs::remove_file(bin.join("omg")).unwrap();
        fs::write(bin.join("omg"), "other tool").unwrap();
        let other_dir = root.join("other");
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(other_dir.join("omg"), "other").unwrap();
        fs::remove_file(bin.join("ohmygame")).unwrap();
        symlink(Path::new("../other/omg"), bin.join("ohmygame")).unwrap();
        let guarded = install_cli_links(&bin, &app_cli).unwrap();
        assert_eq!(guarded, InstallCliOutcome { linked: vec![], skipped: vec!["omg", "ohmygame"] });
        assert_eq!(fs::read_to_string(bin.join("omg")).unwrap(), "other tool");
        assert_eq!(fs::read_link(bin.join("ohmygame")).unwrap(), Path::new("../other/omg"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn repoint_existing_cli_links_only_updates_existing_ohmygame_symlinks() {
        let root = temp_dir("repoint");
        let bin = root.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let app_cli = root.join("New/OhMyGame.app/Contents/MacOS/omg");
        fs::create_dir_all(app_cli.parent().unwrap()).unwrap();
        fs::write(&app_cli, "#!/bin/sh\n").unwrap();

        // Empty directory: does not create new links.
        assert!(repoint_existing_cli_links(&bin, &app_cli).unwrap().is_empty());
        assert!(!bin.join("omg").exists());

        // Stale OhMyGame link is updated; foreign link is untouched.
        symlink(root.join("Old/OhMyGame.app/Contents/MacOS/omg"), bin.join("omg")).unwrap();
        symlink(root.join("other/tool"), bin.join("ohmygame")).unwrap();
        assert_eq!(repoint_existing_cli_links(&bin, &app_cli).unwrap(), vec!["omg"]);
        assert_eq!(fs::read_link(bin.join("omg")).unwrap(), app_cli);
        assert_eq!(fs::read_link(bin.join("ohmygame")).unwrap(), root.join("other/tool"));

        // Second pass is a no-op once pointing at the same target.
        assert!(repoint_existing_cli_links(&bin, &app_cli).unwrap().is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn transient_app_path_detects_translocation_and_dmg_but_allows_external_drives() {
        let root = temp_dir("transient");
        let volumes = root.join("Volumes");

        // AppTranslocation is always transient.
        let translocated = root.join("AppTranslocation/1234/d/OhMyGame.app/Contents/MacOS/omg");
        assert!(is_transient_app_path_in(&translocated, &volumes));

        // Mounted OhMyGame DMG (has Applications symlink beside the app) is transient.
        let dmg = volumes.join("OhMyGame");
        fs::create_dir_all(dmg.join("OhMyGame.app/Contents/MacOS")).unwrap();
        symlink(Path::new("/Applications"), dmg.join("Applications")).unwrap();
        assert!(is_transient_app_path_in(&dmg.join("OhMyGame.app/Contents/MacOS/omg"), &volumes));

        // Writable external APFS drive without DMG Applications symlink is permanent.
        let ssd = volumes.join("MySSD");
        fs::create_dir_all(ssd.join("OhMyGame.app/Contents/MacOS")).unwrap();
        assert!(!is_transient_app_path_in(&ssd.join("OhMyGame.app/Contents/MacOS/omg"), &volumes));

        // Standard /Applications install is permanent.
        assert!(!is_transient_app_path_in(Path::new("/Applications/OhMyGame.app/Contents/MacOS/omg"), &volumes));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn privileged_link_script_quotes_special_chars_and_validates_inputs() {
        let cli = Path::new(r#"/Volumes/Bob's "SSD" $HOME/OhMyGame.app/Contents/MacOS/omg"#);
        let script = build_privileged_link_script(Path::new("/usr/local/bin"), cli, &["omg", "ohmygame"]).unwrap();
        assert!(script.starts_with("mkdir -p '/usr/local/bin' && "));
        assert!(script.contains(r#"ln -sfn '/Volumes/Bob'\''s "SSD" $HOME/OhMyGame.app/Contents/MacOS/omg' '/usr/local/bin/omg'"#));
        assert!(script.contains("ln -sfn"));
        assert!(script.contains("'/usr/local/bin/ohmygame'"));

        let escaped = escape_applescript_string(&script);
        assert!(escaped.contains(r#"\"SSD\""#));
        assert!(escaped.contains(r#"'\\''"#));

        assert!(build_privileged_link_script(Path::new("/usr/local/bin"), Path::new("/tmp/bad\npath/omg"), &["omg"]).is_err());
        assert!(build_privileged_link_script(Path::new("/usr/local/bin"), Path::new("/Applications/OhMyGame.app/Contents/MacOS/omg"), &["rm"]).is_err());
    }

    #[test]
    fn same_real_path_handles_symlinks() {
        let root = temp_dir("symlink");
        let real = root.join("real-node");
        let alias = root.join("link-node");
        fs::write(&real, "").unwrap();
        symlink(&real, &alias).unwrap();
        assert!(same_real_path(&real, &alias));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn can_auto_stop_engine_allows_idle_mismatched_bundle_and_refuses_busy_or_non_bundle() {
        let root = temp_dir("auto-stop");
        let bundled_node = root.join("OhMyGame.app/Contents/Resources/omg/node");
        let other_node = root.join("Other.app/Contents/Resources/omg/node");
        let deleted_node = root.join("Deleted.app/Contents/Resources/omg/node");
        fs::create_dir_all(bundled_node.parent().unwrap()).unwrap();
        fs::create_dir_all(other_node.parent().unwrap()).unwrap();
        fs::write(&bundled_node, "").unwrap();
        fs::write(&other_node, "").unwrap();

        // In-place DMG drag-upgrade over the same .app with idle older engine -> auto-stop allowed.
        let replaced = serde_json::json!({
            "desktopRuntime": bundled_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
        });
        assert!(can_auto_stop_engine(&replaced, &bundled_node, "0.2.0"));

        // Orphaned engine whose previous .app no longer exists on disk -> auto-stop allowed.
        let orphaned = serde_json::json!({
            "desktopRuntime": deleted_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
            "processesRunning": 0,
        });
        assert!(can_auto_stop_engine(&orphaned, &bundled_node, "0.2.0"));

        // Another .app's idle lingering engine (single_instance guarantees its shell already exited) -> auto-stop allowed.
        let other_idle = serde_json::json!({
            "desktopRuntime": other_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
        });
        assert!(can_auto_stop_engine(&other_idle, &bundled_node, "0.2.0"));

        // Exact same bundle and version -> already matched, do not stop.
        let matched = serde_json::json!({
            "desktopRuntime": bundled_node,
            "engineVersion": "0.2.0",
            "jobsRunning": 0,
        });
        assert!(!can_auto_stop_engine(&matched, &bundled_node, "0.2.0"));

        // Busy jobs or plugin processes -> must refuse.
        let busy_job = serde_json::json!({
            "desktopRuntime": other_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 1,
        });
        assert!(!can_auto_stop_engine(&busy_job, &bundled_node, "0.2.0"));
        let busy_proc = serde_json::json!({
            "desktopRuntime": bundled_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
            "processesRunning": 1,
        });
        assert!(!can_auto_stop_engine(&busy_proc, &bundled_node, "0.2.0"));

        // Source checkout or archive install (no desktopRuntime) -> must refuse auto-stop.
        let checkout = serde_json::json!({
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
        });
        assert!(!can_auto_stop_engine(&checkout, &bundled_node, "0.2.0"));

        // Conflict messages distinguish active work from CLI/dev engines in both locales.
        assert!(conflict_message(&busy_job, false).contains("active work"));
        assert!(conflict_message(&busy_job, true).contains("执行任务"));
        assert!(conflict_message(&checkout, false).contains("CLI or dev"));
        assert!(conflict_message(&checkout, true).contains("命令行或开发版"));
        assert!(conflict_message(&other_idle, false).contains("could not be stopped"));
        assert!(conflict_message(&other_idle, true).contains("未能自动停止"));

        let _ = fs::remove_dir_all(&root);
    }
}
