# A three.js game with a Blender model

The hero source is `models/hero.blend`; the game loads `models/hero.glb`, exported from it (`game.js`).
Edit the model in Blender (`omg blender open models/hero.blend`) or with a Python script
(`omg blender script <file>.py --file models/hero.blend`, saving with `bpy.ops.wm.save_as_mainfile(filepath=bpy.data.filepath)`), then run
`omg blender export models/hero.blend` to write the `.glb` again. Don't edit the `.glb`: the next export replaces it.

- **Animations**: the starter `.glb` exports `Idle` and `Walk` (each action on its own NLA track on `Hero`). `game.js` plays `Walk` while moving and `Idle` otherwise; keep those names or update `game.js` to match.
- **Size and facing**: one Blender unit is one unit in the game; the hero is about 1.7 tall with feet at 0 and faces -Y in Blender (+Z in three.js).
- **More models**: save `.blend` files in `models/`, export each to `.glb`, and load with `GLTFLoader` from `three/addons/loaders/GLTFLoader.js`.

Check changes with `omg play --step "hold ArrowRight 1000" --step shot` (reports `score`, `loaded`, `animations`, `moving`, and `player.x`/`player.z`) and inspect the screenshots to confirm the `Walk` animation and rendering.
