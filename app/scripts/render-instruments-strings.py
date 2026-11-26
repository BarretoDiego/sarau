"""Render the original Sarau string decks with Blender and ImageMagick.

Usage from app/: blender --background --python scripts/render-instruments-strings.py
Meshes are authored at 1 Blender unit per projected design unit. +Z faces the
orthographic camera, +Y points toward the neck. Interactive strings and labels
are drawn over these plates by StringDeckArtwork.tsx.

All meshes and procedural materials in this script are original Sarau assets.
"""
from pathlib import Path
from mathutils import Vector
import math
import os
import subprocess
import tempfile

import bpy


OUT = Path(__file__).resolve().parents[1] / "assets" / "instruments" / "strings"
VIEW_WIDTH = 8.45
FRAMES = (("", 1024, 800), ("-wide", 1200, 400))
LOOKS = {
    "nylon": ((0.30, 0.13, 0.047), (0.065, 0.024, 0.013), (0.31, 0.20, 0.10)),
    "steel": ((0.40, 0.23, 0.092), (0.085, 0.052, 0.027), (0.38, 0.36, 0.29)),
    "electric": ((0.017, 0.13, 0.125), (0.024, 0.032, 0.036), (0.34, 0.35, 0.39)),
    "bass": ((0.065, 0.13, 0.16), (0.10, 0.066, 0.036), (0.42, 0.37, 0.30)),
    "strings": ((0.23, 0.064, 0.024), (0.023, 0.025, 0.029), (0.44, 0.25, 0.094)),
}


def material(name, color, roughness=0.40, metal=0, grain=False):
    finish = bpy.data.materials.new(name)
    finish.diffuse_color = (*color, 1)
    finish.use_nodes = True
    nodes = finish.node_tree.nodes
    links = finish.node_tree.links
    surface = nodes.get("Principled BSDF")
    surface.inputs["Base Color"].default_value = (*color, 1)
    surface.inputs["Roughness"].default_value = roughness
    surface.inputs["Metallic"].default_value = metal
    if grain:
        coords = nodes.new("ShaderNodeTexCoord")
        scale = nodes.new("ShaderNodeVectorMath")
        scale.operation = "MULTIPLY"
        scale.inputs[1].default_value = (31, 1.9, 4)
        links.new(coords.outputs["Object"], scale.inputs[0])
        noise = nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 2.6
        noise.inputs["Detail"].default_value = 2
        links.new(scale.outputs[0], noise.inputs["Vector"])
        tint = nodes.new("ShaderNodeValToRGB")
        tint.color_ramp.elements[0].position = 0.17
        tint.color_ramp.elements[0].color = (*(c * 0.61 for c in color), 1)
        tint.color_ramp.elements[1].position = 0.79
        tint.color_ramp.elements[1].color = (*(c * 1.28 for c in color), 1)
        links.new(noise.outputs["Fac"], tint.inputs[0])
        links.new(tint.outputs["Color"], surface.inputs["Base Color"])
        bump = nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.13
        bump.inputs["Distance"].default_value = 0.025
        links.new(noise.outputs["Fac"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], surface.inputs["Normal"])
    return finish


def bevel(obj, radius):
    mod = obj.modifiers.new("Machined edges", "BEVEL")
    mod.width = radius
    mod.segments = 3
    normal = obj.modifiers.new("Weighted normals", "WEIGHTED_NORMAL")
    normal.keep_sharp = True


def box(name, loc, size, mat, radius=0.035):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc)
    obj = bpy.context.object
    obj.name = name
    obj.scale = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    obj.data.materials.append(mat)
    bevel(obj, radius)
    return obj


def shape(name, outline, top, bottom, mat, radius=0.07):
    count = len(outline)
    verts = [(x, y, z) for z in (bottom, top) for x, y in outline]
    faces = [list(reversed(range(count))), list(range(count, 2 * count))]
    faces.extend((i, (i + 1) % count, (i + 1) % count + count, i + count) for i in range(count))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    bevel(obj, radius)
    return obj


def disk(name, loc, radius, depth, mat):
    bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=radius, depth=depth, location=loc)
    obj = bpy.context.object
    obj.name = name
    obj.data.materials.append(mat)
    bevel(obj, min(depth / 3, radius / 6))
    return obj


def ring(name, loc, radius, thick, mat):
    bpy.ops.mesh.primitive_torus_add(major_segments=80, minor_segments=8,
                                    major_radius=radius, minor_radius=thick, location=loc)
    obj = bpy.context.object
    obj.name = name
    obj.data.materials.append(mat)


