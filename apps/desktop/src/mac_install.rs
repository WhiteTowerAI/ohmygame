//! The self-contained macOS app owns its bundled CLI and can link `omg` / `ohmygame` into `~/.local/bin` or relaunch
//! itself from its own volume after an engine-driven update replaces the bundle.
use std::fs;
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static RESTART: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Relaunches the updated bundle at the exact path this process came from (including external APFS volumes).
pub fn restart_on_exit(app: &AppHandle) {
    let Some(exe) = RESTART.lock().expect("restart lock").take() else {
        return;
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

/// Whether a mismatched running engine is an idle, orphaned or same-bundle `.app` engine that can be safely stopped
/// so launching a newly dragged `.app` starts the updated bundled engine cleanly.
fn can_auto_stop_engine(status: &serde_json::Value, bundled_node: &Path, bundled_version: &str) -> bool {
    if status["jobsRunning"].as_u64() != Some(0) || status["processesRunning"].as_u64().unwrap_or(0) != 0 {
        return false;
    }
    let Some(runtime) = status["desktopRuntime"].as_str().filter(|path| !path.is_empty()) else {
        return false;
    };
    let runtime_path = Path::new(runtime);
    let version_differs = status["engineVersion"].as_str().is_some_and(|running| running != bundled_version);
    !runtime_path.exists() || (version_differs && same_real_path(runtime_path, bundled_node))
}

/// A checkout or an earlier archive install can still be running against the same `OMG_HOME`.
pub fn check_engine() -> Result<(), String> {
    // Respect explicit developer/test overrides (`OMG_BIN`).
    if std::env::var_os("OMG_BIN").is_some_and(|value| !value.is_empty()) {
        return Ok(());
    }
    let Some(cli) = bundled_cli() else {
        return Ok(());
    };
    let status = super::run_omg(&["status"])?;
    let node = cli.with_file_name("node");
    let version_path = cli
        .parent()
        .and_then(|macos| macos.parent())
        .map(|contents| contents.join("Resources/omg/VERSION"))
        .ok_or_else(|| "Could not locate OhMyGame's bundled version.".to_owned())?;
    let version = fs::read_to_string(version_path).map_err(|err| err.to_string())?;
    let bundled_version = version.trim();
    if status["desktopRuntime"]
        .as_str()
        .is_some_and(|runtime| same_real_path(Path::new(runtime), &node))
        && status["engineVersion"].as_str() == Some(bundled_version)
    {
        return Ok(());
    }
    if can_auto_stop_engine(&status, &node, bundled_version) && super::run_omg(&["stop", "--no-start"]).is_ok() {
        return Ok(());
    }
    Err(if super::chinese() {
        "另一个 OhMyGame 正在使用这个数据目录。请在旧版退出应用，运行旧版 omg stop，再重新打开此应用。"
    } else {
        "Another OhMyGame is using these settings. Quit the other app, run its omg stop command, then reopen this app."
    }
    .to_owned())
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

/// Links both `omg` and `ohmygame` in `bin_dir` to `cli`, replacing stale OhMyGame symlinks without touching unrelated
/// commands (`docs/decisions.md`).
pub fn install_cli_links(bin_dir: &Path, cli: &Path) -> Result<InstallCliOutcome, std::io::Error> {
    fs::create_dir_all(bin_dir)?;
    let mut outcome = InstallCliOutcome::default();
    for name in ["omg", "ohmygame"] {
        let link = bin_dir.join(name);
        match fs::symlink_metadata(&link) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&link)?;
                let resolved = if target.is_absolute() { target } else { bin_dir.join(&target) };
                if same_real_path(&resolved, cli) {
                    outcome.linked.push(name);
                    continue;
                }
                if !is_ohmygame_link(&resolved) {
                    outcome.skipped.push(name);
                    continue;
                }
                fs::remove_file(&link)?;
                symlink(cli, &link)?;
                outcome.linked.push(name);
            }
            Ok(_) => {
                // Regular file or directory owned by someone else: leave it alone.
                outcome.skipped.push(name);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                symlink(cli, &link)?;
                outcome.linked.push(name);
            }
            Err(err) => return Err(err),
        }
    }
    Ok(outcome)
}

pub fn install_cli(app: &AppHandle) {
    let zh = super::chinese();
    let Some(cli) = bundled_cli() else { return };
    let result = app
        .path()
        .home_dir()
        .map_err(std::io::Error::other)
        .and_then(|home| install_cli_links(&home.join(".local/bin"), &cli));
    let message = match result {
        Ok(outcome) if outcome.skipped.is_empty() && zh => {
            "已在 ~/.local/bin 安装 omg 和 ohmygame。请确认终端的 PATH 包含该目录。".to_owned()
        }
        Ok(outcome) if outcome.skipped.is_empty() => {
            "Installed omg and ohmygame in ~/.local/bin. Make sure this directory is on your terminal's PATH.".to_owned()
        }
        Ok(outcome) if outcome.linked.is_empty() && zh => format!(
            "未修改 ~/.local/bin：{} 已被其他程序占用。",
            outcome.skipped.join("、")
        ),
        Ok(outcome) if outcome.linked.is_empty() => format!(
            "No links were changed in ~/.local/bin; existing command(s) belong to another tool: {}.",
            outcome.skipped.join(", ")
        ),
        Ok(outcome) if zh => format!(
            "已在 ~/.local/bin 更新命令行链接，保留了其他程序占用的：{}。",
            outcome.skipped.join("、")
        ),
        Ok(outcome) => format!(
            "Updated ~/.local/bin links; left unrelated command(s) untouched: {}.",
            outcome.skipped.join(", ")
        ),
        Err(err) if zh => format!("无法安装 omg 到 ~/.local/bin。请检查权限或处理已有的 omg 命令。\n{err}"),
        Err(err) => format!("Could not install omg in ~/.local/bin. Check permissions or resolve the existing omg command.\n{err}"),
    };
    super::webkit::alert_message("OhMyGame", &message);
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
    fn can_auto_stop_engine_allows_idle_replaced_or_orphaned_bundle_and_refuses_busy_or_live_other() {
        let root = temp_dir("auto-stop");
        let bundled_node = root.join("OhMyGame.app/Contents/MacOS/node");
        let other_node = root.join("Other.app/Contents/MacOS/node");
        let deleted_node = root.join("Deleted.app/Contents/MacOS/node");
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

        // Busy jobs or plugin processes -> must refuse.
        let busy_job = serde_json::json!({
            "desktopRuntime": bundled_node,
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

        // Source checkout or archive install (no desktopRuntime) -> must refuse.
        let checkout = serde_json::json!({
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
        });
        assert!(!can_auto_stop_engine(&checkout, &bundled_node, "0.2.0"));

        // Another live .app at a different existing path -> must refuse.
        let other_live = serde_json::json!({
            "desktopRuntime": other_node,
            "engineVersion": "0.1.0",
            "jobsRunning": 0,
        });
        assert!(!can_auto_stop_engine(&other_live, &bundled_node, "0.2.0"));

        let _ = fs::remove_dir_all(&root);
    }
}
