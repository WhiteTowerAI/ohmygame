fn main() {
    // The page's commands for the game's own view (src/game_view.rs), a standalone game window and a terminal (src/main.rs);
    // capabilities/main.json allows them.
    let commands = &[
        "game_place",
        "game_remove",
        "game_post",
        "game_tell",
        "game_capture",
        "game_fullscreen",
        "game_window",
        "open_window",
        "set_window_info",
        "open_terminal",
        "pick_folder",
        "pick_folders",
        "set_appearance",
        "set_app_icon",
        "set_zoom",
        "focus_window",
        "notify_run",
        "notification_permission",
        "open_notification_settings",
        "set_badge",
        "request_attention",
        "read_clipboard_files",
        "relaunch_desktop",
        "install_cli",
        "ensure_engine",
        "set_menu_language",
    ];
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands))).expect("the desktop shell's build");
}
