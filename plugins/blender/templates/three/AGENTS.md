# A three.js game with a Blender model

The hero is `models/hero.blend`, a Blender file; the game loads `models/hero.glb`, exported from it (`game.js`).
Change the model in Blender (`omg blender open models/hero.blend` opens it for the person) or with a Python script
(`omg blender script <file>.py --file models/hero.blend`, saving with `bpy.ops.wm.save_as_mainfile()`), then run
`omg blender export models/hero.blend` to write the `.glb` again. Don't edit the `.glb`: the next export replaces it.

- **Animations**: the `.glb` has the clips `Idle` and `Walk` (actions on the `Hero` object, each in its own NLA
  track, which is how glTF exports more than one). `game.js` plays `Walk` while the hero moves and `Idle`
  otherwise; keep the names or change them there too.
- **Size and facing**: one Blender unit is one unit in the game; the hero is about 1.7 tall with its feet at 0 and
  faces -Y in Blender, which is +Z in three.js.
- **More models**: save them as `.blend` files in `models/`, export each, and load them as `game.js` loads the hero
  (`GLTFLoader` from `three/addons/loaders/GLTFLoader.js`).

Check changes with `omg play` (it reports `score`, `loaded`, `animations`, `moving` and the hero's position).
