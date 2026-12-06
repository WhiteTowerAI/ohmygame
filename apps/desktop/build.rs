fn main() {
    // The page's commands for the game's own view (src/game_view.rs); capabilities/main.json allows them.
    let commands = &["game_place", "game_remove", "game_post", "game_tell", "game_capture"];
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands))).expect("the desktop shell's build");
}
