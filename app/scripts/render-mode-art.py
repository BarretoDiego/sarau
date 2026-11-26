"""Render the original Sarau instruments with Blender 4.2+ in background mode."""

from pathlib import Path
import math

import bpy
from mathutils import Vector


OUT = Path(__file__).resolve().parent.parent / "assets" / "modes"
OUT.mkdir(parents=True, exist_ok=True)


def material(name, color, metal=0, roughness=0.36, emission=0):
    result = bpy.data.materials.new(name)
    result.diffuse_color = (*color, 1)
    result.use_nodes = True
    shader = result.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Emission Color"].default_value = (*color, 1)
    shader.inputs["Emission Strength"].default_value = emission
    return result


def finish(obj, surface, bevel=0):
    obj.data.materials.append(surface)
    if bevel:
        edges = obj.modifiers.new("Machined edges", "BEVEL")
        edges.width = bevel
        edges.segments = 3
        obj.modifiers.new("Weighted normals", "WEIGHTED_NORMAL")
    return obj


def slab(location, size, surface, bevel=0.05):
    bpy.ops.mesh.primitive_cube_add(size=1, location=location)
    obj = bpy.context.object
    obj.dimensions = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    return finish(obj, surface, bevel)


def cylinder(location, radius, depth, surface, vertices=72):
    bpy.ops.mesh.primitive_cylinder_add(vertices=vertices, radius=radius, depth=depth, location=location)
    return finish(bpy.context.object, surface, min(depth / 4, 0.02))


def ring(x, y, z, radius, surface, thickness=0.004):
    bpy.ops.mesh.primitive_torus_add(major_segments=80, minor_segments=6, location=(x, y, z),
                                   major_radius=radius, minor_radius=thickness)
    finish(bpy.context.object, surface)


def aim(obj, target):
    obj.rotation_euler = (Vector(target) - obj.location).to_track_quat("-Z", "Y").to_euler()


def light(location, color, power, size):
    bpy.ops.object.light_add(type="AREA", location=location)
    obj = bpy.context.object
    obj.data.color = color
    obj.data.energy = power
    obj.data.shape = "DISK"
    obj.data.size = size
    aim(obj, (0, 0, 0))


def render(mode, accent):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.film_transparent = True
    scene.render.resolution_x = 640
    scene.render.resolution_y = 510
    scene.render.image_settings.file_format = "WEBP"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.quality = 86
    scene.view_settings.view_transform = "AgX"

    shell = material("Anodized graphite", (0.043, 0.05, 0.065), 0.69, 0.3)
    steel = material("Brushed aluminium", (0.23, 0.27, 0.32), 0.84, 0.28)
    rubber = material("Rubber", (0.012, 0.015, 0.019), 0.1, 0.44)
    finish_light = material("Accent diffuser", accent, 0.16, 0.31, 0.34)
    vinyl = material("Pressed vinyl", (0.013, 0.017, 0.026), 0.45, 0.23)
    grooves = material("Vinyl grooves", (0.09, 0.099, 0.12), 0.6, 0.26)
    width, depth = (5.65, 3.0) if mode == "dj" else (4.25, 3.35)
    slab((0, 0, -0.16), (width, depth, 0.36), rubber, 0.15)
    slab((0, 0, 0.05), (width, depth, 0.18), shell, 0.13)
    slab((0, -depth / 2 + 0.025, 0.015), (width - 0.26, 0.035, 0.027), finish_light, 0.01)

    if mode == "dj":
        for x in (-1.68, 1.68):
            cylinder((x, 0.14, 0.19), 1.04, 0.13, steel)
            cylinder((x, 0.14, 0.27), 0.99, 0.06, vinyl)
            for i in range(19):
                ring(x, 0.14, 0.30, 0.41 + i * 0.029, grooves, 0.0025)
            cylinder((x, 0.14, 0.306), 0.38, 0.015, finish_light)
            ring(x, 0.14, 0.318, 0.315, vinyl, 0.009)
            cylinder((x, 0.14, 0.35), 0.045, 0.085, steel, 24)
            for i in range(4):
                slab((x + (i - 1.5) * 0.33, -1.12, 0.19), (0.26, 0.22, 0.1), finish_light if i == 0 else steel)
        for x in (-0.33, 0.33):
            for i in range(3):
                cylinder((x, 1.08 - i * 0.34, 0.25), 0.11, 0.24, steel, 40)
            slab((x, -0.42, 0.15), (0.038, 0.79, 0.026), rubber, 0.008)
            slab((x, -0.25 if x < 0 else -0.48, 0.26), (0.23, 0.14, 0.16), steel)
        slab((0, -1.13, 0.16), (0.83, 0.033, 0.026), rubber, 0.01)
        slab((0.11, -1.13, 0.25), (0.17, 0.21, 0.12), steel)
    elif mode == "pads":
        for row in range(4):
            for col in range(4):
                x, y = -0.24 + (col - 1.5) * 0.65, (row - 1.5) * 0.62
                slab((x, y, 0.23), (0.56, 0.54, 0.19), rubber, 0.066)
                slab((x, y, 0.33), (0.51, 0.49, 0.04), finish_light if (row + col * 2) % 4 == 0 else steel, 0.035)
        for i in range(4):
            cylinder((1.57, 1.01 - i * 0.64, 0.29), 0.19, 0.29, steel, 48)
            ring(1.57, 1.01 - i * 0.64, 0.44, 0.125, finish_light, 0.011)
    else:
        for i in range(7):
            x = (i - 3) * 0.53
            cylinder((x, 1.01, 0.28), 0.12, 0.26, steel, 40)
            slab((x, -0.28, 0.145), (0.04, 1.32, 0.028), rubber, 0.008)
            slab((x, -0.27 + 0.5 * math.sin(i * 1.6), 0.28), (0.28, 0.16, 0.18), steel)
            for j in range(6):
                slab((x + 0.16, 0.61 - j * 0.13, 0.153), (0.036, 0.075, 0.025), finish_light if j >= i % 5 else rubber, 0.008)
            slab((x, -1.25, 0.19), (0.23, 0.16, 0.09), finish_light if i == 3 else steel)

    for x in (-width / 2 + 0.19, width / 2 - 0.19):
        for y in (-depth / 2 + 0.18, depth / 2 - 0.18):
            cylinder((x, y, 0.153), 0.035, 0.02, steel, 16)

    light((-3.8, -3.4, 6.0), (0.83, 0.9, 1.0), 540, 4.0)
    light((3.8, 2.2, 4.2), accent, 260, 3.0)
    light((0, 2.8, 5.7), (1.0, 0.91, 0.82), 320, 3.7)
    bpy.ops.object.camera_add(location=(4.0, -6.6, 6.9) if mode == "dj" else (3.5, -5.6, 6.5))
    camera = bpy.context.object
    aim(camera, (0, 0, 0.04))
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = 6.68 if mode == "dj" else 5.45
    scene.camera = camera
    scene.render.filepath = str(OUT / f"{mode}.webp")
    bpy.ops.render.render(write_still=True)


render("dj", (0.22, 0.78, 0.71))
render("pads", (0.94, 0.42, 0.16))
render("studio", (0.56, 0.37, 0.92))
