fn main() {
    // The page's commands for the game's own view (src/game_view.rs) and a community game's window (src/main.rs);
    // capabilities/main.json allows them.
    let commands = &["game_place", "game_remove", "game_post", "game_tell", "game_capture", "game_fullscreen", "community_window"];
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands))).expect("the desktop shell's build");
}
