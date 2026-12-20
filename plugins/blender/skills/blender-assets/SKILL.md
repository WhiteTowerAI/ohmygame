---
name: blender-assets
description: Make or change 3D models in Blender with Python, keep the editable .blend, and export .glb models a game loads. Use when a game's models are, or should be, made in Blender.
---

# Blender assets

The Blender plugin runs Blender for you; `omg blender status` says which one it found. Its three.js template (`omg new <folder> --template blender/three`) already loads a model and plays its animations.

- Keep the editable `.blend` in the project and treat the `.glb` as build output: change the `.blend`, then export again.
- For organic characters, creatures, or hero assets, check `omg models 3d` first: generating concept art (`omg gen image`) and image-to-3D (`omg gen 3d`) then importing the `.glb` into Blender for cleanup, rigging, origin/scale alignment, and animations yields far better anatomy than sculpting from raw `bpy` primitives.
- Make or change models with a Python script: `omg blender script <script.py> [--file <model.blend>] [--arg <value>]`. Name objects, meshes, materials and actions explicitly, find shader nodes by type rather than by their (translated) label, and save at the end with `bpy.ops.wm.save_as_mainfile(filepath=...)`.
- Match the game: metres as units, the model's origin where it stands (feet for characters), facing the direction the game expects; glTF turns Blender's Z-up into Y-up itself.
- Use Principled BSDF materials with image textures; bake procedural shading into textures, since glTF can't carry it.
- Export: `omg blender export <model.blend> [--to <folder>] [--name <name>] [--no-animations] [--no-modifiers]`. It says the meshes, triangles, materials and animations it wrote; check those against what you made. Use `--no-modifiers` for models with shape keys, which applied modifiers drop.
- Check in the running game: size against the other models, materials, and every animation clip playing.
- When the person should model by hand, `omg blender open <model.blend>` opens it for them; export again after they save.
