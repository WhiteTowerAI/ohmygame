# A Godot game

Godot 4 with GDScript; the Compatibility renderer, so it runs in a browser. Commands, from this folder:

- `omg godot run` runs the main scene headless for 60 frames and lists script and resource errors. Run it after every edit; `--scene res://other.tscn`, `--frames 600`, `--args a b` (read with `OS.get_cmdline_user_args()`).
- For a rendering check in a real window, try `omg godot run --input '{"window":true,"frames":600,"args":["--trace"],"env":{"DC_QUIET":"1"}}'`. The environment overrides apply only to this run.
- `omg play` builds the web export when the project changed (`omg godot export`, into .ohmygame/build/web) and playtests it with screenshots. `omg share publish` shares that build.
- `omg godot open` opens the project in the Godot editor, for the person.
- `omg godot status` says which Godot is used and whether the web export can be made.

Name the game in `project.godot` (`config/name`, also the web page's title). Keep its renderer, the `Web` preset in `export_presets.cfg`, and `.uid` files. The web build has no threads and no GDExtension. Edit `.tscn` files carefully (resource ids, `load_steps`); new scenes are often simpler made from code. Leave `.godot/` alone: Godot rebuilds it.
