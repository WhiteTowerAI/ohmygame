---
name: blender-assets
description: Create or edit 3D models and animations in Blender with Python, keep editable .blend sources, and export .glb assets for the game.
metadata:
  ohmygame-title: Blender Assets
  ohmygame-title-zh-CN: Blender 模型与动画
  ohmygame-description-zh-CN: 使用 Blender 制作或修改 3D 模型与动画，保留可编辑的 .blend 源文件并导出游戏可用的 GLB 资源。
---

# Blender assets

Run `omg blender status` to check the available Blender installation. For a new Three.js + Blender project, `omg new <folder> --template blender/three` sets up a starter that loads a `.glb` and plays its animations.

- Keep editable `.blend` files in the project and treat exported `.glb` files as build output: edit the `.blend`, then re-export.
- If the person asks to start from AI image-to-3D generation, inspect `omg models 3d` first, import the generated `.glb` into Blender, and clean up topology, origin, scale, materials, and rig/animations before re-exporting.
- Edit models with Python: `omg blender script <script.py> [--file <model.blend>] [--arg <value>]` (repeat `--arg` as needed). Name objects, meshes, materials, and actions explicitly, look up shader nodes by type rather than translated labels, and save at the end with `bpy.ops.wm.save_as_mainfile(filepath=...)`.
- Match the game's unit scale, origin (feet at `0` for characters), and forward facing; glTF converts Blender's Z-up to Y-up automatically.
- Use Principled BSDF materials (solid colors or image textures); bake unsupported procedural shading into image textures because glTF cannot carry arbitrary node graphs.
- Export with `omg blender export <model.blend> [--to <folder>] [--name <name>] [--no-animations] [--no-modifiers]` (defaults to the source folder). Check reported meshes, materials, and animations against what you built (note: triangle count is measured from the Blender scene before export). Use `--no-modifiers` for models with shape keys so modifiers do not drop them.
- Verify in the running game: scale relative to other models, materials under game lighting, and every animation clip and transition.
- For manual modeling, open the file with `omg blender open <model.blend>` and re-export after saving.