def bore_sound_hole(targets, y, black, inlay, binding):
    bpy.ops.mesh.primitive_cylinder_add(vertices=112, radius=1.34, depth=0.85, location=(0, y, 0.035))
    bore = bpy.context.object
    for obj in targets:
        modifier = obj.modifiers.new("Sound hole bore", "BOOLEAN")
        modifier.operation = "DIFFERENCE"
        modifier.solver = "EXACT"
        modifier.object = bore
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=modifier.name)
    bpy.data.objects.remove(bore, do_unlink=True)
    disk("Recessed sound hole floor", (0, y, -0.21), 1.36, 0.07, black)
    for radius, finish in ((1.36, inlay), (1.40, binding), (1.44, inlay)):
        ring("Flush rosette inlay", (0, y, 0.102), radius, 0.012, finish)


def lit_scene(width, height):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 12
    scene.cycles.use_denoising = True
    scene.render.threads_mode = "FIXED"
    scene.render.threads = 4
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "AgX"
    scene.world = bpy.data.worlds.new("Studio fill")
    scene.world.use_nodes = True
    scene.world.node_tree.nodes["Background"].inputs[0].default_value = (0.30, 0.36, 0.41, 1)
    scene.world.node_tree.nodes["Background"].inputs[1].default_value = 0.40
    for pos, strength, size, color in (
        ((-2.8, 3.6, 6.5), 810, 6.5, (1.0, 0.84, 0.68)),
        ((3.9, -2.4, 4.2), 470, 5.0, (0.60, 0.76, 1.0)),
    ):
        bpy.ops.object.light_add(type="AREA", location=pos)
        light = bpy.context.object
        light.data.energy = strength
        light.data.size = size
        light.data.color = color
        light.rotation_euler = (-light.location).to_track_quat("-Z", "Y").to_euler()
    bpy.ops.object.camera_add(location=(0, -1.3, 12))
    camera = bpy.context.object
    camera.rotation_euler = (Vector((0, 0.02, 0)) - camera.location).to_track_quat("-Z", "Y").to_euler()
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = VIEW_WIDTH
    scene.camera = camera
    return scene


