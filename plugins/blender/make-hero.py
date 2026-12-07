# Makes the Blender template's hero (templates/three/models/hero.blend): a small robot of primitives with a bevel
# modifier, five materials, and two animations on its root, Idle and Walk, as NLA strips so glTF exports both.
#   blender --background --factory-startup --python make-hero.py -- <out.blend>
# Its front faces -Y, which glTF and three.js call +Z. Not copied into games; kept to make the model again.
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24


def material(name, color, rough=0.6, metal=0.0, glow=None):
    made = bpy.data.materials.new(name)
    shader = made.node_tree.nodes["Principled BSDF"]
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Roughness"].default_value = rough
    shader.inputs["Metallic"].default_value = metal
    if glow:
        shader.inputs["Emission Color"].default_value = (*glow, 1)
        shader.inputs["Emission Strength"].default_value = 2.0
    return made


body_color = material("Body", (0.10, 0.55, 0.62), 0.45, 0.2)
face_color = material("Face", (0.86, 0.93, 0.92), 0.5)
dark = material("Dark", (0.04, 0.05, 0.07), 0.3)
light = material("Light", (1.0, 0.72, 0.12), 0.4, glow=(1.0, 0.6, 0.1))
foot_color = material("Feet", (0.16, 0.18, 0.24), 0.7)

root = bpy.data.objects.new("Hero", None)
scene.collection.objects.link(root)


def part(kind, name, location, scale, color, bevel=0.0, **options):
    if kind == "cube":
        bpy.ops.mesh.primitive_cube_add(size=1, location=location)
    elif kind == "sphere":
        bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=8, radius=0.5, location=location)
    else:
        bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.5, depth=1, location=location)
    made = bpy.context.active_object
    made.name = name
    made.scale = scale
    made.data.materials.append(color)
    if bevel:
        modifier = made.modifiers.new("Bevel", "BEVEL")
        modifier.width = bevel
        modifier.segments = 3
    if kind != "cube":
        bpy.ops.object.shade_smooth()
    made.parent = root
    return made


part("cube", "Torso", (0, 0, 0.55), (0.62, 0.48, 0.5), body_color, bevel=0.08)
part("cube", "Head", (0, 0, 1.08), (0.7, 0.56, 0.48), body_color, bevel=0.1)
part("cube", "Visor", (0, -0.27, 1.08), (0.56, 0.06, 0.3), face_color, bevel=0.03)
for side in (-1, 1):
    part("sphere", f"Eye{'LR'[side > 0]}", (0.14 * side, -0.31, 1.1), (0.11, 0.05, 0.13), dark)
    part("cube", f"Foot{'LR'[side > 0]}", (0.18 * side, -0.04, 0.1), (0.2, 0.32, 0.18), foot_color, bevel=0.05)
    part("cube", f"Arm{'LR'[side > 0]}", (0.4 * side, 0, 0.58), (0.12, 0.14, 0.34), foot_color, bevel=0.05)
part("cylinder", "Antenna", (0, 0, 1.45), (0.04, 0.04, 0.26), foot_color)
part("sphere", "Light", (0, 0, 1.6), (0.13, 0.13, 0.13), light)

# Animations on the root, each its own action pushed into the NLA, which glTF exports as separate clips.
root.animation_data_create()


def animation(name, frames, keys):
    action = bpy.data.actions.new(name)
    root.animation_data.action = action
    for frame, (lift, tilt, turn) in zip(frames, keys):
        root.location = (0, 0, lift)
        root.rotation_euler = (tilt, 0, turn)
        root.keyframe_insert("location", frame=frame)
        root.keyframe_insert("rotation_euler", frame=frame)
    track = root.animation_data.nla_tracks.new()
    track.name = name
    track.strips.new(name, frames[0], action)
    root.animation_data.action = None


animation("Idle", [1, 13, 25], [(0, 0, 0), (0.04, 0, 0), (0, 0, 0)])
animation("Walk", [1, 4, 7, 10, 13], [(0, 0.06, -0.08), (0.1, 0.06, 0), (0, 0.06, 0.08), (0.1, 0.06, 0), (0, 0.06, -0.08)])
root.location = (0, 0, 0)
root.rotation_euler = (0, 0, 0)

bpy.ops.wm.save_as_mainfile(filepath=out, compress=True)
print(f"made {out}: {len(root.children)} parts, actions {[action.name for action in bpy.data.actions]}")
