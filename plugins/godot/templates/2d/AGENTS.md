# A Godot game

Godot 4.3+ with GDScript and the Compatibility renderer (required for browser exports).

- Run `omg godot run` after script, scene, or resource edits: it runs the main scene headless for 60 frames and reports script/resource errors and exit code. Use `--scene res://other.tscn`, `--frames 600`, or repeated `--args a --args b` (read via `OS.get_cmdline_user_args()`).
- For a visible rendering check in a window, run `omg godot run --window --frames 600`.
- `omg play` builds the web export automatically when project files change (`omg godot export` into `.ohmygame/build/web`) and playtests it with screenshots.
- `omg godot open` opens the project in the Godot editor; `omg godot status` checks the Godot binary and web export template availability.
- Only when asked to publish to Community: preview with `omg share publish`, then run with `--yes` after approval.

Name the game in `project.godot` (`config/name`, also the web page title). Keep the Compatibility renderer, the `Web` preset in `export_presets.cfg`, and `.uid` files. Web builds have no threads and no GDExtension. Edit `.tscn` files carefully (`resource_id`, `load_steps`), and leave `.godot/` untouched.