def body(voice, wide):
    face_color, neck_color, metal_color = LOOKS[voice]
    acoustic = voice in ("nylon", "steel")
    bowed = voice == "strings"
    body_face = material("Body finish", face_color, 0.27 if bowed else 0.36, grain=True)
    neck = material("Fingerboard", neck_color, 0.40, grain=True)
    rails = material("Hardware", metal_color, 0.31, metal=0.77)
    fret_wire = material("Satin fretwire", tuple(color * 0.32 for color in metal_color), 0.56, metal=0.42)
    pearl = material("Mother of pearl", (0.48, 0.44, 0.34), 0.22, metal=0.13)
    casing = material("Dark chassis", (0.009, 0.017, 0.021))
    black = material("Recesses", (0.004, 0.005, 0.005), 0.70)
    binding = material("Body binding", (0.16, 0.103, 0.058), 0.34, metal=0.04)
    box("Backdrop", (0, 0, -0.30), (12, 8, 0.16), casing)
    body_bottom = -3.40 if acoustic else -2.65
    profile = [(-4.5, body_bottom), (4.5, body_bottom), (4.5, 0.87), (4.05, 1.32),
               (2.84, 1.49), (-2.76, 1.50), (-4.01, 1.17), (-4.5, 0.62)]
    edge = shape("Layered instrument edge", profile, -0.05, -0.25, binding, 0.115)
    deck = shape("Instrument body", profile, 0.10, -0.10, body_face, 0.16)
    if acoustic:
        bore_sound_hole((edge, deck), -0.80 if wide else -1.56, black, pearl, binding)
        if voice == "steel":
            shape("Tortoise pickguard", [(1.74, -2.1), (4.12, -2.1), (4.14, -1.33),
                  (3.73, -0.64), (3.06, -0.48), (2.72, -0.98)], 0.127, 0.08,
                  material("Tortoise", (0.080, 0.026, 0.014), 0.24, grain=True))
    if bowed:
        # Arched shoulders remain visible around the unfretted ebony board.
        for sign in (-1, 1):
            coords = [(sign * (3.68 + math.sin(i / 9) * 0.19), i / 7 - 1.4) for i in range(20)]
            for (x, y), (ex, ey) in zip(coords, coords[1:]):
                rail = box("Varnished purfling", ((x + ex) / 2, (y + ey) / 2, 0.12),
                           (0.048, math.hypot(ex - x, ey - y) + 0.015, 0.030), black, 0.015)
                rail.rotation_euler[2] = math.atan2(x - ex, ey - y)
    upper = 3.75 if not bowed else 3.49
    lower = 4.18 if not bowed else 3.72
    if acoustic:
        neck_bottom = 0.23 if wide else -0.57
    elif bowed:
        neck_bottom = -0.32 if wide else -0.65
    else:
        neck_bottom = -0.11 if wide else -0.67
    shape("Fingerboard core", [(-lower, neck_bottom), (lower, neck_bottom), (upper, 3.55), (-upper, 3.55)],
          0.37, 0.10, neck, 0.094)
    if not bowed:
        if wide:
            frets = (0.99, 0.71, 0.45) if acoustic else (1.11, 0.85, 0.60, 0.36, 0.12)
            markers = ((0.0, 0.73), (0.0, 0.49), (-0.26, 0.24), (0.26, 0.24))
        else:
            frets = (2.32, 1.77, 1.22, 0.71, 0.22, -0.25)
            markers = ((0.0, 2.05), (0.0, 0.96), (-0.26, -0.01), (0.26, -0.01))
        for y in frets:
            board_width = upper + (lower - upper) * (3.55 - y) / (3.55 - neck_bottom)
            span = min(board_width * 2 - 0.11, 8.10)
            box("Seated fret channel", (0, y, 0.374), (span, 0.046, 0.022), casing, 0.009)
            box("Crowned fretwire", (0, y, 0.392), (span, 0.035, 0.037), fret_wire, 0.015)
        if voice != "nylon":
            if voice == "steel" and wide:
                markers = ((0.0, 0.86), (-0.26, 0.58), (0.26, 0.58))
            for x, y in markers:
                disk("Pearl position marker", (x, y, 0.374), 0.064, 0.019, pearl)
    if voice in ("electric", "bass"):
        pickup_width = 7.78 if voice == "electric" else 7.6
        pickup_y = -0.51 if wide else -1.04
        box("Pickup bezel", (0, pickup_y, 0.22), (pickup_width, 0.63, 0.22), casing, 0.12)
        box("Pickup face", (0, pickup_y, 0.36), (pickup_width - 0.38, 0.42, 0.12),
            rails if voice == "electric" else black, 0.07)
        for i in range(6 if voice == "electric" else 4):
            count = 6 if voice == "electric" else 4
            x = ((i + 0.5) / count - 0.5) * VIEW_WIDTH
            for y in (pickup_y - 0.09, pickup_y + 0.09):
                disk("Pole piece", (x, y, 0.427), 0.064, 0.023, casing if voice == "electric" else rails)
        for x in (-4.0, 4.0):
            disk("Pickup mounting screw", (x, pickup_y, 0.19), 0.08, 0.030, rails)
    if bowed:
        # Bowed fingerboards have no fretwire. The maple bridge supplies the
        # transverse cue that otherwise comes from the guitar pickups.
        bridge = material("Carved maple bridge", (0.47, 0.26, 0.11), 0.46, grain=True)
        bridge_y = -0.51 if wide else -0.89
        box("Bridge footing", (0, bridge_y - 0.09, 0.15), (6.8, 0.20, 0.18), binding, 0.066)
        box("Bridge crown", (0, bridge_y, 0.39), (6.8, 0.125, 0.25), bridge, 0.052)
        for x in (VIEW_WIDTH * fraction for fraction in (-0.375, -0.125, 0.125, 0.375)):
            box("Bridge string seat", (x, bridge_y, 0.51), (0.078, 0.122, 0.030), rails, 0.01)


OUT.mkdir(parents=True, exist_ok=True)
review_path = os.environ.get("SARAU_STRINGS_REVIEW_DIR")
only_review = os.environ.get("SARAU_STRINGS_ONLY_REVIEW") == "1"
with tempfile.TemporaryDirectory(prefix="sarau-strings-") as staging:
    for voice in LOOKS:
        for suffix, width, height in FRAMES:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            scene = lit_scene(width, height)
            body(voice, bool(suffix))
            if not only_review:
                frame = Path(staging) / f"{voice}{suffix}.png"
                scene.render.filepath = str(frame)
                bpy.ops.render.render(write_still=True)
                subprocess.run(
                    ["magick", str(frame), "-strip", "-quality", "85", str(OUT / f"{voice}{suffix}.webp")],
                    check=True,
                )
            if review_path:
                review = Path(review_path)
                review.mkdir(parents=True, exist_ok=True)
                scene.camera.data.ortho_scale = 11.4
                for angle, location in (("quarter", (6, -6, 9)), ("side", (0, -8, 3.9))):
                    scene.camera.location = location
                    scene.camera.rotation_euler = (-scene.camera.location).to_track_quat("-Z", "Y").to_euler()
                    scene.render.filepath = str(review / f"{voice}{suffix}-{angle}.png")
                    bpy.ops.render.render(write_still=True)
